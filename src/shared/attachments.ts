import type { Attachment } from './types'

/** 允许作为附件的图片类型与单张大小上限。 */
export const ALLOWED_IMAGE_MIME: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 20

const EXT_OF_MIME: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const MIME_OF_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }

/** agent 经 MCP `images` 附图允许的类型（比用户粘贴多 svg；svg 只以 <img> 显示，脚本不会执行）。 */
export const AGENT_IMAGE_EXTS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']

export const extOfMime = (mime: string): string | undefined => EXT_OF_MIME[mime]

/** 由文件名推断图片 MIME；不是允许的图片扩展名返回 undefined。 */
export function mimeOfPath(path: string): string | undefined {
  const m = /\.([A-Za-z0-9]+)$/.exec(path)
  return m ? MIME_OF_EXT[m[1].toLowerCase()] : undefined
}

/** 校验图片类型与大小；合法返回 null，否则返回原因。 */
export function validateAttachment(mime: string, size: number): string | null {
  if (!ALLOWED_IMAGE_MIME.includes(mime)) return `不支持的图片类型 ${mime || '（未知）'}，只支持 png / jpeg / gif / webp`
  if (!Number.isFinite(size) || size <= 0) return '图片内容为空'
  if (size > MAX_ATTACHMENT_BYTES) return `图片超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB（当前 ${(size / 1024 / 1024).toFixed(1)}MB）`
  return null
}

export const imagePlaceholder = (n: number): string => `[Image #${n}]`

/**
 * 注入 triage 的附件小节：正文之后追加
 * ```
 * 附件：
 * [Image #1] /abs/path.png
 * ```
 * triage 原样转发，收件 agent 用 Read 工具即可查看图片。没有附件返回空串。
 */
export function attachmentSection(attachments: readonly Attachment[] | undefined): string {
  if (!attachments || attachments.length === 0) return ''
  return `\n\n附件：\n${attachments.map((a) => `${imagePlaceholder(a.n)} ${a.path}`).join('\n')}`
}

/** Markdown 里本地图片的链接前缀：`![Image #1](file:///abs/path.png)`。 */
const FILE_SCHEME = 'file://'

/**
 * 讨论回复 / 任务留言的附件小节（TK-168）：正文之后追加
 * ```
 * 附件：
 * ![Image #1](file:///abs/path.png)
 * ```
 * 界面按 Markdown 渲染成缩略图，收件 agent 看到的文本里带着绝对路径，可以用 Read 查看。路径含空格 / 括号时用 `<…>` 包起来。
 */
export function attachmentMarkdown(attachments: readonly Attachment[]): string {
  if (attachments.length === 0) return ''
  const lines = attachments.map((a) => {
    const url = `${FILE_SCHEME}${a.path}`
    return `![${imagePlaceholder(a.n).slice(1, -1)}](${/[\s()<>]/.test(url) ? `<${url}>` : url})`
  })
  return `\n\n附件：\n${lines.join('\n')}`
}

/** 从 Markdown 图片的 src 取出本地路径；不是 `file://` 链接返回 undefined。 */
export function fileImagePath(src: string | undefined): string | undefined {
  if (!src?.startsWith(FILE_SCHEME)) return undefined
  const raw = src.slice(FILE_SCHEME.length)
  try {
    return decodeURI(raw)
  } catch {
    return raw
  }
}

/** 校验 agent 要附的本机图片：绝对路径、允许的扩展名、大小 1 字节 ~ 10MB；合法返回 null，否则返回原因。 */
export function validateAgentImage(path: string, size: number): string | null {
  if (!path.startsWith('/')) return `图片路径必须是绝对路径：${path}`
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase()
  if (!ext || !AGENT_IMAGE_EXTS.includes(ext)) return `不支持的图片类型：${path}（只支持 png / jpg / gif / webp / svg）`
  if (!Number.isFinite(size) || size <= 0) return `图片内容为空：${path}`
  if (size > MAX_ATTACHMENT_BYTES) return `图片超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB：${path}（当前 ${(size / 1024 / 1024).toFixed(1)}MB）`
  return null
}

/** 正文里引用项目附件的相对路径：`attachments/<文件名>`（文件名不含目录分隔符 / `..`，扩展名是允许的图片类型）。 */
const ATTACHMENT_REF = /^attachments\/([^/\\]+)$/

/**
 * Markdown 图片 src 的归类（TK-225 白名单）：
 * - attachment：`attachments/<文件名>`，由 main 读项目附件目录；
 * - file：旧的 `file://<绝对路径>`（用户粘贴的附件，TK-168），由 main 校验必须在附件目录内；
 * - blocked：其他（外链、其他路径、`..`、不支持的扩展名），不加载，界面显示“图片不可用：<src>”。
 */
export type ImageRef = { kind: 'attachment'; path: string } | { kind: 'file'; path: string } | { kind: 'blocked'; src: string }
export function classifyImageSrc(src: string | undefined): ImageRef {
  const raw = src ?? ''
  const file = fileImagePath(raw)
  if (file !== undefined) return { kind: 'file', path: file }
  const m = ATTACHMENT_REF.exec(raw)
  const name = m?.[1]
  if (name && name !== '..' && name !== '.' && mimeOfPath(name) !== undefined) return { kind: 'attachment', path: raw }
  return { kind: 'blocked', src: raw }
}

/** 附图在正文里的 markdown：`![图 n](attachments/<文件名>)`，每张一行。 */
export const imageMarkdown = (names: readonly string[]): string => names.map((n, i) => `![图 ${i + 1}](attachments/${n})`).join('\n')
