import type { PRPlan } from '../src/core/plan'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPRPlan } from '../src/core/pr-plan'

interface Repo {
  root: string
  cwd: string
  git: (...args: string[]) => string
}

function setup(): Repo {
  const root = mkdtempSync(join(tmpdir(), 'qkpr-plan-'))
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
  // 用真实 URL 形状，避免 parseRemoteUrl 拒绝本地路径
  git('remote', 'add', 'origin', 'git@github.com:KazooTTT/demo.git')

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

/** 推一个分支到本地 bare remote，模拟"已 push" */
function pushBranch(r: Repo, branch: string): void {
  r.git('remote', 'set-url', '--push', 'origin', join(r.root, 'remote.git'))
  r.git('push', '--quiet', 'origin', `${branch}:refs/heads/${branch}`)
}

/**
 * 从本地 bare remote 刷新 origin/* refs。
 * 不能用 `git fetch origin`——origin 的 fetch URL 是假的 GitHub 地址（用于测试 URL 生成）。
 */
function refreshRemote(r: Repo, ...branches: string[]): void {
  const bare = join(r.root, 'remote.git')
  for (const branch of branches) {
    execFileSync('git', ['fetch', '--quiet', bare, `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: r.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
}

function expectError(result: PRPlan | { ok: false, code: string }, code: string): void {
  expect(result).toMatchObject({ ok: false, code })
}

describe('buildPRPlan — 前置条件', () => {
  it('fails with NOT_A_REPO outside a repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'qkpr-nogit-'))
    cleanup.push({ root, cwd: root, git: () => '' })

    const plan = buildPRPlan({ cwd: root, source: 'a', target: 'main', push: undefined, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'NOT_A_REPO')
  })

  it('fails with NO_REMOTE when origin is missing', () => {
    const r = repo()
    r.git('remote', 'remove', 'origin')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'main', target: 'main', push: undefined, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'NO_REMOTE')
  })

  it('fails with SOURCE_NOT_FOUND for an unknown source branch', () => {
    const r = repo()

    const plan = buildPRPlan({ cwd: r.cwd, source: 'nope', target: 'main', push: undefined, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'SOURCE_NOT_FOUND')
  })
})

describe('buildPRPlan — target 解析（A4 回归）', () => {
  it('fails with TARGET_NOT_FOUND instead of falling back to an interactive menu', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'no-such-branch', push: undefined, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'TARGET_NOT_FOUND')
    // 修复前该分支会打印 "Falling back to interactive selection" 并进入 prompt
    expect(JSON.stringify(plan)).not.toContain('Falling back')
  })

  it('offers a hint listing available branches', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'no-such', push: undefined, worktree: false, mergeBranch: false, check: false })

    expect((plan as { ok: false, hint?: string }).hint).toContain('qkpr branches')
  })

  it('fails with CONFIRMATION_REQUIRED when no target is supplied', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: undefined, push: undefined, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'CONFIRMATION_REQUIRED')
  })

  it('fails with SAME_BRANCH when source equals target', () => {
    const r = repo()

    const plan = buildPRPlan({ cwd: r.cwd, source: 'main', target: 'main', push: undefined, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'SAME_BRANCH')
  })
})

describe('buildPRPlan — push 决策', () => {
  it('fails with BRANCH_NOT_PUSHED when push is explicitly disabled and the branch is absent on origin', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false })

    // 关键：不是"取默认值硬跑"，而是报错，避免产出指向不存在分支的 PR 链接
    expectError(plan, 'BRANCH_NOT_PUSHED')
  })

  it('emits a push step when push is enabled and the branch is absent on origin', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: true, worktree: false, mergeBranch: false, check: false }) as PRPlan

    expect(plan.steps.map(s => s.kind)).toContain('push')
  })

  it('omits the push step when the branch already exists on origin', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: true, worktree: false, mergeBranch: false, check: false }) as PRPlan

    expect(plan.steps.map(s => s.kind)).not.toContain('push')
  })
})

describe('buildPRPlan — already merged / commit base', () => {
  it('fails with ALREADY_MERGED when source is already contained in origin/<target>', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')
    r.git('checkout', '--quiet', 'main')
    r.git('merge', '--quiet', '--no-edit', 'feat/x')
    pushBranch(r, 'main')
    refreshRemote(r, 'main', 'feat/x')
    r.git('checkout', '--quiet', 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false })

    expectError(plan, 'ALREADY_MERGED')
    expect((plan as { details?: { baseRef?: string } }).details?.baseRef).toBe('origin/main')
  })

  it('computes the commit summary against origin/<target>, not a stale local target', () => {
    const r = repo()
    r.git('commit', '--quiet', '--allow-empty', '-m', 'main: already on origin')
    pushBranch(r, 'main')
    refreshRemote(r, 'main')

    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'feat: only on source')
    pushBranch(r, 'feat/x')
    r.git('branch', '--force', 'main', 'origin/main~1')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false }) as PRPlan

    expect(plan.ok).toBe(true)
    expect(plan.commits).toEqual(['- feat: only on source'])
    expect(plan.commits.join('\n')).not.toContain('main: already on origin')
  })
})

describe('buildPRPlan — 输出内容', () => {
  it('builds a GitHub compare URL and a commit summary', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'feat: add thing')
    pushBranch(r, 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false }) as PRPlan

    expect(plan.url).toBe('https://github.com/KazooTTT/demo/compare/main...feat/x')
    expect(plan.commits).toContain('- feat: add thing')
    expect(plan.message).toContain('feat: add thing')
  })

  it('derives the merge branch name from source and target', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false }) as PRPlan

    expect(plan.mergeBranchName).toBe('merge/feat-x-to-main')
  })

  it('includes a Feishu workitem reference when given', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')

    const plan = buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false, workitem: '12345' }) as PRPlan

    expect(plan.message).toContain('resolve M-12345')
  })
})

describe('buildPRPlan — 副作用开关（C5 回归）', () => {
  const base = { push: false, worktree: false, mergeBranch: false, check: false }

  it('emits no open/copy steps when both are disabled', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')

    const plan = buildPRPlan({ ...base, cwd: r.cwd, source: 'feat/x', target: 'main', open: false, clipboard: false }) as PRPlan

    expect(plan.steps.map(s => s.kind)).not.toContain('openUrl')
    expect(plan.steps.map(s => s.kind)).not.toContain('copyClipboard')
  })

  it('emits an open step and a clipboard step when enabled', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')

    const plan = buildPRPlan({ ...base, cwd: r.cwd, source: 'feat/x', target: 'main', open: true, clipboard: true }) as PRPlan

    expect(plan.steps.map(s => s.kind)).toEqual(expect.arrayContaining(['openUrl', 'copyClipboard']))
  })
})

describe('buildPRPlan — worktree 步骤', () => {
  it('plans a worktree based on origin/<target>, not the stale local target', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')
    pushBranch(r, 'main')
    refreshRemote(r, 'main', 'feat/x')

    const plan = buildPRPlan({
      cwd: r.cwd,
      source: 'feat/x',
      target: 'main',
      push: false,
      worktree: true,
      worktreePath: join(r.root, 'wt-merge'),
      mergeBranch: true,
      check: false,
    }) as PRPlan

    const create = plan.steps.find(s => s.kind === 'createWorktree')
    expect(create).toMatchObject({ kind: 'createWorktree', base: 'origin/main' })
  })

  it('reuses an existing worktree instead of failing when the branch is already checked out', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')
    pushBranch(r, 'main')
    refreshRemote(r, 'main', 'feat/x')

    const existing = join(r.root, 'wt-existing')
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'merge/feat-x-to-main', existing, 'origin/main'], {
      cwd: r.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const plan = buildPRPlan({
      cwd: r.cwd,
      source: 'feat/x',
      target: 'main',
      push: false,
      worktree: true,
      worktreePath: join(r.root, 'wt-new'),
      mergeBranch: true,
      check: false,
    }) as PRPlan

    const create = plan.steps.find(s => s.kind === 'createWorktree')
    expect(create).toMatchObject({ kind: 'createWorktree', reuse: true })
    expect(samePath((create as { path: string }).path, existing)).toBe(true)
  })

  it('never emits checkoutInPlace in worktree mode', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')
    pushBranch(r, 'main')
    refreshRemote(r, 'main', 'feat/x')

    const plan = buildPRPlan({
      cwd: r.cwd,
      source: 'feat/x',
      target: 'main',
      push: false,
      worktree: true,
      mergeBranch: true,
      check: false,
    }) as PRPlan

    expect(plan.steps.map(s => s.kind)).not.toContain('checkoutInPlace')
    expect(plan.steps.map(s => s.kind)).not.toContain('resetInPlace')
  })
})

describe('buildPRPlan — 纯函数', () => {
  it('has no side effects: HEAD, branch list and worktree list are unchanged', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')
    pushBranch(r, 'main')
    refreshRemote(r, 'main', 'feat/x')

    const before = {
      head: r.git('rev-parse', 'HEAD'),
      branch: r.git('rev-parse', '--abbrev-ref', 'HEAD'),
      branches: r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort(),
      worktrees: r.git('worktree', 'list', '--porcelain'),
    }

    buildPRPlan({ cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: true, mergeBranch: true, check: false })

    expect({
      head: r.git('rev-parse', 'HEAD'),
      branch: r.git('rev-parse', '--abbrev-ref', 'HEAD'),
      branches: r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort(),
      worktrees: r.git('worktree', 'list', '--porcelain'),
    }).toEqual(before)
  })

  it('returns the same plan for the same input', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    pushBranch(r, 'feat/x')

    const input = { cwd: r.cwd, source: 'feat/x', target: 'main', push: false, worktree: false, mergeBranch: false, check: false }
    expect(buildPRPlan(input)).toEqual(buildPRPlan(input))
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
