import type { GitCounts, GitDiff, GitSessionEntry, RepoStatus } from '@shared/git'

/** Git 段自动刷新间隔。 */
export const GIT_POLL_MS = 30_000

/** 详情抽屉里的 Git 引用：`git:remote`、`git:release`、`git:<会话名>`、`git:<会话名>::<子仓库相对路径>`。 */
export const GIT_REF_PREFIX = 'git:'
export const GIT_REMOTE_REF = 'git:remote'
export const GIT_RELEASE_REF = 'git:release'
export const gitSessionRef = (session: string, rel?: string): string => `${GIT_REF_PREFIX}${session}${rel === undefined ? '' : `::${rel}`}`

export type GitRefTarget = { kind: 'remote' } | { kind: 'release' } | { kind: 'session'; session: string; rel?: string }

export function parseGitRef(ref: string): GitRefTarget | null {
  if (!ref.startsWith(GIT_REF_PREFIX)) return null
  const rest = ref.slice(GIT_REF_PREFIX.length)
  if (rest === 'remote') return { kind: 'remote' }
  if (rest === 'release') return { kind: 'release' }
  if (rest === '') return null
  const i = rest.indexOf('::')
  return i < 0 ? { kind: 'session', session: rest } : { kind: 'session', session: rest.slice(0, i), rel: rest.slice(i + 2) }
}

/** 是否应轮询：Git 段展开且窗口可见。 */
export const shouldPollGit = (expanded: boolean, visible: boolean): boolean => expanded && visible

/** 工作区摘要：干净为 ✓；否则按 冲突 / 已暂存 / 修改 / 未跟踪 列出非零项（如 `●3 修改 +1 未跟踪`）。 */
export function summarizeCounts(c: GitCounts): string {
  const parts: string[] = []
  if (c.conflicted > 0) parts.push(`⚠${c.conflicted} 冲突`)
  if (c.staged > 0) parts.push(`${c.staged} 已暂存`)
  if (c.modified > 0) parts.push(`●${c.modified} 修改`)
  if (c.untracked > 0) parts.push(`+${c.untracked} 未跟踪`)
  return parts.length === 0 ? '✓' : parts.join(' ')
}

export const isDirty = (c: GitCounts): boolean => c.staged + c.modified + c.untracked + c.conflicted > 0

/** 差异文字：`↑2 ↓1`；对方分支不存在为"无该分支"；0/0 为"一致"。 */
export function formatDiff(d: GitDiff | undefined): string {
  if (!d) return '—'
  if (d.missing) return '无该分支'
  if (d.ahead === 0 && d.behind === 0) return '一致'
  return `↑${d.ahead} ↓${d.behind}`
}

export type RowTone = 'normal' | 'conflict' | 'error' | 'warn'

/** 行颜色：冲突标红；git 出错标红；主工作目录有改动（它应保持干净）提示橙色。 */
export function rowTone(s: RepoStatus, cwdKind?: GitSessionEntry['cwdKind']): RowTone {
  if (s.counts.conflicted > 0) return 'conflict'
  if (s.error !== undefined) return 'error'
  if (cwdKind === 'integration' && isDirty(s.counts)) return 'warn'
  return 'normal'
}

/** 整条会话行（含嵌套子仓库）的颜色：任一子仓库冲突也标红。 */
export function entryTone(e: GitSessionEntry): RowTone {
  const tones = [rowTone(e.status, e.cwdKind), ...e.status.subRepos.map((n) => rowTone(n))]
  return tones.includes('conflict') ? 'conflict' : tones.includes('error') ? 'error' : tones.includes('warn') ? 'warn' : 'normal'
}

/** 上次 fetch 的相对时间文案。 */
export function fetchedLabel(fetchedAt: number | undefined, now: number): string {
  if (fetchedAt === undefined) return '从未 fetch'
  const min = Math.floor(Math.max(0, now - fetchedAt) / 60_000)
  if (min < 1) return '刚刚 fetch'
  if (min < 60) return `${min} 分钟前 fetch`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h} 小时前 fetch` : `${Math.floor(h / 24)} 天前 fetch`
}

/** 分段头上的注意计数：冲突或出错的 worktree 行数。 */
export const gitAttention = (entries: readonly GitSessionEntry[]): number => entries.filter((e) => ['conflict', 'error'].includes(entryTone(e))).length

/** 会话 worktree 目录集合的签名：目录变化（新建 worktree、会话重启）时触发立即刷新。 */
export const cwdSignature = (sessions: readonly { name: string; cwd: string }[]): string => sessions.map((s) => `${s.name}=${s.cwd}`).sort().join('|')
