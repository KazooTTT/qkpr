import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * 端到端：跑真实 CLI 入口，默认关闭 stdin 来验证非 TTY 模式。
 *
 * 这些用例是"AI / 脚本可用性"的合同——它们断言退出码、JSON 结构、
 * 以及"绝不静默成功"这条不变量。
 */

const REPO_ROOT = join(__dirname, '..')
const ENTRY = join(REPO_ROOT, 'src', 'index.ts')

/**
 * 跨平台地定位 tsx 的 JS 入口。
 *
 * 不能直接 spawn `node_modules/.bin/tsx`：Windows 上那是个 .cmd 包装脚本，
 * spawnSync 执行无扩展名文件会直接失败（status 为 null），19 个用例全挂。
 * 用当前 node 可执行文件跑 tsx 的 cli.mjs 在三个平台上都成立。
 */
function resolveTsxCli(): string {
  // 沿着符号链接找到真实包路径，避免写死 .pnpm 目录
  const pkgJson = execFileSync(
    process.execPath,
    ['-p', 'require.resolve("tsx/package.json")'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim()
  return join(dirname(pkgJson), 'dist', 'cli.mjs')
}

const TSX_CLI = resolveTsxCli()

interface Repo {
  root: string
  cwd: string
  git: (...args: string[]) => string
}

const cleanup: Repo[] = []

function setup(): Repo {
  const root = mkdtempSync(join(tmpdir(), 'qkpr-cli-'))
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
  git('remote', 'add', 'origin', 'git@github.com:KazooTTT/demo.git')
  git('remote', 'set-url', '--push', 'origin', join(root, 'remote.git'))
  // origin 的展示 URL 仍是 GitHub（测 PR 链接），fetch 则改写到本地 bare remote。
  git('config', `url.${join(root, 'remote.git')}.insteadOf`, 'git@github.com:KazooTTT/demo.git')

  return { root, cwd: realCwd, git }
}

function repo(): Repo {
  const r = setup()
  cleanup.push(r)
  return r
}

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}

/** 以非 TTY 方式运行 CLI */
function run(cwd: string, args: string[], env: Record<string, string> = {}): RunResult {
  const result = spawnSync(process.execPath, [TSX_CLI, ENTRY, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], // stdin 直接关闭 → 等价于 /dev/null
    env: {
      ...process.env,
      // 关掉更新检查，避免测试依赖网络
      QKPR_SKIP_UPDATE_CHECK: '1',
      // 禁止落到真实剪贴板 / 浏览器
      QKPR_NON_INTERACTIVE: '1',
      ...env,
    },
    timeout: 60_000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

beforeAll(() => {
  if (!existsSync(TSX_CLI))
    throw new Error(`tsx cli not found at ${TSX_CLI}`)
})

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

/** 从本地 bare remote 刷新 origin/* refs（origin 的 fetch URL 是假 GitHub 地址） */
function refreshRemote(r: Repo, ...branches: string[]): void {
  const bare = join(r.root, 'remote.git')
  for (const branch of branches) {
    execFileSync('git', ['fetch', '--quiet', bare, `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: r.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
}

function parseJson<T = any>(stdout: string): T {
  try {
    return JSON.parse(stdout)
  }
  catch (err) {
    throw new Error(`stdout is not valid JSON:\n---\n${stdout}\n---\n${String(err)}`)
  }
}

/** ANSI 转义序列 */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*[a-z]`, 'gi')

describe('qkpr pr --json（非 TTY）', () => {
  it('never hangs and never exits 0 without doing work when target is missing', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')

    const out = run(r.cwd, ['pr', '--json', '--no-push'])

    // 修复前：exit=0，静默什么都没做
    expect(out.status).toBe(3)
    const json = parseJson(out.stdout)
    expect(json).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED' })
  })

  it('does not silently use the current branch when -s is requested without a TTY', () => {
    const r = repo()
    r.git('switch', '-c', 'feat/current')
    r.git('push', '--quiet', 'origin', 'feat/current')

    const out = run(r.cwd, ['pr', '-s', 'main', '--json', '--no-push'])

    expect(out.status).toBe(3)
    expect(parseJson(out.stdout)).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED' })
  })

  it('exits 4 with TARGET_NOT_FOUND for an unknown target, without entering a prompt', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')

    const out = run(r.cwd, ['pr', 'no-such-branch', '--json', '--no-push'])

    expect(out.status).toBe(4)
    const json = parseJson(out.stdout)
    expect(json).toMatchObject({ ok: false, code: 'TARGET_NOT_FOUND' })
    // 修复前会打印 "Falling back to interactive selection" 并卡在菜单
    expect(out.stdout + out.stderr).not.toContain('Select target branch')
  })

  it('exits 4 with BRANCH_NOT_PUSHED when --no-push and the branch is absent on origin', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push'])

    expect(out.status).toBe(4)
    expect(parseJson(out.stdout)).toMatchObject({ ok: false, code: 'BRANCH_NOT_PUSHED' })
  })

  it.each([{}, { QKPR_FORCE_INTERACTIVE: '1' }])('uses the current branch without asking when a target is given (%j)', (env) => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'feat: add thing')
    r.git('push', '--quiet', 'origin', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--no-open', '--no-clipboard', '--no-merge-branch'], env)

    expect(out.status).toBe(0)
    expect(out.stderr).not.toContain('Select source branch')
    const json = parseJson(out.stdout)
    expect(json).toMatchObject({
      ok: true,
      source: 'feat/x',
      target: 'main',
      url: 'https://github.com/KazooTTT/demo/compare/main...feat/x',
      mergeBranchName: 'merge/feat-x-to-main',
    })
    expect(json.commits).toContain('- feat: add thing')
  })

  it('searches both branch menus with -s, without putting prompts on JSON stdout', async () => {
    const r = repo()
    r.git('switch', '-c', 'feat/current')
    r.git('branch', 'feat/needle')
    r.git('branch', 'release/stable')
    r.git('switch', '--quiet', 'feat/needle')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'feat: needle')
    r.git('push', '--quiet', 'origin', 'feat/needle')
    r.git('switch', '--quiet', 'feat/current')

    const child = spawn(process.execPath, [TSX_CLI, ENTRY, 'pr', '-s', '--json', '--no-push', '--no-open', '--no-clipboard', '--no-merge-branch'], {
      cwd: r.cwd,
      env: { ...process.env, QKPR_FORCE_INTERACTIVE: '1' },
      timeout: 8000,
    })

    const keys: [RegExp, string][] = [
      [/Select source branch.*type to search/, 'NEEDLE'],
      [/Select source branch NEEDLE\r?\n[^\n]*feat\/needle/, '\r'],
      [/Select target branch.*type to search/, 'STABLE'],
      [/Select target branch STABLE\r?\n[^\n]*release\/stable/, '\r'],
    ]
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk)
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk
      const next = keys[0]
      if (next && next[0].test(stripVTControlCharacters(stderr))) {
        keys.shift()
        child.stdin.write(next[1])
      }
    })
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })

    expect(status, stderr).toBe(0)
    expect(keys).toHaveLength(0)
    expect(parseJson(stdout)).toMatchObject({ ok: true, source: 'feat/needle', target: 'release/stable' })
  }, 30000)

  it('does not create any worktree or branch for a plain --json query', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'feat: add thing')
    r.git('push', '--quiet', 'origin', 'feat/x')

    const branchesBefore = r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
    const worktreesBefore = r.git('worktree', 'list', '--porcelain')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    // 纯查询：没有 merge-branch / createWorktree / mergeInWorktree 步骤
    expect(json.steps.map((s: any) => s.kind)).toEqual([])
    expect(json.worktreePath).toBeUndefined()
    // 仓库状态没被动过
    expect(r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe(branchesBefore)
    expect(r.git('worktree', 'list', '--porcelain')).toBe(worktreesBefore)
  })

  it('emits no ANSI escapes on stdout in --json mode', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push'])

    expect(out.stdout.replace(ANSI, '')).toBe(out.stdout)
    expect(out.stdout).not.toContain('🚀')
    expect(out.stdout).not.toContain('╔')
  })

  it('does not touch the clipboard, browser or remote in --json --no-push mode', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')
    const remoteRefsBefore = execFileSync('git', ['for-each-ref', '--format=%(refname)'], {
      cwd: join(r.root, 'remote.git'),
      encoding: 'utf8',
    })
    const headBefore = r.git('rev-parse', 'HEAD')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push'])

    expect(out.status).toBe(0)
    expect(out.stdout + out.stderr).not.toContain('Opening PR page')
    expect(out.stdout + out.stderr).not.toContain('copied to clipboard')
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], {
      cwd: join(r.root, 'remote.git'),
      encoding: 'utf8',
    })).toBe(remoteRefsBefore)
    expect(r.git('rev-parse', 'HEAD')).toBe(headBefore)
  })
})

