import type { PlanError } from '../core/plan.js'
import type { BuildPRPlanInput } from '../core/pr-plan.js'
import { applyPlan } from '../core/apply.js'
import { PromptGate } from '../core/gate.js'
import { getBranchNames, getGitInfo, isBranchPushed, isMissingRemoteRefError, refreshRemoteTargetBranch } from '../core/git.js'
import { Output } from '../core/output.js'
import { isPlanError, planError } from '../core/plan.js'
import { buildPRPlan } from '../core/pr-plan.js'
import { copyToClipboard } from '../services/pr.js'
import { printPRBanner } from '../utils/banner.js'

/**
 * `qkpr pr` 的完整实现。
 *
 * 流程：buildPRPlan（纯决策）→ 必要时用 gate 补齐 → applyPlan（执行）。
 * 交互模式下行为与旧版一致；非交互模式下要么完成，要么带错误码失败。
 */

export interface PRCommandOptions {
  source?: string
  selectSource?: boolean
  target?: string
  json?: boolean
  quiet?: boolean
  dryRun?: boolean
  yes?: boolean
  push?: boolean
  open?: boolean
  clipboard?: boolean
  worktree?: boolean
  worktreePath?: string
  worktreeRoot?: string
  mergeBranch?: boolean
  check?: boolean
  workitem?: string | boolean
  /** 默认 true：在规划前 fetch origin/<target>。`--no-fetch` 关闭。 */
  fetch?: boolean
}

