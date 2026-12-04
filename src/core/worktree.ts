import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import {
  findWorktreeForBranch,
  getRepoName,
  getToplevel,
  listWorktrees,
  refExists,
  runGit,
} from './git.js'

/**
 * worktree 生命周期管理。
 *
 * 目标：在独立目录里做 merge 预演，当前工作区**一个字节都不动**。
 * 这同时消灭了旧实现的 `reset --hard` 丢改动问题（新目录必定干净）。
 */

export interface CreateWorktreeInput {
  cwd: string
  mergeBranch: string
  base: string
  path: string
}

export interface CreateWorktreeResult {
  ok: true
  path: string
  reused: boolean
}

export interface WorktreeFailure {
  ok: false
  code: 'WORKTREE_FAILED' | 'WORKTREE_OCCUPIED'
  message: string
  hint?: string
}

function sanitizeBranch(branch: string): string {
  return branch.replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
}

/**
 * 解析 worktree 目标路径。
 *
 * 顺序：
 * 1. 显式传入
 * 2. config 的 worktreeRoot（由调用方拼好传进 explicit）
 * 3. 已有约定：<repo>/.worktrees/
 * 4. 已有约定：<repo>/../worktrees/<repoName>/
 * 5. 兜底：<repo>/.worktrees/
 */
export function resolveWorktreePath(input: {
  cwd: string
  explicit?: string
  branch?: string
  root?: string
}): string {
  const { cwd, explicit, branch, root } = input
  if (explicit)
    return explicit

  const name = sanitizeBranch(branch ?? 'merge')
  const top = getToplevel(cwd) ?? cwd
  const repoName = getRepoName(cwd)

  if (root)
    return join(root, repoName, name)

  const inRepo = join(top, '.worktrees')
  if (existsSync(inRepo))
    return join(inRepo, name)

  // <repo>/../worktrees/<repoName>/
  const sibling = join(dirname(top), 'worktrees', repoName)
  if (existsSync(sibling))
    return join(sibling, name)

  return join(inRepo, name)
}

/**
 * 创建（或复用）merge worktree。
 *
 * 三种情形：
 * 1. merge 分支已被某个 worktree 占用 → 复用该路径，不新建、不 reset。
 * 2. 分支存在但无 worktree → 先删分支再基于 base 重建（保证 base 干净）。
 * 3. 分支不存在 → 直接 `worktree add -b`。
 */
export function createMergeWorktree(input: CreateWorktreeInput): CreateWorktreeResult | WorktreeFailure {
  const { cwd, mergeBranch, base, path } = input

  // 情形 1：已被占用 → 复用
  const occupied = findWorktreeForBranch(mergeBranch, cwd)
  if (occupied)
    return { ok: true, path: realpathSync(occupied.path), reused: true }

  // 情形 2：分支存在但没被占用 → 删掉重建
  if (refExists(`refs/heads/${mergeBranch}`, cwd)) {
    const del = runGit(['branch', '-D', mergeBranch], cwd)
    if (!del.ok) {
      return {
        ok: false,
        code: 'WORKTREE_FAILED',
        message: `Could not remove stale branch '${mergeBranch}': ${del.stderr}`,
      }
    }
  }

  mkdirSync(dirname(path), { recursive: true })

  const add = runGit(['worktree', 'add', '-b', mergeBranch, path, base], cwd)
  if (!add.ok) {
    return {
      ok: false,
      code: 'WORKTREE_FAILED',
      message: `Could not create worktree at '${path}': ${add.stderr}`,
      hint: 'Check that the path is writable and the branch base exists.',
    }
  }

  registerExclude(cwd, path)

  return { ok: true, path: realpathSync(path), reused: false }
}

/**
 * 把 worktree 路径写入 .git/info/exclude。
 *
 * 用 info/exclude 而不是 .gitignore：只对本地生效，不会进入任何 commit，
 * 因此不会污染仓库的版本历史。
 */
function registerExclude(cwd: string, worktreePath: string): void {
  // 让 git 自己算 exclude 的绝对路径，而不是拿 --git-common-dir 再 join。
  // Windows 上 --git-common-dir 可能返回 D:/... 正斜杠形式，与 join 的结果
  // 混用会得到一个不存在的路径（ENOENT）；--git-path 由 git 直接吐出可直接
  // 打开的文件路径，三个平台一致。
  const excludePath = resolveGitPath(cwd, 'info/exclude')
  if (!excludePath)
    return

  // 归一化：git 报的 toplevel 与调用方传入的路径常常不同形。
  //   - macOS: /var/... vs /private/var/...（符号链接）
  //   - Windows: C:\Users\... vs C:/Users/...（分隔符）
  // 不归一化会让 startsWith 失败，相对路径退化成绝对路径，
  // 最终在 exclude 里写出一条无效条目（"//" 或整条盘符路径）。
  const top = normalizePath(realpathOr(getToplevel(cwd) ?? cwd))
  const target = normalizePath(realpathOr(worktreePath))

  const rel = pathRelative(top, target).replace(/\/+$/, '')

  // 无法得出有意义的相对目录时直接放弃，避免写出垃圾条目
  const segment = rel.split('/').filter(Boolean)[0]
  if (!segment || rel.startsWith('..'))
    return

  try {
    mkdirSync(dirname(excludePath), { recursive: true })
    const entry = `/${segment}/`
    const existing = existsSync(excludePath)
      ? readFileSync(excludePath, 'utf8')
      : ''
    if (existing.split('\n').some((line: string) => line.trim() === entry))
      return
    appendFileSync(excludePath, `${existing.endsWith('\n') || !existing ? '' : '\n'}${entry}\n`)
  }
  catch {
    // exclude 只是便利措施，失败不应阻断主流程
  }
}

