import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createMergeWorktree, mergeInWorktree, removeMergeWorktree, resolveWorktreePath } from '../src/core/worktree'

interface Repo {
  root: string
  cwd: string
  git: (...args: string[]) => string
}

function setup(): Repo {
  const root = mkdtempSync(join(tmpdir(), 'qkpr-wt-'))
  const cwd = join(root, 'repo')
  // macOS 的 /tmp 是 /private/tmp 的符号链接；git 报物理路径而进程可能持逻辑路径。
  // 全程只用 realpath 形式，避免两个形态混用。
  mkdirSync(cwd, { recursive: true })
  const realCwd = realpathSync.native(cwd)
  execFileSync('git', ['init', '--quiet', '--bare', '--template=', join(root, 'remote.git')], { stdio: ['ignore', 'pipe', 'pipe'] })
  execFileSync('git', ['init', '--quiet', '--template=', cwd], { stdio: ['ignore', 'pipe', 'pipe'] })
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  writeFileSync(join(cwd, 'a.txt'), 'a\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'initial')
  git('branch', '-M', 'main')
  git('remote', 'add', 'origin', join(root, 'remote.git'))
  git('push', '--quiet', 'origin', 'main')

  return { root, cwd: realCwd, git }
}

const cleanup: Repo[] = []
beforeEach(() => {
  cleanup.length = 0
})
afterEach(() => {
  while (cleanup.length) {
    const r = cleanup.pop()!
    try {
      rmSync(r.root, { recursive: true, force: true })
    }
    catch {}
  }
})
function repo(): Repo {
  const r = setup()
  cleanup.push(r)
  return r
}

describe('resolveWorktreePath', () => {
  it('uses an explicit path when given', () => {
    const r = repo()

    expect(resolveWorktreePath({ cwd: r.cwd, explicit: '/tmp/whatever' })).toBe('/tmp/whatever')
  })

  it('prefers an existing .worktrees directory inside the repo', () => {
    const r = repo()
    execFileSync('mkdir', ['-p', join(r.cwd, '.worktrees')])

    const path = resolveWorktreePath({ cwd: r.cwd, branch: 'merge/a-to-b' })

    expect(samePath(path, join(r.cwd, '.worktrees', 'merge-a-to-b'))).toBe(true)
  })

  it('falls back to <repo>/../worktrees/<repoName> when that convention exists', () => {
    const r = repo()
    const outer = join(realpathSync.native(r.root), 'worktrees')
    execFileSync('mkdir', ['-p', join(outer, 'repo')])

    const path = resolveWorktreePath({ cwd: r.cwd, branch: 'merge/a-to-b' })

    expect(samePath(path, join(outer, 'repo', 'merge-a-to-b'))).toBe(true)
  })

  it('defaults to <repo>/.worktrees when no convention exists', () => {
    const r = repo()

    const path = resolveWorktreePath({ cwd: r.cwd, branch: 'merge/a-to-b' })

    expect(samePath(path, join(r.cwd, '.worktrees', 'merge-a-to-b'))).toBe(true)
  })

  it('sanitises slashes in the branch name', () => {
    const r = repo()

    const path = resolveWorktreePath({ cwd: r.cwd, branch: 'merge/feat-x-to-release-y' })

    expect(path.endsWith(join('.worktrees', 'merge-feat-x-to-release-y'))).toBe(true)
  })
})

describe('createMergeWorktree', () => {
  it('creates a worktree based on origin/<target> without touching the main worktree', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    // 主 wt 留一个未提交改动，用来验证隔离性
    writeFileSync(join(r.cwd, 'a.txt'), 'dirty main\n')
    writeFileSync(join(r.cwd, 'untracked.txt'), 'x\n')

    const statusBefore = r.git('status', '--porcelain')
    const headBefore = r.git('rev-parse', 'HEAD')

    const result = createMergeWorktree({
      cwd: r.cwd,
      mergeBranch: 'merge/feat-x-to-main',
      base: 'origin/main',
      path: join(r.root, 'wt-merge'),
    })

    expect(result).toMatchObject({ ok: true, reused: false })
    // 主 wt 完全没被动过
    expect(r.git('status', '--porcelain')).toBe(statusBefore)
    expect(r.git('rev-parse', 'HEAD')).toBe(headBefore)
    // 新 wt 存在且在该 merge 分支上
    expect(existsSync(join(r.root, 'wt-merge', 'a.txt'))).toBe(true)
    const wtBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: join(r.root, 'wt-merge'),
      encoding: 'utf8',
    }).trim()
    expect(wtBranch).toBe('merge/feat-x-to-main')
  })

  it('reuses a worktree that already holds the merge branch', () => {
    const r = repo()
    const existing = join(r.root, 'wt-existing')
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'merge/feat-x-to-main', existing, 'origin/main'], {
      cwd: r.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const result = createMergeWorktree({
      cwd: r.cwd,
      mergeBranch: 'merge/feat-x-to-main',
      base: 'origin/main',
      path: join(r.root, 'wt-new'),
    })

    expect(result).toMatchObject({ ok: true, reused: true })
    expect(samePath((result as { path: string }).path, existing)).toBe(true)
    expect(existsSync(join(r.root, 'wt-new'))).toBe(false)
  })

  it('recreates a stale branch that exists but is not checked out anywhere', () => {
    const r = repo()
    // 一个陈旧 merge 分支，指向旧 commit
    r.git('branch', 'merge/feat-x-to-main', 'HEAD')
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'main')

    const result = createMergeWorktree({
      cwd: r.cwd,
      mergeBranch: 'merge/feat-x-to-main',
      base: 'origin/main',
      path: join(r.root, 'wt-merge'),
    })

    expect(result).toMatchObject({ ok: true, reused: false })
    // 分支被重建到 base 上，而不是保留旧的 HEAD
    const wtHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(r.root, 'wt-merge'), encoding: 'utf8' }).trim()
    const baseHead = r.git('rev-parse', 'origin/main')
    expect(wtHead).toBe(baseHead)
  })

  it('writes the worktree path into .git/info/exclude', () => {
    const r = repo()

    createMergeWorktree({
      cwd: r.cwd,
      mergeBranch: 'merge/feat-x-to-main',
      base: 'origin/main',
      path: join(r.cwd, '.worktrees', 'merge-feat-x-to-main'),
    })

    const exclude = readFileSync(join(r.cwd, '.git', 'info', 'exclude'), 'utf8')
    expect(exclude).toContain('.worktrees')
  })

  // Windows 上创建目录符号链接需要管理员权限或开发者模式，CI 里没有。
  // 该用例针对的是 POSIX 的 /var -> /private/var 情形，在 Windows 上跳过。
  it.skipIf(process.platform === 'win32')('writes a valid exclude entry when the cwd goes through a symlink', () => {
    const r = repo()

    // 复现 macOS /tmp -> /private/tmp、/var -> /private/var 的情形：
    // git 报的是物理路径，而进程 cwd 是逻辑路径。不归一化就会算出空相对路径，
    // 最终在 exclude 里写出一条垃圾 "//"。
    const linkDir = join(r.root, 'link')
    symlinkSync(r.cwd, linkDir, 'dir')

    const result = createMergeWorktree({
      cwd: linkDir,
      mergeBranch: 'merge/feat-x-to-main',
      base: 'origin/main',
      path: join(linkDir, '.worktrees', 'merge-feat-x-to-main'),
    })

    expect(result.ok).toBe(true)

    const exclude = readFileSync(join(r.cwd, '.git', 'info', 'exclude'), 'utf8')
    expect(exclude).toContain('.worktrees')
    // 关键断言：不能出现空段条目
    expect(exclude.split('\n').filter(l => l.trim())).not.toContain('//')
  })
})