export async function runPRCommand(options: PRCommandOptions): Promise<number> {
  const output = new Output({ json: options.json, quiet: options.quiet })
  const gate = new PromptGate({ yes: options.yes, output: output.json || output.quiet ? process.stderr : process.stdout })
  const cwd = process.cwd()

  if (!output.json && !output.quiet)
    printPRBanner()
  else
    output.log('') // --json 时只留一条空白给 stderr，保持人类日志有落点

  // 仓库信息：--json 时也写 stderr，便于人类排查（stdout 保持纯净）
  const info = getGitInfo(cwd)
  if (info.isGitRepo) {
    output.log('Current Repository Information:')
    output.log(`  Branch: ${info.currentBranch}`)
    output.log(`  Remote: ${info.remoteUrl}`)
  }

  // 交互模式下默认值（非交互下这些走 flag）
  const interactive = gate.interactive

  // ---- 1. 补齐 source ----
  let source = options.source ?? (info.detached ? undefined : info.currentBranch)
  if (options.selectSource && !options.source && info.isGitRepo && info.remoteUrl) {
    if (!interactive) {
      const error = planError('CONFIRMATION_REQUIRED', 'Source branch selection requires a terminal.', {
        hint: 'Specify it explicitly: qkpr pr <source> <target>.',
      })
      output.result(error)
      return exitFor(error)
    }

    const branches = getBranchNames(cwd)
    if (branches.length > 0) {
      source = await gate.select(
        'Select source branch',
        branches.map(b => ({ label: b, value: b })),
        source,
      )
    }
  }

  const fetchWarnings: string[] = []
  let refreshedTarget: string | undefined

  const refreshTargetIfNeeded = (): PlanError | null => {
    if (options.fetch === false || !options.target || refreshedTarget === options.target)
      return null
    if (!info.isGitRepo || !info.remoteUrl)
      return null

    const fetched = refreshRemoteTargetBranch(options.target, cwd)
    refreshedTarget = options.target
    if (fetched.ok)
      return null

    if (isMissingRemoteRefError(fetched.stderr)) {
      fetchWarnings.push(
        `Could not fetch origin/${options.target}: remote branch not found. Using last-known local refs.`,
      )
      return null
    }

    return planError(
      'FETCH_FAILED',
      `Failed to fetch origin/${options.target}.`,
      {
        hint: 'Check the network and origin remote, or re-run with --no-fetch to use the last-known snapshot.',
        details: { target: options.target, stderr: fetched.stderr },
      },
    )
  }

  // ---- 2. 预扫一次以决定还需问什么 ----
  // 先用"无副作用"的输入探测错误，避免交互不必要的问题
  {
    const fetchError = refreshTargetIfNeeded()
    if (fetchError) {
      output.result(fetchError)
      return exitFor(fetchError)
    }
  }

  const probe = buildPRPlan({
    cwd,
    source,
    target: options.target,
    push: options.push,
    worktree: options.worktree ?? false,
    mergeBranch: options.mergeBranch ?? false,
    check: options.check ?? false,
  })

  // 只有在交互模式下、且缺的只是"可交互补全"的信息时，才继续问
  if (isPlanError(probe)) {
    if (!interactive) {
      output.result(probe)
      return exitFor(probe)
    }

    const targets = probe.code === 'CONFIRMATION_REQUIRED' && !options.target
      ? getBranchNames(cwd).filter(b => b !== source)
      : []
    if (targets.length > 0) {
      options.target = await gate.select(
        'Select target branch',
        targets.map(b => ({ label: b, value: b })),
      )
      const fetchError = refreshTargetIfNeeded()
      if (fetchError) {
        output.result(fetchError)
        return exitFor(fetchError)
      }
    }
    else {
      // 其他错误在交互模式下也直接报（参数错误不该靠对话掩盖）
      output.result(probe)
      return exitFor(probe)
    }
  }

  // ---- 3. 交互模式下补 push / worktree / mergeBranch 决策 ----
  if (interactive) {
    if (options.push === undefined && source) {
      const pushed = isBranchPushed(source, cwd)
      if (!pushed)
        options.push = await gate.confirm(`Branch '${source}' is not pushed to origin. Push now?`, true)
      else
        options.push = true
    }

    if (options.mergeBranch === undefined && !options.check) {
      const preview = buildPRPlan({
        cwd,
        source,
        target: options.target,
        push: options.push,
        worktree: false,
        mergeBranch: false,
        check: false,
      })
      if (!isPlanError(preview)) {
        options.mergeBranch = await gate.confirm(
          `Create merge branch '${preview.mergeBranchName}' for conflict resolution?`,
          false,
        )
      }
    }

    if (options.worktree === undefined && options.mergeBranch)
      options.worktree = await gate.confirm('Do it in a separate git worktree (keeps this checkout untouched)?', true)
  }

  // ---- 4. 非交互下的默认值：只读 / 本地 / 不隐式产生任何副作用 ----
  //
  // 关键约束：`--json --no-push` 是一次纯查询，不应该顺手建 worktree、
  // 建分支或改 HEAD。要预演冲突必须显式给 --merge-branch / --worktree。
  // 默认会 fetch origin/<target> 以刷新 remote-tracking ref；`--no-fetch` 可关掉。
  // --worktree 隐含 --merge-branch（没有 merge 分支就没有可预演的目录）
  const mergeBranch = options.mergeBranch ?? (options.worktree === true)
  const finalInput: BuildPRPlanInput = {
    cwd,
    source,
    target: options.target,
    push: options.push,
    open: options.open ?? !!interactive,
    clipboard: options.clipboard ?? !!interactive,
    // worktree 跟着 mergeBranch 走：没有 merge 分支就没有预演目录
    worktree: options.worktree ?? (mergeBranch && !options.check),
    worktreePath: options.worktreePath,
    worktreeRoot: options.worktreeRoot,
    mergeBranch,
    check: options.check ?? false,
    workitem: options.workitem,
  }

  {
    const fetchError = refreshTargetIfNeeded()
    if (fetchError) {
      output.result(fetchError)
      return exitFor(fetchError)
    }
  }

  const plan = buildPRPlan(finalInput)
  if (isPlanError(plan)) {
    output.result(plan)
    return exitFor(plan)
  }

  // gate / fetch 收集到的 warning 合并进 plan
  plan.warnings.push(...gate.warnings, ...fetchWarnings)

  // 把计划先告诉用户（人类模式）
  if (!output.json && !output.quiet) {
    output.success(`📍  Source: ${plan.source}  →  Target: ${plan.target}`)
    for (const step of plan.steps) {
      if (step.kind === 'createWorktree')
        output.log(`🌿  Worktree: ${step.path} (base ${step.base}${step.reuse ? ', reuse' : ''})`)
      if (step.kind === 'push')
        output.log(`📤  Push: ${step.branch}`)
    }
  }

  const result = await applyPlan(plan, {
    cwd,
    dryRun: options.dryRun ?? false,
    hooks: {
      open: async (url) => {
        const { default: open } = await import('open')
        await open(url)
      },
      copy: text => copyToClipboard(text),
    },
  })

  output.result(result)

  if (isPlanError(result))
    return exitFor(result)

  // --check 探测到冲突时，退出码 5（便于 CI / agent 直接判断）
  if (result.conflict)
    return 5

  return 0
}

function exitFor(error: PlanError): number {
  // 与 plan.ts 的 EXIT_CODES 保持一致
  const map: Record<string, number> = {
    USAGE: 2,
    CONFIRMATION_REQUIRED: 3,
    NOT_A_REPO: 4,
    NO_REMOTE: 4,
    UNPARSEABLE_REMOTE: 4,
    SOURCE_NOT_FOUND: 4,
    TARGET_NOT_FOUND: 4,
    SAME_BRANCH: 2,
    BRANCH_NOT_PUSHED: 4,
    DETACHED_HEAD: 4,
    WORKTREE_OCCUPIED: 6,
    WORKTREE_FAILED: 6,
    DIRTY_WORKTREE: 6,
    CONFLICT: 5,
    FETCH_FAILED: 4,
    ALREADY_MERGED: 4,
  }
  return map[error.code] ?? 1
}
