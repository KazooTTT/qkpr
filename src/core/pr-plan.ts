import type { PlanError, PRPlan } from './plan.js'
import {
  findWorktreeForBranch,
  getBranchNames,
  getCommitsBetween,
  getGitInfo,
  isAncestor,
  isBranchPushed,
  isWorktreeDirty,
  refExists,
  runGit,
} from './git.js'
import { planError } from './plan.js'
import {
  extractWorkitemFromBranch,
  generateMergeBranchName,
  generatePRMessage,
  generatePRUrl,
  parseRemoteUrl,
} from './remote.js'
import { resolveWorktreePath } from './worktree.js'

/**
 * PR 计划的输入。全部可选性都由 flag 决定，不在这个函数里做交互。
 */
export interface BuildPRPlanInput {
  cwd: string
  /** 源分支；不传则取当前分支（detached 时报错） */
  source?: string
  /** 目标分支；不传则 CONFIRMATION_REQUIRED */
  target?: string
  /** 是否推送未推送的分支。undefined = 由调用方（gate）决定 */
  push?: boolean
  /** 是否打开浏览器。undefined = 不产生该步骤 */
  open?: boolean
  /** 是否写剪贴板。undefined = 不产生该步骤 */
  clipboard?: boolean
  /** 是否在独立 worktree 里做 merge 预演 */
  worktree?: boolean
  /** worktree 的显式路径 */
  worktreePath?: string
  /** worktree 根目录（来自 config） */
  worktreeRoot?: string
  /** 是否创建 merge 分支 */
  mergeBranch?: boolean
  /** 只检测冲突（零副作用，用 git merge-tree） */
  check?: boolean
  /** 飞书 workitem 号 */
  workitem?: string | boolean
}

/**
 * 纯决策函数：只读 git 状态，不做任何写操作。
 *
 * 不变量：
 * - 参数错误**一律返回 PlanError**，绝不回退成交互提示。
 * - 缺 target 且未指定 → CONFIRMATION_REQUIRED（不是默认 main）。
 * - worktree 模式下绝不产生 checkoutInPlace / resetInPlace。
 * - merge 分支基于 origin/<target>，而不是可能过期的本地 target。
 * - 若 source 已是 baseRef 的祖先，返回 ALREADY_MERGED。
 * - commit summary 相对 baseRef 计算，而不是可能落后的本地 target。
 */
