import { DISCUSSION_SUFFIX, extractTitle, kindOfFile, type ArtifactKind } from './artifacts'
import { TOPIC_MAIN_FLOW, TOPIC_MAIN_SLIDE } from './discussionTopic'
import type { Discussion } from './types'

/**
 * 话题入库（D-74，docs/requirements/discussion-repo.md）：话题可以绑定仓库里的一个文件。
 * 绑定关系存在话题文件的 frontmatter（`repoPath` / `repoDraft` / `repoBase` / `repoSeen`），仓库里的文件不带任何 Flagship 头信息。
 * 只能绑定 md / html 文档（D-151）；其他文件的改动走直改或任务。
 */

/** 正文一个版本的来源（界面版本列表用）：定义在看板核心包。 */
export type { TopicSource } from '@flagship/board-core'

/** 绑定路径的文件类型：不是 md / html 文档返回 undefined（不能绑定；旧的话题里可能存着这样的路径，只能查看）。 */
export const repoDocKind = (path: string): ArtifactKind | undefined => kindOfFile(path)

const IGNORED_SEGMENTS: ReadonlySet<string> = new Set(['node_modules'])

/**
 * 校验并规范化绑定路径（§2.2，纯字符串规则；符号链接、内容由 main 另行检查）：
 * 相对仓库根目录；拒绝绝对路径、`..`、以 `.` 开头的路径段（含 `.git`）、`node_modules` 之内的路径；
 * 只接受 md / html 文档。
 */
export function normalizeRepoPath(raw: string): { path: string; kind: ArtifactKind } | { error: string } {
  if (typeof raw !== 'string') return { error: '绑定路径必须是字符串' }
  const t = raw.trim().replace(/\\/g, '/')
  if (t === '') return { error: '绑定路径不能为空' }
  if (t.includes('\0')) return { error: `绑定路径不合法：${raw}` }
  if (t.startsWith('/') || /^[a-zA-Z]:/.test(t)) return { error: `绑定路径必须是相对仓库根目录的路径，不能是绝对路径：${raw}` }
  const parts = t.split('/').filter((p) => p !== '' && p !== '.')
  if (parts.length === 0) return { error: '绑定路径不能为空' }
  for (const p of parts) {
    if (p === '..') return { error: `绑定路径不能包含 ..：${raw}` }
    if (p.startsWith('.')) return { error: `绑定路径不能包含以 . 开头的路径段（${p}）：${raw}` }
    if (IGNORED_SEGMENTS.has(p)) return { error: `绑定路径不能在 ${p} 之内：${raw}` }
  }
  const path = parts.join('/')
  if (path.toLowerCase().endsWith(DISCUSSION_SUFFIX)) return { error: `${DISCUSSION_SUFFIX} 是旧的 Artifact 讨论记录文件，不能绑定：${raw}` }
  const kind = repoDocKind(path)
  if (!kind) return { error: `只能绑定 md / html 文档：${raw}。代码、配置等其他文件请直接改（直改或任务），要讨论就建普通话题并在正文里写上文件路径` }
  return { path, kind }
}

/** 主入口 @ 补全里的「新建文档」项只对可以绑定的路径给出（主工作分支上还没有这个文件时）。 */
export const looksLikeNewFilePath = (text: string): boolean => !('error' in normalizeRepoPath(text))

export const repoDirOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
export const repoBaseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** 仓库主文件在话题 topic 目录里对应的主文件名：`*.slide.html` → index.slide.html（固定 16:9），其余 → index.html（流式）。 */
export const topicMainForRepoPath = (path: string): string => (path.toLowerCase().endsWith('.slide.html') ? TOPIC_MAIN_SLIDE : TOPIC_MAIN_FLOW)

/** 文档标题：md 第一个一级标题 / html `<title>` / 文件名（去扩展名）。 */
export function repoDocTitle(path: string, content: string): string {
  const kind = repoDocKind(path) ?? 'md'
  const fallback = repoBaseName(path).replace(/\.[^.]+$/, '')
  return extractTitle(kind, content, fallback)
}

export interface RepoBindingState {
  /** 绑定的文件（相对仓库根目录） */
  path: string
  /** 当前正文是未入库的草稿 */
  draft: boolean
  /** 草稿期间仓库里的文件已有更新（定论前要把两边合到一起） */
  fileChanged: boolean
  /** 文件已不在（被删除或移走）：正文显示 app 留存的最后一版 */
  missing: boolean
}

type RepoFields = Pick<Discussion, 'repoPath' | 'repoDraft' | 'repoBase' | 'repoSeen'>

/** 由话题的绑定字段算出界面 / 工具要显示的状态；没有绑定返回 undefined。 */
export function repoBindingState(d: RepoFields): RepoBindingState | undefined {
  if (!d.repoPath) return undefined
  const draft = d.repoDraft === true
  const seen = d.repoSeen ?? ''
  const base = d.repoBase ?? ''
  return {
    path: d.repoPath,
    draft,
    fileChanged: draft && seen !== base && seen !== '',
    // 没有草稿：绑定的文件一定存在过；草稿：只有草稿开始时文件存在（base 非空）才算「已不在」，新建文档的草稿不算
    missing: seen === '' && (!draft || base !== '')
  }
}

/** 绑定状态的一句话（工具输出 / 列表用）；没有特别状态返回空串。 */
export function repoStateText(s: RepoBindingState): string {
  return [s.draft ? '草稿，未入库' : '', s.fileChanged ? '仓库里的文件已有更新' : '', s.missing ? '文件已不在' : ''].filter(Boolean).join('；')
}

/** 主入口 @ 补全里的一个文件（§4）。 */
export interface RepoFileItem {
  /** 相对仓库根目录 */
  path: string
  kind: ArtifactKind
  /** 已绑定的话题 */
  discussion?: { id: string; status: Discussion['status']; title: string }
}

/** @ 文件补全的结果：命中的文件 + 「新建文档」项（输入像合法路径、但文件不存在时给出）。 */
export interface RepoFileSearch {
  files: RepoFileItem[]
  create?: string
}

/** 路径模糊匹配：query 的字符按顺序出现在路径里（不区分大小写）；返回分值（越小越靠前），不匹配返回 undefined。 */
export function fuzzyPathScore(path: string, query: string): number | undefined {
  const q = query.trim().toLowerCase()
  if (q === '') return path.length
  const p = path.toLowerCase()
  const at = p.indexOf(q)
  if (at >= 0) {
    // 连续命中：文件名里的命中优先于目录里的
    const inName = at >= p.lastIndexOf('/') + 1
    return (inName ? 0 : 1000) + at + p.length / 1000
  }
  let i = 0
  let gaps = 0
  let last = -1
  for (const ch of q) {
    const found = p.indexOf(ch, i)
    if (found < 0) return undefined
    if (last >= 0) gaps += found - last - 1
    last = found
    i = found + 1
  }
  return 2000 + gaps + p.length / 1000
}

/** 交给 Architect 的「用户 @ 了文件」消息首行。 */
export const repoFileMessagePrefix = (id: string, path: string): string => `[关于文档 ${path}，话题 ${id}]`

/** 仓库版本的预览文档 id（预览协议用）：`discussion:D-n@repo`。 */
export const repoPreviewDocId = (id: string): string => `discussion:${id}@repo`
