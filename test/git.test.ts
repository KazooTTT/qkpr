import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  getAllBranchesDetailed,
  getBranchNames,
  getCommitsBetween,
  getGitInfo,
  isAncestor,
  isBranchPushed,
  isMissingRemoteRefError,
  isWorktreeDirty,
  listWorktrees,
  refExists,
  refreshRemoteTargetBranch,
} from '../src/core/git'

/**
 * 测试基座：用 `git init --template=` 起始仓库，避免继承
 * 用户全局 init.templateDir 里的 commit-msg hook（会拒绝任意 commit message）。
 */
function createRepo(): { root: string, cwd: string, git: (...args: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), 'qkpr-git-'))
  const cwd = join(root, 'repo')
  // macOS 的 /tmp 是 /private/tmp 的符号链接；git 报物理路径而进程可能持逻辑路径。
  // 先把 cwd 规范化成 realpath，让测试自始至终只用一个形态。
  mkdirSync(cwd, { recursive: true })
  const realCwd = realpathSync.native(cwd)

  execFileSync('git', ['init', '--quiet', '--template=', cwd], { stdio: ['ignore', 'pipe', 'pipe'] })
  const inRepo = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  inRepo('config', 'user.name', 'Test')
  inRepo('config', 'user.email', 'test@example.com')

  writeFileSync(join(realCwd, 'a.txt'), 'a\n')
  inRepo('add', '.')
  inRepo('commit', '--quiet', '-m', 'initial')
  inRepo('branch', '-M', 'main')

  return { root, cwd: realCwd, git: inRepo }
}

const cleanup: string[] = []

beforeEach(() => {
  cleanup.length = 0
})

afterEach(() => {
  for (const root of cleanup) {
    try {
      rmSync(root, { recursive: true, force: true })
    }
    catch {}
  }
})

function repo(): { root: string, cwd: string, git: (...args: string[]) => string } {
  const r = createRepo()
  cleanup.push(r.root)
  return r
}

describe('getGitInfo', () => {
  it('reports a normal checked-out branch', () => {
    const { cwd } = repo()
    const info = getGitInfo(cwd)

    expect(info.isGitRepo).toBe(true)
    expect(info.detached).toBe(false)
    expect(info.currentBranch).toBe('main')
  })

  it('reports isGitRepo=true with detached=true on a detached HEAD', () => {
    const { cwd, git } = repo()
    git('checkout', '--quiet', '--detach', 'HEAD')

    const info = getGitInfo(cwd)

    // 修复前：symbolic-ref 在 detached 下 exit 1，被判成"非 git 仓库"
    expect(info.isGitRepo).toBe(true)
    expect(info.detached).toBe(true)
    expect(info.currentBranch).toBe('HEAD')
  })

  it('reports isGitRepo=false outside any repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'qkpr-nogit-'))
    cleanup.push(root)

    const info = getGitInfo(root)

    expect(info.isGitRepo).toBe(false)
    expect(info.detached).toBe(false)
  })

  it('reads the origin remote url', () => {
    const { cwd, git } = repo()
    git('remote', 'add', 'origin', 'git@github.com:KazooTTT/demo.git')

    expect(getGitInfo(cwd).remoteUrl).toBe('git@github.com:KazooTTT/demo.git')
  })
})

