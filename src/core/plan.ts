/**
 * Plan / Result / Error 的类型与退出码协议。
 *
 * 核心思路：把"决定要做什么"（buildPRPlan，纯函数）和"实际去做"（applyPlan）
 * 彻底拆开。只有拆开，dry-run / json / 非交互 / worktree 四个需求才能各自有解。
 */

export const EXIT_CODES = {
  OK: 0,
  GENERIC: 1,
  USAGE: 2,
  CONFIRMATION_REQUIRED: 3,
  PRECONDITION: 4,
  CONFLICT: 5,
  WORKTREE: 6,
} as const

export type ExitCode = typeof EXIT_CODES[keyof typeof EXIT_CODES]

export type PlanErrorCode
  = | 'NOT_A_REPO'
    | 'NO_REMOTE'
    | 'UNPARSEABLE_REMOTE'
    | 'SOURCE_NOT_FOUND'
    | 'TARGET_NOT_FOUND'
    | 'SAME_BRANCH'
    | 'BRANCH_NOT_PUSHED'
    | 'DETACHED_HEAD'
    | 'CONFIRMATION_REQUIRED'
    | 'WORKTREE_OCCUPIED'
    | 'WORKTREE_FAILED'
    | 'DIRTY_WORKTREE'
    | 'CONFLICT'
    | 'GIT_FAILED'
    | 'FETCH_FAILED'
    | 'ALREADY_MERGED'
    | 'USAGE'

const CODE_TO_EXIT: Record<PlanErrorCode, ExitCode> = {
  NOT_A_REPO: EXIT_CODES.PRECONDITION,
  NO_REMOTE: EXIT_CODES.PRECONDITION,
  UNPARSEABLE_REMOTE: EXIT_CODES.PRECONDITION,
  SOURCE_NOT_FOUND: EXIT_CODES.PRECONDITION,
  TARGET_NOT_FOUND: EXIT_CODES.PRECONDITION,
  SAME_BRANCH: EXIT_CODES.USAGE,
  BRANCH_NOT_PUSHED: EXIT_CODES.PRECONDITION,
  DETACHED_HEAD: EXIT_CODES.PRECONDITION,
  CONFIRMATION_REQUIRED: EXIT_CODES.CONFIRMATION_REQUIRED,
  WORKTREE_OCCUPIED: EXIT_CODES.WORKTREE,
  WORKTREE_FAILED: EXIT_CODES.WORKTREE,
  DIRTY_WORKTREE: EXIT_CODES.WORKTREE,
  CONFLICT: EXIT_CODES.CONFLICT,
  GIT_FAILED: EXIT_CODES.GENERIC,
  FETCH_FAILED: EXIT_CODES.PRECONDITION,
  ALREADY_MERGED: EXIT_CODES.PRECONDITION,
  USAGE: EXIT_CODES.USAGE,
}

export function exitCodeFor(code: PlanErrorCode): ExitCode {
  return CODE_TO_EXIT[code] ?? EXIT_CODES.GENERIC
}

export interface PlanError {
  ok: false
  code: PlanErrorCode
  message: string
  hint?: string
  details?: Record<string, unknown>
}

export function planError(
  code: PlanErrorCode,
  message: string,
  extra: { hint?: string, details?: Record<string, unknown> } = {},
): PlanError {
  return { ok: false, code, message, ...extra }
}

export function isPlanError(value: unknown): value is PlanError {
  return typeof value === 'object' && value !== null && (value as PlanError).ok === false
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

export type PlanStep
  = | { kind: 'push', branch: string }
    | { kind: 'openUrl', url: string }
    | { kind: 'copyClipboard', text: string }
    | { kind: 'createWorktree', path: string, branch: string, base: string, reuse: boolean }
    | { kind: 'mergeInWorktree', path: string, branch: string }
    | { kind: 'checkConflict', path: string | null, branch: string, base: string }
  /** 仅在 --inplace 模式出现：危险，会切走当前工作区 */
    | { kind: 'checkoutInPlace', branch: string }
    | { kind: 'resetInPlace', ref: string }

export type PlanStepKind = PlanStep['kind']

// ---------------------------------------------------------------------------
// PR Plan
// ---------------------------------------------------------------------------

export interface PRPlan {
  ok: true
  source: string
  target: string
  url: string
  message: string
  commits: string[]
  mergeBranchName: string
  steps: PlanStep[]
  warnings: string[]
}

export interface PlanResult extends Omit<PRPlan, 'ok'> {
  ok: true
  dryRun: boolean
  /** 仅 --check 时存在 */
  conflict?: boolean
  conflictFiles?: string[]
  /** qkpr 创建的 worktree 路径（便于后续 clean） */
  worktreePath?: string
}

export type BuildPlanOutput = PRPlan | PlanError
export type ApplyPlanOutput = PlanResult | PlanError
