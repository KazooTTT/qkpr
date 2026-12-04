import type { PlanError, PlanResult, PRPlan } from './plan.js'
import { runGitInherit } from './git.js'
import { planError } from './plan.js'
import { createMergeWorktree, detectConflict, mergeInWorktree } from './worktree.js'

/**
 * 执行一个已构建好的 PRPlan。
 *
 * 唯一会修改仓库状态的入口。所有步骤都是显式枚举的，
 * 想加副作用必须先在 plan.ts 里加一个 step kind。
 */

export interface ApplyOptions {
  cwd: string
  /** 只打印计划，不执行 */
  dryRun?: boolean
  /** 用于写剪贴板 / 打开浏览器；测试时注入 mock */
  hooks?: {
    open?: (url: string) => Promise<void> | void
    copy?: (text: string) => boolean
  }
}

export async function applyPlan(plan: PRPlan, options: ApplyOptions): Promise<PlanResult | PlanError> {
  const { cwd, dryRun = false, hooks = {} } = options

  const base: Omit<PlanResult, 'ok'> = {
    source: plan.source,
    target: plan.target,
    url: plan.url,
    message: plan.message,
    commits: plan.commits,
    mergeBranchName: plan.mergeBranchName,
    steps: plan.steps,
    warnings: [...plan.warnings],
    dryRun,
  }

  if (dryRun)
    return { ok: true, ...base }

  let worktreePath: string | undefined
  let conflict = false
  let conflictFiles: string[] = []

  for (const step of plan.steps) {
    switch (step.kind) {
      case 'push': {
        const ok = runGitInherit(['push', '-u', 'origin', step.branch], cwd)
        if (!ok)
          return planError('GIT_FAILED', `Failed to push '${step.branch}' to origin.`)
        break
      }

      case 'createWorktree': {
        // 之前的 worktree 若属于本流程，先移除（避免 base 漂移）
        const created = createMergeWorktree({
          cwd,
          mergeBranch: step.branch,
          base: step.base,
          path: step.path,
        })
        if (!created.ok)
          return planError(created.code, created.message, { hint: created.hint })
        worktreePath = created.path
        break
      }

      case 'mergeInWorktree': {
        const merged = mergeInWorktree({ path: worktreePath ?? step.path, branch: step.branch })
        if (!merged.ok) {
          if (merged.code === 'CONFLICT') {
            return {
              ...planError('CONFLICT', merged.message, {
                hint: `Resolve conflicts in ${worktreePath ?? step.path}, then commit.`,
                details: { path: worktreePath ?? step.path, files: merged.files },
              }),
              files: merged.files,
            } as PlanError
          }
          return planError('GIT_FAILED', merged.message)
        }
        break
      }

      case 'checkConflict': {
        const result = detectConflict({ cwd, base: step.base, source: step.branch })
        conflict = result.conflict
        conflictFiles = result.files
        break
      }

      case 'checkoutInPlace': {
        const ok = runGitInherit(['checkout', step.branch], cwd)
        if (!ok)
          return planError('GIT_FAILED', `Failed to checkout '${step.branch}'.`)
        break
      }

      case 'resetInPlace': {
        const ok = runGitInherit(['reset', '--hard', step.ref], cwd)
        if (!ok)
          return planError('GIT_FAILED', `Failed to reset to '${step.ref}'.`)
        break
      }

      case 'openUrl': {
        if (hooks.open)
          await hooks.open(step.url)
        break
      }

      case 'copyClipboard': {
        hooks.copy?.(step.text)
        break
      }
    }
  }

  const result: PlanResult = { ok: true, ...base }
  if (worktreePath)
    result.worktreePath = worktreePath
  if (plan.steps.some(s => s.kind === 'checkConflict')) {
    result.conflict = conflict
    result.conflictFiles = conflictFiles
  }

  return result
}
