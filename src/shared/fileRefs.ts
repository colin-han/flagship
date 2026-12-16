/**
 * 文件引用（TK-488）：讨论 / 任务 / 主入口时间线的 Markdown 里指向「项目集成目录中的真实文件」的写法，
 * 点击后在详情面板预览（detailRef = `file:<相对路径>[:行号]`）。
 * 这里只做纯文本层面的识别与规范化；文件是否真实存在由主进程校验（只读、限定在集成目录内，防 `..` 与符号链接逃逸）。
 */

export const FILE_REF_PREFIX = 'file:'

export interface FileRef {
  /** 相对集成目录的路径（`/` 分隔，无前导 `./`） */
  path: string
  /** 行号（1 起）；没写 = undefined */
  line?: number
}

export const fileRefOf = (path: string, line?: number): string => `${FILE_REF_PREFIX}${path}${line !== undefined ? `:${line}` : ''}`

/** `file:<路径>[:行号]` → 文件引用；不是文件引用返回 null。 */
export function parseFileRef(ref: string): FileRef | null {
  if (!ref.startsWith(FILE_REF_PREFIX)) return null
  const rest = ref.slice(FILE_REF_PREFIX.length)
  const m = /^(.+?)(?::(\d+))?$/.exec(rest)
  if (!m?.[1]) return null
  return m[2] === undefined ? { path: m[1] } : { path: m[1], line: Number(m[2]) }
}

export const isFileRef = (ref: string | null | undefined): boolean => ref != null && parseFileRef(ref) !== null

/** 没有扩展名但常见的文件名（仍要经主进程校验存在）。 */
const BARE_NAMES = new Set(['Makefile', 'Dockerfile', 'LICENSE', 'README', 'CHANGELOG', 'CODEOWNERS', 'Procfile', 'Gemfile', 'Rakefile', 'Jenkinsfile'])
const PATH_CHARS = /^[\p{L}\p{N}_@+.\-/]+$/u
const NON_FILE_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|data:|javascript:|tel:|#)/i

/** 每次校验最多带多少个路径（主进程同样限制）。 */
export const MAX_FILE_CHECK = 200

/**
 * 把一段文字（行内代码内容 / markdown 链接地址 / 正文里的绝对路径）规范化成文件引用；不像文件路径返回 null。
 * 接受：相对路径（可带 `./`）、以 repoRoot 开头的绝对路径；可带 `:行号`（`:12` / `:12:3`）或 `#L12`。
 * 拒绝：含空白、`..` 段、其他绝对路径、URL、`~`、特殊字符、没有扩展名的非常见文件名。
 */