describe('qkpr pr --dry-run', () => {
  it('prints the plan and performs no step', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main', 'feat/x')

    const branchesBefore = r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
    const worktreesBefore = r.git('worktree', 'list', '--porcelain')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--dry-run', '--worktree', '--merge-branch'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    expect(json.ok).toBe(true)
    expect(json.dryRun).toBe(true)
    expect(json.steps.map((s: any) => s.kind)).toContain('createWorktree')
    // 计划里的步骤都没有真正执行
    expect(r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe(branchesBefore)
    expect(r.git('worktree', 'list', '--porcelain')).toBe(worktreesBefore)
  })
})

describe('qkpr pr --worktree（非 TTY，端到端）', () => {
  it('creates an isolated worktree and leaves the current worktree untouched', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    writeFileSync(join(r.cwd, 'b.txt'), 'b\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'feat: add b')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main', 'feat/x')
    // 未提交改动 + 未跟踪文件
    writeFileSync(join(r.cwd, 'a.txt'), 'dirty\n')
    writeFileSync(join(r.cwd, 'untracked.txt'), 'x\n')

    const dirtyBefore = r.git('status', '--porcelain')
    const headBefore = r.git('rev-parse', 'HEAD')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--worktree', '--merge-branch'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    expect(json.ok).toBe(true)
    const wtStep = json.steps.find((s: any) => s.kind === 'createWorktree')
    expect(wtStep).toBeTruthy()
    expect(wtStep.base).toBe('origin/main')

    // 主工作区一个字都没动
    expect(r.git('status', '--porcelain')).toBe(dirtyBefore)
    expect(r.git('rev-parse', 'HEAD')).toBe(headBefore)
    expect(readFileSync(join(r.cwd, 'a.txt'), 'utf8')).toBe('dirty\n')

    // 隔离目录真的建出来了
    expect(existsSync(join(wtStep.path, 'a.txt'))).toBe(true)
  })

  it('exits 5 when the merge preview hits a conflict', () => {
    const r = repo()
    r.git('push', '--quiet', 'origin', 'main')
    // source 与 target 改同一行
    r.git('checkout', '--quiet', '-b', 'feat/x')
    writeFileSync(join(r.cwd, 'a.txt'), 'from-feat\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'feat change')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('checkout', '--quiet', 'main')
    writeFileSync(join(r.cwd, 'a.txt'), 'from-main\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'main change')
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main', 'feat/x')

    const out = run(r.cwd, ['pr', 'feat/x', 'main', '--json', '--no-push', '--worktree', '--merge-branch'])

    expect(out.status).toBe(5)
    const json = parseJson(out.stdout)
    expect(json).toMatchObject({ ok: false, code: 'CONFLICT' })
    // 主工作区没有被卷进 merge
    expect(readFileSync(join(r.cwd, 'a.txt'), 'utf8')).toBe('from-main\n')
    expect(existsSync(join(r.cwd, '.git', 'MERGE_HEAD'))).toBe(false)
  })
})

describe('qkpr pr --check', () => {
  it('leaves no trace after a clean check', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    writeFileSync(join(r.cwd, 'b.txt'), 'b\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'add b')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main', 'feat/x')

    const branchesBefore = r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--check'])

    expect(out.status).toBe(0)
    expect(parseJson(out.stdout)).toMatchObject({ ok: true, conflict: false })
    expect(r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe(branchesBefore)
    expect(r.git('worktree', 'list', '--porcelain').split('worktree ').length).toBe(2)
  })
})

describe('qkpr pr --check 冲突退出码', () => {
  it('exits 5 when --check detects a conflict', () => {
    const r = repo()
    r.git('push', '--quiet', 'origin', 'main')
    r.git('checkout', '--quiet', '-b', 'feat/x')
    writeFileSync(join(r.cwd, 'a.txt'), 'from-feat\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'feat change')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('checkout', '--quiet', 'main')
    writeFileSync(join(r.cwd, 'a.txt'), 'from-main\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'main change')
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main', 'feat/x')

    const out = run(r.cwd, ['pr', 'feat/x', 'main', '--json', '--no-push', '--check'])

    expect(out.status).toBe(5)
    expect(parseJson(out.stdout)).toMatchObject({ ok: true, conflict: true })
  })
})

describe('qkpr pr fetch origin/<target>', () => {
  function staleOriginMain(r: Repo): { stale: string, latest: string } {
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main')
    const stale = r.git('rev-parse', 'origin/main')

    r.git('checkout', '--quiet', 'main')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'main advanced on remote')
    r.git('push', '--quiet', 'origin', 'main')
    const latest = r.git('rev-parse', 'main')
    // 不能在当前 worktree 占用 main 时 `branch --force main`
    r.git('reset', '--hard', '--quiet', stale)
    r.git('update-ref', 'refs/remotes/origin/main', stale)
    return { stale, latest }
  }

  it('refreshes a stale origin/<target> before --check', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')
    const { latest } = staleOriginMain(r)
    r.git('checkout', '--quiet', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--check'])

    expect(out.status).toBe(0)
    expect(parseJson(out.stdout)).toMatchObject({ ok: true, conflict: false })
    expect(r.git('rev-parse', 'origin/main')).toBe(latest)
    const check = parseJson(out.stdout).steps.find((s: any) => s.kind === 'checkConflict')
    expect(check).toMatchObject({ base: 'origin/main' })
  })

  it('refreshes a stale origin/<target> before --worktree --merge-branch', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    writeFileSync(join(r.cwd, 'b.txt'), 'b\n')
    r.git('add', '.')
    r.git('commit', '--quiet', '-m', 'feat: add b')
    r.git('push', '--quiet', 'origin', 'feat/x')
    const { latest } = staleOriginMain(r)
    r.git('checkout', '--quiet', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--worktree', '--merge-branch', '--no-open', '--no-clipboard'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    expect(json.ok).toBe(true)
    expect(r.git('rev-parse', 'origin/main')).toBe(latest)
    const wtStep = json.steps.find((s: any) => s.kind === 'createWorktree')
    expect(wtStep).toMatchObject({ base: 'origin/main' })
    const mergeBase = execFileSync('git', ['rev-parse', 'HEAD~1'], {
      cwd: wtStep.path,
      encoding: 'utf8',
    }).trim()
    // merge commit 的第一父提交应是刷新后的 origin/main，而不是过期快照
    expect(mergeBase).toBe(latest)
  })

  it('skips the remote fetch when --no-fetch is set', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')
    const { stale } = staleOriginMain(r)
    r.git('checkout', '--quiet', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--check', '--no-fetch'])

    expect(out.status).toBe(0)
    expect(parseJson(out.stdout)).toMatchObject({ ok: true, conflict: false })
    expect(r.git('rev-parse', 'origin/main')).toBe(stale)
  })

  it('exits 4 with FETCH_FAILED when origin cannot be fetched', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('config', '--unset-all', `url.${join(r.root, 'remote.git')}.insteadOf`)
    r.git('remote', 'set-url', 'origin', join(r.root, 'missing.git'))

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--check'])

    expect(out.status).toBe(4)
    expect(parseJson(out.stdout)).toMatchObject({ ok: false, code: 'FETCH_FAILED' })
  })

  it('exits 4 with ALREADY_MERGED when source is already on refreshed origin/<target>', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')
    r.git('checkout', '--quiet', 'main')
    r.git('merge', '--quiet', '--no-edit', 'feat/x')
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main', 'feat/x')
    r.git('checkout', '--quiet', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push', '--worktree', '--merge-branch'])

    expect(out.status).toBe(4)
    expect(parseJson(out.stdout)).toMatchObject({ ok: false, code: 'ALREADY_MERGED' })
    expect(r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).not.toContain('merge/feat-x-to-main')
  })
})

describe('qkpr branches --json', () => {
  it('lists branches with their pushed state', () => {
    const r = repo()
    r.git('push', '--quiet', 'origin', 'main')
    refreshRemote(r, 'main')
    r.git('branch', 'feat/local-only')

    const out = run(r.cwd, ['branches', '--json'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    expect(json.ok).toBe(true)
    expect(json.branches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'main', pushed: true }),
        expect.objectContaining({ name: 'feat/local-only', pushed: false }),
      ]),
    )
  })
})

