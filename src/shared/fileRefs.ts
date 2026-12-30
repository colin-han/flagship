/**
 * 文件引用（TK-488）：讨论 / 任务 / 主入口时间线的 Markdown 里指向「项目主工作目录中的真实文件」的写法，
 * 点击后在详情面板预览（detailRef = `file:<相对路径>[:行号]`）。
 * 这里只做纯文本层面的识别与规范化；文件是否真实存在由主进程校验（只读、限定在主工作目录内，防 `..` 与符号链接逃逸）。
 */
import { kindOfFile } from './artifacts'

export const FILE_REF_PREFIX = 'file:'

export interface FileRef {
  /** 相对主工作目录的路径（`/` 分隔，无前导 `./`） */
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
export function normalizeFileRef(raw: string, repoRoot?: string, opts: { anyName?: boolean } = {}): FileRef | null {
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
  // anyName（D-7：文件树 / 预览这类「调用方明确给了一个路径」的场合）：没有扩展名的文件也算，不限于 BARE_NAMES
  const dot = last.lastIndexOf('.')
  const hasExt = dot > 0 && dot < last.length - 1 && last.length - dot - 1 <= 12
  if (!opts.anyName && !hasExt && !BARE_NAMES.has(last)) return null
  return line === undefined ? { path: s } : { path: s, line }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 正文里以主工作目录绝对路径开头的路径（含可选 :行号），用于文本节点识别。 */
export function absPathRegex(repoRoot: string): RegExp {
  return new RegExp(`${escapeRe(repoRoot.replace(/\/+$/, ''))}/[\\p{L}\\p{N}_@+.\\-/]+(?::\\d+(?::\\d+)?)?`, 'gu')
}

/**
 * 从一段 Markdown 源码里找出所有「可能是文件引用」的候选路径（去重、保持出现顺序，最多 MAX_FILE_CHECK 个）：
 * 行内代码、markdown 链接地址、正文里的主工作目录绝对路径。宽松过度识别没关系——真实存在与否由主进程校验，渲染层只把校验通过的变成链接。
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

/** 交给 architect 的「用户在预览文件下发起讨论」消息首行（文件不能绑定：代码、图片等）。 */
export const fileMessagePrefix = (id: string, ref: string): string => `[关于文件 ${ref}，讨论 ${id}]`

/** 预览按内容分类：md / html 渲染，其他文本代码块，图片内联，含不可见字符与超大文件只显示信息。 */
export type FilePreviewKind = 'md' | 'html' | 'text' | 'image' | 'binary' | 'toolarge'

/** 文本类文件（md / html / text）的预览上限（1MB）：超过的只显示信息；超过它的文件不能转为讨论（本机看板 D-7）。 */
export const FILE_PREVIEW_MAX_BYTES = 1024 * 1024
/** 图片的预览上限（10MB，本机看板 D-7）：超过的只显示信息。 */
export const FILE_PREVIEW_IMAGE_MAX_BYTES = 10 * 1024 * 1024

export interface FilePreview {
  path: string
  /** 文件在子仓库里时是子仓库路径（TK-610） */
  subRepo?: string
  /** 文件被主仓库忽略（TK-610） */
  ignored?: boolean
  size: number
  kind: FilePreviewKind
  /** binary / toolarge：不能预览的原因（含哪一种不可见字符 / 超过了哪个上限），界面直接显示 */
  reason?: string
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

const EXT_KIND: Record<string, FilePreviewKind> = { md: 'md', markdown: 'md', html: 'html', htm: 'html', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', ico: 'image', bmp: 'image', avif: 'image' }
/** 图片扩展名（不含点，小写；本机看板 D-7）：按扩展名内联预览。 */
export const IMAGE_EXTS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif'])

/** 路径最后一段的扩展名（小写，不含点）；没有扩展名返回 undefined。 */
export const extOf = (path: string): string | undefined => {
  const dot = path.lastIndexOf('.')
  // 点在最后一段的开头（`.gitignore`）或路径末尾（`dir.`）不算扩展名
  const slash = path.lastIndexOf('/')
  return dot <= slash + 1 || dot === path.length - 1 ? undefined : path.slice(dot + 1).toLowerCase()
}

/** 按扩展名预判类型（真正的二进制 / 过大判定在主进程读内容时做）。 */
export function previewKindByExt(path: string): FilePreviewKind {
  const ext = extOf(path)
  return ext === undefined ? 'text' : (EXT_KIND[ext] ?? 'text')
}

/** 是不是图片文件（按扩展名，不区分大小写）。 */
export const isImageFile = (path: string): boolean => {
  const ext = extOf(path)
  return ext !== undefined && IMAGE_EXTS.has(ext)
}

/** 能绑定讨论的文件（D-74 / D-151）：只有 md / html 文档。 */
export const isBindableFile = (path: string): boolean => kindOfFile(path) !== undefined

// ---------- 不可见字符检查（本机看板 D-7）：预览与「能不能绑定讨论」共用 ----------

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
/** 除制表 \t、换行 \n、回车 \r、换页 \f 以外的 C0 控制字符（含 NUL）、DEL 与 C1 控制字符。 */
// eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000E-\u001F\u007F-\u009F]/

/**
 * 文件内容里有没有「不可见字符」（本机看板 D-7）：有则返回原因（给用户看的中文短语），没有返回 undefined。
 * - NUL；
 * - 除 `\t` `\n` `\r` `\f` 外的 C0 控制字符，DEL 与 C1 控制字符；
 * - 非法的 UTF-8 序列（严格解码判断；UTF-16 等编码的文本也算）。
 * 文件开头的 BOM 不算。data 是文件的原始字节，整个文件都检查（不只看开头）。
 */
export function invisibleCharsReason(data: Uint8Array): string | undefined {
  if (data.includes(0)) return '含 NUL 字符（二进制文件）'
  let text: string
  try {
    text = strictUtf8.decode(data)
  } catch {
    return '不是合法的 UTF-8 文本'
  }
  const m = CONTROL_CHARS.exec(text)
  if (!m) return undefined
  const code = m[0].charCodeAt(0)
  return `含控制字符（U+${code.toString(16).toUpperCase().padStart(4, '0')}）`
}

/** 去掉开头的 BOM（文件开头的 BOM 不算不可见字符，显示时去掉）。 */
export const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)

/** 右栏「文件」页的主工作目录文件树（TK-32）：`git ls-files` 的结果。 */
export interface RepoTreeResult {
  /** 相对主工作目录的路径（`/` 分隔，无前导 `./`） */
  files: string[]
  /** 超过条目上限被截断 */
  truncated: boolean
  /** 主工作目录里的子仓库（TK-610，只在主仓库的结果里给出）；它们的文件展开时另取 */
  repos?: SubRepoInfo[]
}

export interface SubRepoInfo {
  /** 相对主工作目录的路径 */
  path: string
  /** 当前分支；未检出分支时不给 */
  branch?: string
  /** 未检出分支时的提交号 */
  commit?: string
}

/** 被忽略的文件不能发起讨论 / 绑定的原因。 */
export const IGNORED_NO_DISCUSSION = '被 git 忽略的文件不能发起讨论或绑定讨论（它不会入库）'

/** 目录里的一项（TK-610）。 */
export interface DirEntry {
  name: string
  /** 可展开的目录（指向项目内目录的符号链接也是） */
  dir: boolean
  /** 符号链接：指向文件 / 目录 / 项目目录之外 / 不存在的目标 */
  link?: 'file' | 'dir' | 'outside' | 'broken'
  /** 子仓库 */
  repo?: boolean
  /** 被所在仓库忽略 */
  ignored?: boolean
}

export interface DirListing {
  /** 相对主工作目录，根目录为空串 */
  dir: string
  entries?: DirEntry[]
  error?: string
}

/** M 修改 / A 新增（已暂存）/ U 未跟踪 / R 重命名 / C 冲突 / D 删除 */
export type GitChangeKind = 'M' | 'A' | 'U' | 'R' | 'C' | 'D'

export interface GitChange {
  /** 相对主工作目录 */
  path: string
  kind: GitChangeKind
}

export interface FileTreeStatus {
  repos: SubRepoInfo[]
  changes: GitChange[]
  /** 读取状态失败的仓库（空串 = 主仓库） */
  errors: { repo: string; error: string }[]
}

/** 子仓库文件不能发起讨论 / 绑定的原因（界面与主进程同一句话）。 */
export const SUB_REPO_NO_DISCUSSION = '子仓库里的文件不能发起讨论或绑定讨论（讨论定论会提交到主仓库）'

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