describe('mergeInWorktree', () => {
  /**
   * 造两个**分叉**的分支：feat/x 与 main 各自从初始 commit 前进。
   * 关键：source 不能是 target 的后代，否则 merge 会 fast-forward，测不出冲突。
   */
  function diverge(srcEdit: { file: string, content: string }, tgtEdit: { file: string, content: string }): Repo {
    const r = repo()
    // 从初始 commit（也就是 origin/main 的起点）拉出 source 分支
    r.git('checkout', '--quiet', '-b', 'feat/x', 'HEAD')
    writeFileSync(join(r.cwd, srcEdit.file), `${srcEdit.content}\n`)
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'source change')
    r.git('push', '--quiet', 'origin', 'feat/x')

    // main 从自己的起点前进
    r.git('checkout', '--quiet', 'main')
    writeFileSync(join(r.cwd, tgtEdit.file), `${tgtEdit.content}\n`)
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'target change')
    r.git('push', '--quiet', 'origin', 'main')
    return r
  }

  it('merges cleanly and reports success', () => {
    // 各改各的文件 → 不冲突
    const r = diverge({ file: 'b.txt', content: 'from-feat' }, { file: 'c.txt', content: 'from-main' })

    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })

    const result = mergeInWorktree({ path: wtPath, branch: 'feat/x' })

    expect(result).toMatchObject({ ok: true })
    expect(existsSync(join(wtPath, 'b.txt'))).toBe(true)
    expect(existsSync(join(wtPath, 'c.txt'))).toBe(true)
  })

  it('reports CONFLICT with file details and leaves markers in the worktree', () => {
    // 同改 a.txt → 真冲突
    const r = diverge({ file: 'a.txt', content: 'from-feat' }, { file: 'a.txt', content: 'from-main' })

    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })

    const result = mergeInWorktree({ path: wtPath, branch: 'feat/x' })

    expect(result).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect((result as { files: string[] }).files).toContain('a.txt')
    // 冲突标记留在新 wt 里，主 wt 不受影响
    expect(readFileSync(join(wtPath, 'a.txt'), 'utf8')).toContain('<<<<<<<')
    expect(readFileSync(join(r.cwd, 'a.txt'), 'utf8')).not.toContain('<<<<<<<')
  })

  it('does not leave the main worktree in a merging state after a conflict', () => {
    const r = diverge({ file: 'a.txt', content: 'from-feat' }, { file: 'a.txt', content: 'from-main' })

    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })
    mergeInWorktree({ path: wtPath, branch: 'feat/x' })

    expect(existsSync(join(r.cwd, '.git', 'MERGE_HEAD'))).toBe(false)
  })
})