describe('qkpr worktree list --json', () => {
  it('lists worktrees with branch and path', () => {
    const r = repo()

    const out = run(r.cwd, ['worktree', 'list', '--json'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    expect(json.ok).toBe(true)
    expect(json.worktrees).toHaveLength(1)
    expect(json.worktrees[0]).toMatchObject({ branch: 'main' })
  })
})

describe('退出码协议', () => {
  it('exits 4 outside a git repository instead of 0', () => {
    const root = mkdtempSync(join(tmpdir(), 'qkpr-nogit-'))
    cleanup.push({ root, cwd: root, git: () => '' })

    const out = run(root, ['pr', 'main', '--json', '--no-push'])

    expect(out.status).toBe(4)
    expect(parseJson(out.stdout)).toMatchObject({ ok: false, code: 'NOT_A_REPO' })
  })

  it('exits 2 on an unknown flag', () => {
    const r = repo()

    const out = run(r.cwd, ['pr', '--nonsense-flag'])

    expect(out.status).toBe(2)
  })

  it('prints help to stdout with exit 0 for --help', () => {
    const r = repo()

    const out = run(r.cwd, ['--help'])

    expect(out.status).toBe(0)
    expect(out.stdout).toContain('qkpr')
  })
})

describe('非 --json 模式的输出卫生（C4）', () => {
  it('keeps human log off stdout in --json mode', () => {
    const r = repo()
    r.git('checkout', '--quiet', '-b', 'feat/x')
    r.git('commit', '--quiet', '--allow-empty', '-m', 'work')
    r.git('push', '--quiet', 'origin', 'feat/x')

    const out = run(r.cwd, ['pr', 'main', '--json', '--no-push'])

    // stdout 必须是纯净的 JSON，没有 banner / 进度
    expect(() => JSON.parse(out.stdout)).not.toThrow()
    expect(out.stderr).toContain('Current Repository') // 人类日志落到 stderr
  })
})

describe('qkpr skill', () => {
  it('prints the bundled SKILL.md to stdout', () => {
    const r = repo()

    const out = run(r.cwd, ['skill', '--print'])

    expect(out.status).toBe(0)
    expect(out.stdout).toContain('name: qkpr')
    expect(out.stdout).toContain('--no-push')
    expect(out.stdout).toContain('--no-fetch')
    expect(out.stdout).toContain('npx qkpr@latest')
  })

  it('writes SKILL.md into an explicit directory', () => {
    const r = repo()
    const target = join(r.root, 'skills-out')

    const out = run(r.cwd, ['skill', '--dir', target, '--json'])

    expect(out.status).toBe(0)
    const json = parseJson(out.stdout)
    expect(json).toMatchObject({ ok: true, path: join(target, 'SKILL.md') })
    expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toContain('name: qkpr')
  })
})