export function buildPRPlan(input: BuildPRPlanInput): PRPlan | PlanError {
  const { cwd } = input

  const gitInfo = getGitInfo(cwd)
  if (!gitInfo.isGitRepo)
    return planError('NOT_A_REPO', 'Not a Git repository.', { hint: 'Run this command inside a git repository.' })

  if (!gitInfo.remoteUrl)
    return planError('NO_REMOTE', 'No "origin" remote configured.', { hint: 'Add one with: git remote add origin <url>' })

  const parsed = parseRemoteUrl(gitInfo.remoteUrl)
  if (!parsed) {
    return planError(
      'UNPARSEABLE_REMOTE',
      `Cannot parse remote URL: ${gitInfo.remoteUrl}`,
      { hint: 'Supported: git@host:path, ssh://, https://, http://' },
    )
  }

  // ---- source ----
  let source = input.source
  if (!source) {
    if (gitInfo.detached) {
      return planError('DETACHED_HEAD', 'HEAD is detached; cannot infer the source branch.', {
        hint: 'Specify it explicitly: qkpr pr <source> <target>',
      })
    }
    source = gitInfo.currentBranch
  }

  const branches = getBranchNames(cwd)
  if (!branches.includes(source))
    return planError('SOURCE_NOT_FOUND', `Branch '${source}' not found.`, { hint: 'Run `qkpr branches` to list available branches.' })

  // ---- target ----
  if (!input.target) {
    return planError('CONFIRMATION_REQUIRED', 'No target branch specified.', {
      hint: 'Pass it explicitly, e.g. `qkpr pr main`.',
    })
  }

  const target = input.target
  if (!branches.includes(target)) {
    // 关键：绝不 "Falling back to interactive selection"
    return planError('TARGET_NOT_FOUND', `Branch '${target}' not found.`, {
      hint: 'Run `qkpr branches` to list available branches.',
    })
  }

  if (source === target)
    return planError('SAME_BRANCH', `Source and target cannot both be '${source}'.`)

  const warnings: string[] = []
  const steps: PRPlan['steps'] = []

  // merge / --check / commit summary 都基于 origin/<target>（若存在），而不是可能过期的本地 target。
  // 调用方应在进入本函数前刷新 origin/<target>；本函数本身保持只读。
  const baseRef = pickBaseRef(cwd, target, warnings)

  if (isAncestor(source, baseRef, cwd)) {
    return planError(
      'ALREADY_MERGED',
      `Branch '${source}' is already contained in '${baseRef}'.`,
      {
        hint: `Nothing to merge into '${target}'. Pick a different source, or pass --no-fetch to inspect the last-known snapshot.`,
        details: { source, target, baseRef },
      },
    )
  }

  // ---- push ----
  const alreadyPushed = gitInfo.isGitRepo && branches.includes(source) && isSourceOnOrigin(cwd, source)
  if (!alreadyPushed) {
    if (input.push === false) {
      return planError(
        'BRANCH_NOT_PUSHED',
        `Branch '${source}' is not pushed to origin, and pushing is disabled.`,
        { hint: 'The PR link would point at a branch that does not exist remotely. Re-run with --push.' },
      )
    }
    if (input.push === true) {
      steps.push({ kind: 'push', branch: source })
    }
    else {
      return planError('CONFIRMATION_REQUIRED', `Branch '${source}' is not pushed to origin.`, {
        hint: 'Pass --push or --no-push.',
      })
    }
  }

  // ---- workitem ----
  let workitemId: string | undefined
  if (typeof input.workitem === 'string' && input.workitem) {
    const num = input.workitem.match(/\d+/)
    workitemId = num ? num[0] : input.workitem
  }
  else if (input.workitem === true) {
    workitemId = extractWorkitemFromBranch(source) ?? undefined
    if (!workitemId)
      warnings.push('No workitem id detected in the branch name; --workitem ignored.')
  }

  // ---- url / message ----
  const url = generatePRUrl(parsed, source, target)
  const commits = getCommitsBetween(baseRef, source, cwd)
  const message = generatePRMessage(source, target, commits, workitemId)
  const mergeBranchName = generateMergeBranchName(source, target)

  // ---- merge 预演 ----

  if (input.check) {
    // --check：完全无副作用，也不创建 worktree
    steps.push({ kind: 'checkConflict', path: null, branch: source, base: baseRef })
  }
  else if (input.mergeBranch) {
    if (input.worktree) {
      const path = resolveWorktreePath({
        cwd,
        explicit: input.worktreePath,
        branch: mergeBranchName,
        root: input.worktreeRoot,
      })
      const occupied = findWorktreeForBranch(mergeBranchName, cwd)
      steps.push({
        kind: 'createWorktree',
        path: occupied?.path ?? path,
        branch: mergeBranchName,
        base: baseRef,
        reuse: !!occupied,
      })
      steps.push({ kind: 'mergeInWorktree', path: occupied?.path ?? path, branch: source })
    }
    else {
      // --inplace：旧行为，危险。仅在显式要求时出现。
      steps.push({ kind: 'checkoutInPlace', branch: mergeBranchName })
      if (isWorktreeDirty(cwd)) {
        warnings.push(`Working tree has uncommitted changes; '${mergeBranchName}' will be hard-reset to ${baseRef}.`)
      }
      steps.push({ kind: 'resetInPlace', ref: baseRef })
    }
  }

  // ---- 输出副作用 ----
  if (input.open)
    steps.push({ kind: 'openUrl', url })
  if (input.clipboard)
    steps.push({ kind: 'copyClipboard', text: message })

  return {
    ok: true,
    source,
    target,
    url,
    message,
    commits,
    mergeBranchName,
    steps,
    warnings,
  }
}

/**
 * merge 分支的 base。
 *
 * 优先 origin/<target>：PR 合并到的是远程，不是本地快照。
 * 用本地 target 会让冲突检测基于一份可能过期的状态——比远程更不准。
 */
function pickBaseRef(cwd: string, target: string, warnings: string[]): string {
  const remoteRef = `origin/${target}`
  const remoteExists = refExistsSafe(cwd, `refs/remotes/origin/${target}`)
  const localExists = refExistsSafe(cwd, `refs/heads/${target}`)

  if (remoteExists) {
    if (localExists) {
      const ahead = countCommits(cwd, `origin/${target}..refs/heads/${target}`)
      if (ahead > 0) {
        warnings.push(
          `Local '${target}' has ${ahead} commit(s) not on origin/${target}; the merge preview is based on origin/${target}.`,
        )
      }
    }
    return remoteRef
  }

  return target
}

function refExistsSafe(cwd: string, ref: string): boolean {
  return refExists(ref, cwd)
}

function countCommits(cwd: string, range: string): number {
  const out = runGit(['rev-list', '--count', range], cwd)
  if (!out.ok)
    return 0
  const n = Number.parseInt(out.stdout, 10)
  return Number.isNaN(n) ? 0 : n
}

function isSourceOnOrigin(cwd: string, branch: string): boolean {
  return isBranchPushed(branch, cwd)
}
