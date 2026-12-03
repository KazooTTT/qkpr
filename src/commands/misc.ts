import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { getAllBranchesDetailed, getGitInfo, listWorktrees } from '../core/git.js'
import { Output } from '../core/output.js'
import { planError } from '../core/plan.js'
import { listMergeWorktrees, removeMergeWorktree } from '../core/worktree.js'

/**
 * `qkpr branches [--json]` —— 纯查询，零副作用。
 */
export function runBranchesCommand(options: { json?: boolean }): number {
  const output = new Output({ json: options.json, quiet: false })
  const cwd = process.cwd()

  const info = getGitInfo(cwd)
  if (!info.isGitRepo) {
    const err = planError('NOT_A_REPO', 'Not a Git repository.')
    output.result(err)
    return 4
  }

  const branches = getAllBranchesDetailed(cwd)

  if (output.json) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      current: info.detached ? null : info.currentBranch,
      detached: info.detached,
      remote: info.remoteUrl,
      branches,
    })}\n`)
    return 0
  }

  for (const b of branches) {
    const marker = b.name === info.currentBranch ? '* ' : '  '
    const state = b.pushed ? 'pushed' : 'local-only'
    output.log(`${marker}${b.name.padEnd(45)} ${state}`)
  }
  return 0
}

/**
 * `qkpr worktree list|clean [--json]`
 */
export async function runWorktreeCommand(options: {
  action: string
  json?: boolean
  force?: boolean
  yes?: boolean
}): Promise<number> {
  const output = new Output({ json: options.json, quiet: false })
  const cwd = process.cwd()
  const action = (options.action || '').toLowerCase()

  if (action === 'list') {
    const worktrees = listWorktrees(cwd)
    const merges = listMergeWorktrees(cwd)

    if (output.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, worktrees, mergeWorktrees: merges })}\n`)
      return 0
    }

    if (worktrees.length === 0) {
      output.log('No worktrees.')
      return 0
    }
    for (const w of worktrees)
      output.log(`${w.branch ?? '(detached)'}  ${w.path}`)
    return 0
  }

  if (action === 'clean') {
    const merges = listMergeWorktrees(cwd)
    if (merges.length === 0) {
      if (output.json)
        process.stdout.write(`${JSON.stringify({ ok: true, removed: [] })}\n`)
      else
        output.log('No merge worktrees to clean.')
      return 0
    }

    const removed: Array<{ branch: string, path: string }> = []
    const failed: Array<{ branch: string, path: string, message: string }> = []

    for (const wt of merges) {
      const result = removeMergeWorktree({
        cwd,
        mergeBranch: wt.branch,
        path: wt.path,
        force: options.force,
      })
      if (result.ok)
        removed.push(wt)
      else
        failed.push({ ...wt, message: result.message })
    }

    if (output.json) {
      process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, removed, failed })}\n`)
      return failed.length === 0 ? 0 : 6
    }

    for (const r of removed)
      output.success(`✅  Removed ${r.branch} (${r.path})`)
    for (const f of failed)
      output.error(`❌  ${f.branch}: ${f.message}`)

    return failed.length === 0 ? 0 : 6
  }

  const err = planError('USAGE', `Unknown worktree action: ${options.action}`, {
    hint: 'Available actions: list, clean',
  })
  output.result(err)
  return 2
}

/**
 * `qkpr skill [--print] [--dir <path>]`
 *
 * 把自带的 SKILL.md 交出去，方便 agent 直接安装到自己目录：
 *   - 默认写到 ~/.config/alma/skills/qkpr/SKILL.md
 *   - --print 直接输出到 stdout（便于 pipe）
 *   - --dir 指定目标目录
 */
export function runSkillCommand(options: { print?: boolean, dir?: string, json?: boolean }): number {
  const output = new Output({ json: options.json, quiet: false })

  const source = resolveSkillSource()
  if (!source) {
    output.result(planError('GIT_FAILED', 'Bundled SKILL.md not found in this installation.', {
      hint: 'Reinstall qkpr, or read skills/qkpr/SKILL.md from the repository.',
    }))
    return 1
  }

  const content = readFileSync(source, 'utf8')

  if (options.print) {
    process.stdout.write(content)
    return 0
  }

  const targetDir = options.dir ?? join(homedir(), '.config', 'alma', 'skills', 'qkpr')
  const target = join(targetDir, 'SKILL.md')

  mkdirSync(targetDir, { recursive: true })
  writeFileSync(target, content)

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, path: target, bytes: content.length })}\n`)
  }
  else {
    output.success(`✅  Installed qkpr skill to ${target}`)
  }
  return 0
}

/** 在源码运行与打包运行两种情形下定位 SKILL.md */
function resolveSkillSource(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  // dist/index.mjs → <pkgRoot>/skills/qkpr/SKILL.md
  // src/commands/misc.ts → <pkgRoot>/skills/qkpr/SKILL.md
  const candidates = [
    join(here, '..', 'skills', 'qkpr', 'SKILL.md'),
    join(here, '..', '..', 'skills', 'qkpr', 'SKILL.md'),
  ]
  return candidates.find(p => existsSync(p)) ?? null
}