describe('removeMergeWorktree', () => {
  it('removes the worktree directory and its branch', () => {
    const r = repo()
    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })

    const result = removeMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', path: wtPath })

    expect(result).toMatchObject({ ok: true })
    expect(existsSync(wtPath)).toBe(false)
    const branches = r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n')
    expect(branches).not.toContain('merge/feat-x-to-main')
  })

  it('refuses to discard uncommitted changes without force', () => {
    const r = repo()
    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })
    writeFileSync(join(wtPath, 'a.txt'), 'uncommitted\n')

    const result = removeMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', path: wtPath })

    expect(result).toMatchObject({ ok: false })
    expect(existsSync(wtPath)).toBe(true)
  })

  it('discards uncommitted changes when force is set', () => {
    const r = repo()
    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })
    writeFileSync(join(wtPath, 'a.txt'), 'uncommitted\n')

    const result = removeMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', path: wtPath, force: true })

    expect(result).toMatchObject({ ok: true })
    expect(existsSync(wtPath)).toBe(false)
  })

  it('can remove a branch that git refuses to delete while a worktree holds it', () => {
    const r = repo()
    const wtPath = join(r.root, 'wt-merge')
    createMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', base: 'origin/main', path: wtPath })

    // 直接 git branch -D 会失败（B3）
    expect(() => r.git('branch', '-D', 'merge/feat-x-to-main')).toThrow()

    expect(removeMergeWorktree({ cwd: r.cwd, mergeBranch: 'merge/feat-x-to-main', path: wtPath }).ok).toBe(true)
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