describe('getBranchNames / getAllBranchesDetailed', () => {
  it('returns clean names in a single-worktree repo', () => {
    const { cwd, git } = repo()
    git('branch', 'feat/one')

    expect(getBranchNames(cwd).sort()).toEqual(['feat/one', 'main'])
  })

  it('strips the worktree "+" marker from branch names', () => {
    const { root, cwd, git } = repo()
    // 在另一个 worktree 里 checkout main -> 主 wt 的 `git branch` 会给它加 `+`
    git('branch', 'feat/wt')
    execFileSync('git', ['worktree', 'add', '--quiet', join(root, 'wt-other'), 'feat/wt'], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const names = getBranchNames(cwd)

    // 修复前：`git branch -a` 解析得到 '+ main' / '+ feat/wt'，includes('main') 为 false
    expect(names).toContain('main')
    expect(names).toContain('feat/wt')
    expect(names.some(n => n.startsWith('+'))).toBe(false)
  })

  it('keeps a local-only branch selectable in a multi-worktree repo', () => {
    const { root, cwd, git } = repo()
    git('branch', 'feat/local-only')
    execFileSync('git', ['worktree', 'add', '--quiet', join(root, 'wt-other'), 'feat/local-only'], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const names = getBranchNames(cwd)

    // 修复前：本地未推送分支带 '+' 前缀，条件分支永远选不到
    expect(names).toContain('feat/local-only')
  })

  it('marks branches that exist on origin as pushed', () => {
    const { root, cwd, git } = repo()
    execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', join(root, 'remote.git'))
    git('push', '--quiet', 'origin', 'main')
    execFileSync('git', ['fetch', '--quiet', 'origin'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    git('branch', 'feat/unpushed')

    const branches = getAllBranchesDetailed(cwd)
    const mainRef = branches.find(b => b.name === 'main')
    const unpushed = branches.find(b => b.name === 'feat/unpushed')

    expect(mainRef).toMatchObject({ kind: 'local', pushed: true })
    expect(unpushed).toMatchObject({ kind: 'local', pushed: false })
  })

  it('does not emit duplicate entries for a branch present locally and on origin', () => {
    const { root, cwd, git } = repo()
    execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', join(root, 'remote.git'))
    git('push', '--quiet', 'origin', 'main')
    execFileSync('git', ['fetch', '--quiet', 'origin'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })

    const names = getBranchNames(cwd)

    expect(names.filter(n => n === 'main')).toHaveLength(1)
    expect(names).not.toContain('origin/main')
  })
})

describe('isWorktreeDirty', () => {
  it('is false in a clean worktree', () => {
    const { cwd } = repo()
    expect(isWorktreeDirty(cwd)).toBe(false)
  })

  it('is true with an unstaged edit to a tracked file', () => {
    const { cwd } = repo()
    writeFileSync(join(cwd, 'a.txt'), 'changed\n')

    expect(isWorktreeDirty(cwd)).toBe(true)
  })

  it('is true with an untracked file', () => {
    const { cwd } = repo()
    writeFileSync(join(cwd, 'new.txt'), 'new\n')

    expect(isWorktreeDirty(cwd)).toBe(true)
  })
})

describe('isBranchPushed', () => {
  it('is true when origin has the branch', () => {
    const { root, cwd, git } = repo()
    execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', join(root, 'remote.git'))
    git('push', '--quiet', 'origin', 'main')

    expect(isBranchPushed('main', cwd)).toBe(true)
  })

  it('is false for a local-only branch', () => {
    const { root, cwd, git } = repo()
    execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', join(root, 'remote.git'))
    git('push', '--quiet', 'origin', 'main')
    git('branch', 'feat/local-only')

    expect(isBranchPushed('feat/local-only', cwd)).toBe(false)
  })
})

describe('listWorktrees', () => {
  it('reports the main worktree with its branch', () => {
    const { cwd } = repo()
    const worktrees = listWorktrees(cwd)

    expect(worktrees).toHaveLength(1)
    expect(worktrees[0].branch).toBe('main')
    expect(samePath(worktrees[0].path, cwd)).toBe(true)
  })

  it('reports additional worktrees and their branches', () => {
    const { root, cwd, git } = repo()
    git('branch', 'feat/wt')
    const wtPath = join(root, 'wt-other')
    execFileSync('git', ['worktree', 'add', '--quiet', wtPath, 'feat/wt'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })

    const worktrees = listWorktrees(cwd)

    expect(worktrees).toHaveLength(2)
    expect(worktrees.map(w => w.branch).sort()).toEqual(['feat/wt', 'main'])
    expect(samePath(worktrees.find(w => w.branch === 'feat/wt')?.path ?? '', wtPath)).toBe(true)
  })

  it('reports a detached worktree with branch=null', () => {
    const { root, cwd } = repo()
    const wtPath = join(root, 'wt-detached')
    execFileSync('git', ['worktree', 'add', '--quiet', '--detach', wtPath, 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })

    const worktrees = listWorktrees(cwd)
    const detached = worktrees.find(w => samePath(w.path, wtPath))

    expect(detached?.branch).toBeNull()
    expect(detached?.head).toMatch(/^[\da-f]{40}$/)
  })
})

describe('refreshRemoteTargetBranch / isAncestor / getCommitsBetween', () => {
  function repoWithOrigin(): { root: string, cwd: string, git: (...args: string[]) => string } {
    const r = repo()
    execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(r.root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
    r.git('remote', 'add', 'origin', join(r.root, 'remote.git'))
    r.git('push', '--quiet', 'origin', 'main')
    execFileSync('git', ['fetch', '--quiet', 'origin'], { cwd: r.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    return r
  }

  it('refreshes a stale origin/<target> from the remote', () => {
    const r = repoWithOrigin()
    const stale = r.git('rev-parse', 'origin/main')

    r.git('commit', '--quiet', '--allow-empty', '-m', 'remote advance')
    r.git('push', '--quiet', 'origin', 'main')
    r.git('update-ref', 'refs/remotes/origin/main', stale)
    expect(r.git('rev-parse', 'origin/main')).toBe(stale)

    const result = refreshRemoteTargetBranch('main', r.cwd)

    expect(result.ok).toBe(true)
    expect(r.git('rev-parse', 'origin/main')).toBe(r.git('rev-parse', 'main'))
    expect(r.git('rev-parse', 'origin/main')).not.toBe(stale)
  })

  it('reports failure when origin cannot be reached', () => {
    const r = repo()
    r.git('remote', 'add', 'origin', join(r.root, 'missing.git'))

    const result = refreshRemoteTargetBranch('main', r.cwd)

    expect(result.ok).toBe(false)
    expect(result.stderr.length).toBeGreaterThan(0)
  })

  it('detects a missing remote ref from fetch stderr', () => {
    expect(isMissingRemoteRefError('fatal: couldn\'t find remote ref refs/heads/nope')).toBe(true)
    expect(isMissingRemoteRefError('fatal: Could not find remote ref refs/heads/nope')).toBe(true)
    expect(isMissingRemoteRefError('fatal: unable to access origin')).toBe(false)
  })

  it('reports whether a branch is already contained in the target', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    expect(isAncestor('feat/x', 'main', r.cwd)).toBe(false)

    r.git('checkout', '--quiet', 'main')
    r.git('merge', '--quiet', '--no-edit', 'feat/x')
    expect(isAncestor('feat/x', 'main', r.cwd)).toBe(true)
  })

  it('lists commits against the given base ref, not a stale local branch', () => {
    const r = repoWithOrigin()
    r.git('commit', '--quiet', '--allow-empty', '-m', 'main: already on origin')
    r.git('push', '--quiet', 'origin', 'main')
    execFileSync('git', ['fetch', '--quiet', 'origin'], { cwd: r.cwd, stdio: ['ignore', 'pipe', 'pipe'] })

    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'feat: only on source')
    r.git('branch', '--force', 'main', 'origin/main~1')

    expect(getCommitsBetween('main', 'feat/x', r.cwd)).toEqual([
      '- feat: only on source',
      '- main: already on origin',
    ])
    expect(getCommitsBetween('origin/main', 'feat/x', r.cwd)).toEqual([
      '- feat: only on source',
    ])
  })
})

describe('refExists', () => {
  it('detects local branches, remote refs, and missing refs', () => {
    const { root, cwd, git } = repo()
    execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', join(root, 'remote.git'))
    git('push', '--quiet', 'origin', 'main')
    execFileSync('git', ['fetch', '--quiet', 'origin'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })

    expect(refExists('refs/heads/main', cwd)).toBe(true)
    expect(refExists('refs/remotes/origin/main', cwd)).toBe(true)
    expect(refExists('refs/heads/nope', cwd)).toBe(false)
  })
})

/**
 * 跨平台路径比较。
 *
 * Windows 上 realpathSync 可能返回 8.3 短名（RUNNER~1），而 git 返回长名，
 * 两者指向同一目录但字符串不同。统一先 resolve 再归一化分隔符比较。
 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    // 三步归一化，缺一不可：
    // 1. realpathSync.native 展开符号链接，并把 Windows 的 8.3 短名
    //    (RUNNER~1) 还原成长名 —— 普通 realpathSync 在 Windows 上有时保留短名。
    // 2. resolve 兜底补全相对路径（路径还不存在时 native 会抛）。
    // 3. 统一分隔符与大小写（Windows 不区分大小写）。
    let out = p
    try {
      out = realpathSync.native(p)
    }
    catch {
      try {
        out = resolve(p)
      }
      catch {}
    }
    return out.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
  }
  return norm(a) === norm(b)
}