export function normalizeFileRef(raw: string, repoRoot?: string): FileRef | null {
  let s = raw.trim()
  if (s === '' || s.length > 500) return null
  if (NON_FILE_SCHEME.test(s)) return null
  try {
    s = decodeURI(s)
  } catch {
    return null
  }
  let line: number | undefined
  const hash = /#L(\d+)(?:-L?\d+)?$/.exec(s)
  if (hash) {
    line = Number(hash[1])
    s = s.slice(0, hash.index)
  } else {
    const colon = /:(\d+)(?::\d+)?$/.exec(s)
    if (colon) {
      line = Number(colon[1])
      s = s.slice(0, colon.index)
    }
  }
  if (line !== undefined && line < 1) return null
  if (s.startsWith('/')) {
    const root = repoRoot?.replace(/\/+$/, '')
    if (!root || !s.startsWith(`${root}/`)) return null
    s = s.slice(root.length + 1)
  }
  while (s.startsWith('./')) s = s.slice(2)
  if (s === '' || s.endsWith('/') || !PATH_CHARS.test(s)) return null
  const segments = s.split('/')
  if (segments.some((p) => p === '' || p === '.' || p === '..')) return null
  const last = segments[segments.length - 1] as string
  const dot = last.lastIndexOf('.')
  const hasExt = dot > 0 && dot < last.length - 1 && last.length - dot - 1 <= 12
  if (!hasExt && !BARE_NAMES.has(last)) return null
  return line === undefined ? { path: s } : { path: s, line }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 正文里以集成目录绝对路径开头的路径（含可选 :行号），用于文本节点识别。 */
export function absPathRegex(repoRoot: string): RegExp {
  return new RegExp(`${escapeRe(repoRoot.replace(/\/+$/, ''))}/[\\p{L}\\p{N}_@+.\\-/]+(?::\\d+(?::\\d+)?)?`, 'gu')
}

/**
 * 从一段 Markdown 源码里找出所有「可能是文件引用」的候选路径（去重、保持出现顺序，最多 MAX_FILE_CHECK 个）：
 * 行内代码、markdown 链接地址、正文里的集成目录绝对路径。宽松过度识别没关系——真实存在与否由主进程校验，渲染层只把校验通过的变成链接。
 */
export function extractFileCandidates(markdown: string, repoRoot?: string): string[] {
  const out = new Set<string>()
  const add = (raw: string): void => {
    const r = normalizeFileRef(raw, repoRoot)
    if (r) out.add(r.path)
  }
  for (const m of markdown.matchAll(/`([^`\n]+)`/g)) add(m[1] as string)
  for (const m of markdown.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) add(m[1] as string)
  if (repoRoot) for (const m of markdown.matchAll(absPathRegex(repoRoot))) add(m[0])
  return [...out].slice(0, MAX_FILE_CHECK)
}

/** 预览详情的标题：路径（带行号）。 */
export const fileRefTitle = (r: FileRef): string => (r.line === undefined ? r.path : `${r.path}:${r.line}`)

/** 交给 architect 的「用户在预览文件下发起讨论」消息首行（文件不是 md / html，没有绑定）。 */
export const fileMessagePrefix = (id: string, ref: string): string => `[关于文件 ${ref}，讨论 ${id}]`

/** 预览按内容分类：md / html 渲染，其他文本代码块，图片内联，二进制与超大文件只显示信息。 */
export type FilePreviewKind = 'md' | 'html' | 'text' | 'image' | 'binary' | 'toolarge'

/** 超过它的文件（含图片）只显示信息（1MB）。 */
export const FILE_PREVIEW_MAX_BYTES = 1024 * 1024

export interface FilePreview {
  path: string
  size: number
  kind: FilePreviewKind
  /** md / text 的全文（text 类型限 1MB） */
  text?: string
  /** image：data URL */
  imageUrl?: string
  /** html：预览协议地址（沙箱 iframe 加载）与主文件名 */
  htmlUrl?: string
  /** 该文件最后一次提交（没有 git 记录 / 未提交为 undefined） */
  lastCommit?: { hash: string; subject: string; date: string }
  /** 绑定了该文件的讨论（D-74）；未绑定为 undefined */
  discussion?: { id: string; title: string; status: string }
}

const EXT_KIND: Record<string, FilePreviewKind> = { md: 'md', markdown: 'md', html: 'html', htm: 'html', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', ico: 'image' }

/** 按扩展名预判类型（真正的二进制 / 过大判定在主进程读内容时做）。 */
export function previewKindByExt(path: string): FilePreviewKind {
  const dot = path.lastIndexOf('.')
  return dot < 0 ? 'text' : (EXT_KIND[path.slice(dot + 1).toLowerCase()] ?? 'text')
}

/** 能绑定讨论的文件（D-74）：md / html。 */
export const isBindableFile = (path: string): boolean => {
  const k = previewKindByExt(path)
  return k === 'md' || k === 'html'
}

/** 右栏「文件」页的集成目录文件树（TK-32）：`git ls-files` 的结果。 */
export interface RepoTreeResult {
  /** 相对集成目录的路径（`/` 分隔，无前导 `./`） */
  files: string[]
  /** 超过条目上限被截断 */
  truncated: boolean
}

/**
 * 文件引用指向的文件若已绑定讨论（讨论的 repoPath），返回该讨论的 id（TK-489：点击文件时直接打开讨论详情）；否则 undefined。
 * 路径两边都按 normalizeFileRef 归一化后比较（`./docs/x.md` 与 `docs/x.md` 视为同一文件），行号不参与匹配。
 */
export function boundDiscussionOf(ref: string, discussions: readonly { id: string; repoPath?: string }[]): string | undefined {
  const parsed = parseFileRef(ref)
  if (!parsed) return undefined
  const path = normalizeFileRef(parsed.path)?.path ?? parsed.path
  return discussions.find((d) => d.repoPath !== undefined && d.repoPath !== '' && (normalizeFileRef(d.repoPath)?.path ?? d.repoPath) === path)?.id
}
