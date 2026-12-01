/**
 * Artifact（TK-339 / D-64）：项目 artifact 目录（`artifactDir`，仓库内相对路径）下的文档。
 * 详见 docs/requirements/artifacts.md。
 */

/** 可预览的主文件类型 */
export type ArtifactKind = 'md' | 'html'

export interface ArtifactDoc {
  /** 文档 id：相对 artifactDir 的路径（单文件文档 = 文件路径，文件夹文档 = 文件夹路径），用 `/` 分隔 */
  id: string
  title: string
  kind: ArtifactKind
  /** 是否文件夹文档（文件夹内恰好一个 md / html，其余是资源） */
  folder: boolean
  /** 主文件：相对 artifactDir 的路径 */
  main: string
  /** 讨论文件：相对 artifactDir 的路径（单文件 `a/b.md` → `a/b.discussion.json`；文件夹文档 → 文件夹内 `<主文件名>.discussion.json`） */
  discussion: string
  /** 最近更新时间（毫秒；文件夹文档取其中文件的最大值，不含讨论文件） */
  mtime: number
}

/** 讨论里的一条消息：用户提问 / agent 回答 */
export interface ArtifactMessage {
  /** ISO 时间 */
  at: string
  /** `user` 或会话名 */
  actor: string
  body: string
}

/** 仓库里的 `.discussion.json` */
export interface ArtifactDiscussionFile {
  version: 1
  /** 文档 id（改名后同步） */
  doc: string
  messages: ArtifactMessage[]
}

/** 界面列表项 */
export interface ArtifactListItem extends ArtifactDoc {
  pinned: boolean
  /** 未入库（只在数据目录暂存）的讨论条数 */
  pending: number
}

/** 讨论历史里的一条（pending = 还没写进仓库） */
export interface ArtifactHistoryItem extends ArtifactMessage {
  pending?: boolean
}

export interface ArtifactContent {
  doc: ArtifactListItem
  /** 主文件全文 */
  content: string
  history: ArtifactHistoryItem[]
}

export interface ArtifactSearchHit {
  doc: ArtifactListItem
  /** 命中的位置：标题 / 内容 */
  field: 'title' | 'content'
  /** 内容命中时的上下文片段 */
  snippet?: string
}

/** artifact 状态推送（列表变化 / 讨论变化） */
export interface ArtifactsChanged {
  /** 内容或讨论有变化的文档 id；缺省 = 整体刷新 */
  docs?: string[]
}

/** 预览协议的 scheme（与 main/artifacts/protocol.ts 的 ARTIFACT_SCHEME 一致；renderer 不能 import main，这里复述） */
export const ARTIFACT_PREVIEW_SCHEME = 'flagship-artifact'

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ['md', 'html']
export const DISCUSSION_SUFFIX = '.discussion.json'

/** 主入口时间线 user_input 的 targetRef（界面据此显示「→ 文档」角标） */
export const artifactTargetRef = (id: string): string => `artifact:${id}`

/** 用户在文档面板 / 主入口 @文档 发言时交给 architect 的首行。 */
export const artifactMessagePrefix = (id: string): string => `[关于 artifact ${id}]`

/** 文件名对应的文档类型；讨论文件与其他文件返回 undefined。 */
export function kindOfFile(name: string): ArtifactKind | undefined {
  const lower = name.toLowerCase()
  if (lower.endsWith(DISCUSSION_SUFFIX)) return undefined
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  return undefined
}

const stripExt = (name: string): string => name.replace(/\.[^./]+$/, '')
const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const dirName = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const joinRel = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`)

/** 文档的讨论文件路径（相对 artifactDir）。 */
export function discussionPathOf(main: string): string {
  return joinRel(dirName(main), `${stripExt(baseName(main))}${DISCUSSION_SUFFIX}`)
}

/** 标题：md 取第一个一级标题（`# `），html 取 `<title>`；都没有时用 fallback（文件名去扩展名 / 文件夹名）。 */
export function extractTitle(kind: ArtifactKind, content: string, fallback: string): string {
  if (kind === 'md') {
    let fenced = false
    for (const line of content.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
      if (fenced) continue
      const m = /^#\s+(.+?)\s*#*\s*$/.exec(line)
      if (m) return m[1].trim()
    }
  } else {
    const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(content)
    const t = m?.[1].replace(/\s+/g, ' ').trim()
    if (t) return decodeEntities(t)
  }
  return fallback
}

function decodeEntities(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

/** 搜索用的纯文本：html 去掉 script / style 与标签。 */
export function searchableText(kind: ArtifactKind, content: string): string {
  if (kind === 'md') return content
  return decodeEntities(
    content
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
  )
}

/** 设置页保存 Artifact 目录前的检查结果（TK-351）：exists = 目录已存在，否则保存时自动创建。 */
export type ArtifactDirCheck = { ok: true; exists: boolean; path: string } | { ok: false; error: string }

/** 标准化 artifactDir：仓库内相对路径，去掉首尾 `/` 与 `./`；绝对路径、`..`、空串返回错误。 */
export function normalizeArtifactDir(raw: string): { dir: string } | { error: string } {
  const t = raw.trim().replace(/\\/g, '/')
  if (t === '') return { error: 'Artifact 目录不能为空' }
  if (t.startsWith('/') || /^[a-zA-Z]:/.test(t)) return { error: 'Artifact 目录必须是仓库内的相对路径（如 docs/artifacts）' }
  const parts = t.split('/').filter((p) => p !== '' && p !== '.')
  if (parts.length === 0) return { error: 'Artifact 目录不能是仓库根目录' }
  if (parts.some((p) => p === '..')) return { error: 'Artifact 目录不能包含 ..' }
  if (parts[0] === '.git') return { error: 'Artifact 目录不能在 .git 里' }
  return { dir: parts.join('/') }
}

/**
 * 规范化 artifactDir 内的相对路径（文档 id / 写入路径）：统一 `/`，去掉 `.` 段；
 * 绝对路径、`..`、空路径、`.git` 段一律拒绝（防路径穿越），返回 undefined。
 */
export function safeRelPath(raw: string): string | undefined {
  const t = raw.trim().replace(/\\/g, '/')
  if (t === '' || t.startsWith('/') || /^[a-zA-Z]:/.test(t) || t.includes('\0')) return undefined
  const parts = t.split('/').filter((p) => p !== '' && p !== '.')
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.git')) return undefined
  return parts.join('/')
}

/** 按时间合并两段讨论（去重：同一时间、同一发言人、同一内容只留一条）。 */
export function mergeMessages(a: readonly ArtifactMessage[], b: readonly ArtifactMessage[]): ArtifactMessage[] {
  const seen = new Set<string>()
  const out: ArtifactMessage[] = []
  for (const m of [...a, ...b].map((m, i) => ({ m, i })).sort((x, y) => (x.m.at === y.m.at ? x.i - y.i : x.m.at < y.m.at ? -1 : 1))) {
    const key = `${m.m.at}\n${m.m.actor}\n${m.m.body}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(m.m)
  }
  return out
}
