import { isIP } from 'is-ip'

/**
 * remote URL 解析与 PR URL 生成。
 *
 * 从 pr.ts 抽出，保持纯函数（无副作用、无 I/O），便于单测。
 */

export interface ParsedRemote {
  host: string
  repoPath: string
  protocol: string
}

export function parseRemoteUrl(remote: string): ParsedRemote | null {
  const trimmed = remote.trim()
  if (!trimmed)
    return null

  let host = ''
  let repoPath = ''
  let protocol = 'https'

  if (trimmed.startsWith('git@')) {
    const match = trimmed.match(/^git@([^:]+):(.+?)(?:\.git)?$/)
    if (!match)
      return null
    host = match[1]
    repoPath = match[2]
    protocol = 'https'
  }
  else if (trimmed.startsWith('ssh://git@')) {
    const match = trimmed.match(/^ssh:\/\/git@([^/]+)\/(.+?)(?:\.git)?$/)
    if (!match)
      return null
    host = match[1]
    repoPath = match[2]
    protocol = 'https'
  }
  else if (trimmed.startsWith('https://')) {
    const match = trimmed.match(/^https:\/\/([^/]+)\/(.+?)(?:\.git)?$/)
    if (!match)
      return null
    host = match[1]
    repoPath = match[2]
    protocol = 'https'
  }
  else if (trimmed.startsWith('http://')) {
    const match = trimmed.match(/^http:\/\/([^/]+)\/(.+?)(?:\.git)?$/)
    if (!match)
      return null
    host = match[1]
    repoPath = match[2]
    protocol = 'http'
  }
  else {
    return null
  }

  // 内网 IP 一律走 http
  if (isIP(host))
    protocol = 'http'

  return { host, repoPath, protocol }
}

export function generatePRUrl(
  parsed: ParsedRemote,
  source: string,
  target: string,
): string {
  const baseUrl = `${parsed.protocol}://${parsed.host}/${parsed.repoPath}`

  if (parsed.host.includes('github.com'))
    return `${baseUrl}/compare/${target}...${source}`

  const encodedSource = encodeURIComponent(source)
  const encodedTarget = encodeURIComponent(target)
  return `${baseUrl}/merge_requests/new?merge_request%5Bsource_branch%5D=${encodedSource}&merge_request%5Btarget_branch%5D=${encodedTarget}`
}

/**
 * `feat/x` + `main` → `merge/feat-x-to-main`
 */
export function generateMergeBranchName(source: string, target: string): string {
  const sanitizedSource = source.replace(/\//g, '-')
  const sanitizedTarget = target.replace(/\//g, '-')
  return `merge/${sanitizedSource}-to-${sanitizedTarget}`
}

/**
 * 从分支名提取飞书 workitem 号：`feat/M-12345-fix` → `12345`
 */
export function extractWorkitemFromBranch(branchName: string): string | null {
  const match = branchName.match(/[MF]-(\d+)/i)
  return match ? match[1] : null
}

/**
 * 从 merge 分支名反推所有可能的 source/target 组合。
 * 分支名本身有歧义（`merge/a-b-to-c` 可能是 `a-b → c` 或 `a → b-to-c`），
 * 所以返回全部候选让调用方决策。
 */
export function parseMergeBranchNameCandidates(
  mergeBranchName: string,
  allBranches: string[],
): Array<{ source: string, target: string }> {
  if (!mergeBranchName.startsWith('merge/'))
    return []

  const content = mergeBranchName.slice('merge/'.length)
  const positions: number[] = []
  let from = 0
  while (true) {
    const idx = content.indexOf('-to-', from)
    if (idx === -1)
      break
    positions.push(idx)
    from = idx + 1
  }
  if (positions.length === 0)
    return []

  const candidates: Array<{ source: string, target: string }> = []
  const seen = new Set<string>()

  for (let i = positions.length - 1; i >= 0; i--) {
    const pos = positions[i]
    const sourcePart = content.slice(0, pos)
    const targetPart = content.slice(pos + 4)

    const sources = allBranches.filter(b => b.replace(/\//g, '-') === sourcePart)
    const targets = allBranches.filter(b => b.replace(/\//g, '-') === targetPart)

    for (const source of sources) {
      for (const target of targets) {
        const key = `${source}\u0000${target}`
        if (seen.has(key))
          continue
        seen.add(key)
        candidates.push({ source, target })
      }
    }
  }

  return candidates
}

export function generatePRMessage(
  source: string,
  target: string,
  commits: string[],
  workitemId?: string,
): string {
  let message = `### 🔧 PR: \`${source}\` → \`${target}\`\n\n`

  if (workitemId)
    message += `#### 🔗 飞书项目关联\nresolve M-${workitemId}\n\n`

  message += `#### 📝 Commit Summary:\n`

  if (commits.length === 0)
    message += '\n（无差异提交）'
  else
    message += commits.join('\n')

  return message
}