/** 用 git 自己算某个 git 内部文件的绝对路径（跨平台安全） */
function resolveGitPath(cwd: string, relPath: string): string | null {
  const abs = runGit(['rev-parse', '--path-format=absolute', '--git-path', relPath], cwd)
  if (abs.ok && abs.stdout)
    return abs.stdout
  // 老版本 git 不支持 --path-format
  const rel = runGit(['rev-parse', '--git-path', relPath], cwd)
  if (!rel.ok || !rel.stdout)
    return null
  return rel.stdout.startsWith('/') || /^[A-Z]:/i.test(rel.stdout)
    ? rel.stdout
    : join(cwd, rel.stdout)
}

/** 统一分隔符为 `/`，便于跨平台比较 */
function normalizePath(input: string): string {
  return input.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** 以 `/` 语义求相对路径，失败时返回空串 */
function pathRelative(from: string, to: string): string {
  try {
    return relative(from, to).replace(/\\/g, '/')
  }
  catch {
    return ''
  }
}

/** realpath，失败时回退到原值 */
function realpathOr(path: string): string {
  try {
    return realpathSync(path)
  }
  catch {
    return path
  }
}

export interface MergeInWorktreeInput {
  path: string
  branch: string
}

export type MergeInWorktreeResult
  = | { ok: true }
    | { ok: false, code: 'CONFLICT', files: string[], message: string }
    | { ok: false, code: 'GIT_FAILED', message: string }

/**
 * 在指定 worktree 内 merge 一个分支。
 * 冲突时**保留冲突标记**（这正是 worktree 的价值：可以慢悠悠地解）。
 */
export function mergeInWorktree(input: MergeInWorktreeInput): MergeInWorktreeResult {
  const { path, branch } = input

  const merge = runGit(['merge', '--no-edit', branch], path)
  if (merge.ok)
    return { ok: true }

  const files = runGit(['diff', '--name-only', '--diff-filter=U'], path)
  if (files.ok && files.stdout) {
    return {
      ok: false,
      code: 'CONFLICT',
      files: files.stdout.split('\n').map(f => f.trim()).filter(Boolean),
      message: `Merge conflict in ${path}`,
    }
  }

  return {
    ok: false,
    code: 'GIT_FAILED',
    message: merge.stderr || 'git merge failed without conflict markers',
  }
}

/**
 * 零副作用的冲突检测：`git merge-tree --write-tree <base> <source>`。
 *
 * 不创建 worktree、不碰工作区、不改 HEAD，退出码 0=干净 / 1=冲突。
 * 用于 `qkpr pr --check`。
 */
export function detectConflict(input: { cwd: string, base: string, source: string }): { conflict: boolean, files: string[] } {
  const { cwd, base, source } = input
  const out = runGit(['merge-tree', '--write-tree', base, source], cwd)

  if (out.ok)
    return { conflict: false, files: [] }

  // 冲突输出里每个冲突文件出现三行（stage 1/2/3）
  const files = new Set<string>()
  for (const line of `${out.stdout}\n${out.stderr}`.split('\n')) {
    const match = line.match(/^\d{6} [\da-f]+ [123]\t(.+)$/)
    if (match)
      files.add(match[1])
  }

  return { conflict: true, files: [...files] }
}

export interface RemoveWorktreeInput {
  cwd: string
  mergeBranch: string
  path?: string
  force?: boolean
}

export type RemoveWorktreeResult
  = | { ok: true }
    | { ok: false, code: 'DIRTY_WORKTREE' | 'WORKTREE_FAILED', message: string, hint?: string }

/**
 * 移除 worktree 并删除其 merge 分支。
 *
 * 必须先移除 worktree 再删分支——git 拒绝删除被 worktree 占用的分支（B3）。
 */
export function removeMergeWorktree(input: RemoveWorktreeInput): RemoveWorktreeResult {
  const { cwd, mergeBranch, force = false } = input

  const occupied = findWorktreeForBranch(mergeBranch, cwd)
  const targetPath = input.path ?? occupied?.path

  if (targetPath && existsSync(targetPath)) {
    const args = ['worktree', 'remove', targetPath]
    if (force)
      args.push('--force')
    const remove = runGit(args, cwd)

    if (!remove.ok) {
      return {
        ok: false,
        code: 'DIRTY_WORKTREE',
        message: `Could not remove worktree at '${targetPath}': ${remove.stderr}`,
        hint: 'It has uncommitted changes. Re-run with --force to discard them.',
      }
    }
  }
  else {
    // 目录已经不在了，但 git 的 worktree 元数据可能还在
    if (occupied)
      runGit(['worktree', 'remove', '--force', occupied.path], cwd)
    runGit(['worktree', 'prune'], cwd)
  }

  if (refExists(`refs/heads/${mergeBranch}`, cwd)) {
    const del = runGit(['branch', '-D', mergeBranch], cwd)
    if (!del.ok) {
      return {
        ok: false,
        code: 'WORKTREE_FAILED',
        message: `Could not delete branch '${mergeBranch}': ${del.stderr}`,
      }
    }
  }

  return { ok: true }
}

/** 列出所有 merge/ 前缀的 worktree，供 `qkpr worktree list` / `clean` */
export function listMergeWorktrees(cwd = process.cwd()): Array<{ path: string, branch: string }> {
  return listWorktrees(cwd)
    .filter(w => w.branch !== null && w.branch.startsWith('merge/'))
    .map(w => ({ path: w.path, branch: w.branch as string }))
}
