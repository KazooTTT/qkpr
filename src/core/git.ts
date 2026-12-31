import { execFileSync } from 'node:child_process'

/**
 * Git 查询与少量 ref 刷新的统一入口。
 *
 * 设计约束：
 * - 只用 execFileSync（参数数组），绝不拼 shell 字符串 —— 分支名带空格/特殊字符时安全。
 * - 全部接受 cwd，便于测试与 worktree 模式。
 * - 失败一律返回"空值"，不抛异常；需要区分的错误由上层（plan）判断。
 * - `refreshRemoteTargetBranch` 会更新 `refs/remotes/origin/<target>`，调用方负责决定何时 fetch。
 */

export interface GitInfo {
  isGitRepo: boolean
  detached: boolean
  currentBranch: string
  remoteUrl: string
}

export interface BranchEntry {
  name: string
  kind: 'local' | 'remote'
  pushed: boolean
}

export interface WorktreeEntry {
  path: string
  head: string
  branch: string | null
  detached: boolean
}

const GIT_OPTS = {
  encoding: 'utf8' as const,
  stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { ...GIT_OPTS, cwd }).trim()
}

function tryGit(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd)
  }
  catch {
    return null
  }
}

/**
 * 读取仓库基本信息。
 *
 * 与旧实现的区别：
 * - 用 `rev-parse --is-inside-work-tree` 判断"是否仓库"，而不是 `symbolic-ref`
 *   （后者在 detached HEAD 下 exit 1，会把合法的 worktree 误判成非仓库）。
 * - 用 `rev-parse --abbrev-ref HEAD` 取分支名，detached 时返回 "HEAD" 并置 detached=true。
 */
export function getGitInfo(cwd = process.cwd()): GitInfo {
  const empty: GitInfo = { isGitRepo: false, detached: false, currentBranch: '', remoteUrl: '' }

  const inside = tryGit(['rev-parse', '--is-inside-work-tree'], cwd)
  if (inside !== 'true')
    return empty

  const abbrev = tryGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) ?? ''
  const detached = abbrev === 'HEAD' || abbrev === ''
  const remoteUrl = tryGit(['config', '--get', 'remote.origin.url'], cwd) ?? ''

  return {
    isGitRepo: true,
    detached,
    currentBranch: detached ? 'HEAD' : abbrev,
    remoteUrl,
  }
}

/**
 * 列出所有分支（本地 + 远程），去重且不含 origin/ 前缀。
 *
 * 用 `for-each-ref` 而不是 `git branch -a`：
 * - `git branch -a` 在 multi-worktree 仓库里会给被其它 worktree 占用的分支加 `+` 前缀，
 *   旧实现的 `/^\*?\s+/` 剥不掉，导致 'main' 变成 '+ main'，includes() 判定失败。
 * - `for-each-ref` 输出是纯 refname，语义稳定。
 */
export function getAllBranchesDetailed(cwd = process.cwd()): BranchEntry[] {
  const out = tryGit(
    ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'],
    cwd,
  )
  if (!out)
    return []

  const locals = new Set<string>()
  const remotes = new Set<string>()

  for (const line of out.split('\n')) {
    const ref = line.trim()
    if (!ref)
      continue

    if (ref.startsWith('refs/heads/')) {
      locals.add(ref.slice('refs/heads/'.length))
    }
    else if (ref.startsWith('refs/remotes/origin/')) {
      const name = ref.slice('refs/remotes/origin/'.length)
      if (name && name !== 'HEAD')
        remotes.add(name)
    }
  }

  const entries: BranchEntry[] = []

  for (const name of locals)
    entries.push({ name, kind: 'local', pushed: remotes.has(name) })

  // 只在远程存在的分支（尚未 fetch 成本地分支）
  for (const name of remotes) {
    if (!locals.has(name))
      entries.push({ name, kind: 'remote', pushed: true })
  }

  return entries.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 扁平的分支名列表（去重）。
 */
export function getBranchNames(cwd = process.cwd()): string[] {
  return getAllBranchesDetailed(cwd).map(b => b.name)
}

/** 分支是否存在于 origin */
export function isBranchPushed(branch: string, cwd = process.cwd()): boolean {
  const entry = getAllBranchesDetailed(cwd).find(b => b.name === branch)
  return entry?.pushed ?? false
}

/** 当前工作区是否有未提交改动（含未跟踪文件） */
export function isWorktreeDirty(cwd = process.cwd()): boolean {
  const out = tryGit(['status', '--porcelain'], cwd)
  return !!out && out.length > 0
}

/** 解析 `git worktree list --porcelain` */
export function listWorktrees(cwd = process.cwd()): WorktreeEntry[] {
  const out = tryGit(['worktree', 'list', '--porcelain'], cwd)
  if (!out)
    return []

  const entries: WorktreeEntry[] = []
  let current: Partial<WorktreeEntry> | null = null

  const flush = (): void => {
    if (!current?.path)
      return
    entries.push({
      path: current.path,
      head: current.head ?? '',
      branch: current.branch ?? null,
      detached: current.branch === undefined,
    })
    current = null
  }

  for (const raw of out.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      current = { path: line.slice('worktree '.length) }
    }
    else if (line.startsWith('HEAD ')) {
      if (current)
        current.head = line.slice('HEAD '.length)
    }
    else if (line.startsWith('branch ')) {
      if (current)
        current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
    }
    else if (line === 'detached') {
      if (current)
        current.branch = undefined
    }
  }
  flush()

  return entries
}

/** 查找某个分支被哪个 worktree 占用 */
export function findWorktreeForBranch(branch: string, cwd = process.cwd()): WorktreeEntry | null {
  const target = normalizeBranchRef(branch)
  return listWorktrees(cwd).find(w => w.branch !== null && w.branch === target) ?? null
}

function normalizeBranchRef(branch: string): string {
  return branch.replace(/^refs\/heads\//, '')
}

/** ref 是否存在（完整 refname，如 refs/heads/main） */
export function refExists(ref: string, cwd = process.cwd()): boolean {
  const out = tryGit(['rev-parse', '--verify', '--quiet', ref], cwd)
  return out !== null && out.length > 0
}

/** 当前 worktree 的根目录（`git rev-parse --show-toplevel`） */
export function getToplevel(cwd = process.cwd()): string | null {
  return tryGit(['rev-parse', '--show-toplevel'], cwd) || null
}

/** 当前仓库的 git 公共目录（worktree 下指向主仓库的 .git） */
export function getCommonGitDir(cwd = process.cwd()): string | null {
  const out = tryGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)
  if (out)
    return out
  // 老版本 git 不支持 --path-format
  const raw = tryGit(['rev-parse', '--git-common-dir'], cwd)
  return raw || null
}

/** 仓库根目录名，用于 worktree 路径约定 */
export function getRepoName(cwd = process.cwd()): string {
  const top = getToplevel(cwd)
  if (!top)
    return 'repo'
  return top.split('/').filter(Boolean).pop() ?? 'repo'
}

/** 两个 ref 之间的提交摘要（`- subject` 形式）。`base` 应为已解析的基线，例如 origin/<target>。 */
export function getCommitsBetween(base: string, source: string, cwd = process.cwd()): string[] {
  const out = tryGit(['log', '--pretty=format:- %s', `${base}..${source}`], cwd)
  if (!out)
    return []
  return out.split('\n').map(l => l.trim()).filter(Boolean)
}

/**
 * 刷新 `refs/remotes/origin/<target>`，使后续冲突检测 / merge 分支基于远端最新提交。
 *
 * 等价于：`git fetch origin refs/heads/<target>:refs/remotes/origin/<target>`
 */
export function refreshRemoteTargetBranch(target: string, cwd = process.cwd()): { ok: boolean, stderr: string } {
  const result = runGit(
    ['fetch', '--quiet', 'origin', `refs/heads/${target}:refs/remotes/origin/${target}`],
    cwd,
  )
  return { ok: result.ok, stderr: result.stderr }
}

/** fetch 失败是否因为远端根本没有这个分支（本地-only target 的合法情形） */
export function isMissingRemoteRefError(stderr: string): boolean {
  return /could(?:n't| not) find remote ref/i.test(stderr)
}

/**
 * `ancestor` 是否已经包含在 `descendant` 中（含两者指向同一 commit）。
 * 对应 `git merge-base --is-ancestor <ancestor> <descendant>`。
 */
export function isAncestor(ancestor: string, descendant: string, cwd = process.cwd()): boolean {
  return runGit(['merge-base', '--is-ancestor', ancestor, descendant], cwd).ok
}

/** 执行一个会产生副作用的 git 命令，返回是否成功 */
export function runGit(args: string[], cwd: string): { ok: boolean, stdout: string, stderr: string } {
  try {
    const stdout = execFileSync('git', args, { ...GIT_OPTS, cwd })
    return { ok: true, stdout: stdout.trim(), stderr: '' }
  }
  catch (error: any) {
    return {
      ok: false,
      stdout: String(error?.stdout ?? '').trim(),
      stderr: String(error?.stderr ?? error?.message ?? '').trim(),
    }
  }
}

/** execFileSync 的直接导出，供需要流式输出（push 等）的调用点使用 */
export function runGitInherit(args: string[], cwd: string): boolean {
  try {
    execFileSync('git', args, { cwd, stdio: 'inherit' })
    return true
  }
  catch {
    return false
  }
}
