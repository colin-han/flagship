// 讨论主题（html 主题）的纯规则（D-108 M0，自 Flagship 的 discussionTopic 抽出）：主文件与布局、路径校验、大小上限、摘要。
// 读写目录由宿主负责。

/**
 * html 主题的主文件与布局（D-73，TK-382 / TK-384）：topic/ 顶层有且只有一个主文件，扩展名决定布局。
 * - `index.slide.html`：固定 16:9（钉在详情面板顶部，宽度撑满、高度 = 宽 × 9/16）；
 * - `index.html`：流式（高度自动等于内容高度，由 app 在提供时注入上报高度的脚本）。
 * md 主题一律是流式，没有主文件。
 */
export const TOPIC_MAIN_FLOW = 'index.html'
export const TOPIC_MAIN_SLIDE = 'index.slide.html'
export const TOPIC_MAIN_FILES: readonly string[] = [TOPIC_MAIN_FLOW, TOPIC_MAIN_SLIDE]

/**
 * text 主题（本机看板 D-7，本机看板 TK-36）：主题是一份文本文件的原文（代码、配置……），像 html 一样按目录存放——topic/ 里只有一个 `index.txt`。
 * 内容一字不改（不 trim、不转换换行、保留文件末尾有没有换行），md 主题的存放方式放不下一份源代码。
 */
export const TOPIC_MAIN_TEXT = 'index.txt'
/** text 主题的上限 1 MB（与文件预览的文本上限相同：更大的文件不预览、也不能绑定讨论）。 */
export const TOPIC_TEXT_MAX_BYTES = 1024 * 1024

export type TopicLayout = 'fixed-16:9' | 'flow'

/** 主文件名对应的布局：`*.slide.html` 固定 16:9，其余流式。 */
export const topicLayoutOf = (main: string): TopicLayout => (main.toLowerCase().endsWith('.slide.html') ? 'fixed-16:9' : 'flow')

/** 单个文件上限 10 MB。 */
export const TOPIC_FILE_MAX_BYTES = 10 * 1024 * 1024
/** 整个 topic 目录上限 30 MB。 */
export const TOPIC_TOTAL_MAX_BYTES = 30 * 1024 * 1024
/** 文件数量上限。 */
export const TOPIC_MAX_FILES = 200
/** `fromPath` 复制的二进制资源只接受图片类型。 */
export const TOPIC_IMAGE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.avif', '.bmp'])
/** 摘要里保留的正文字数。 */
export const TOPIC_SUMMARY_CHARS = 500

/**
 * 校验并规范化 topic 内的相对路径；不合法抛出带原因的错误。
 * 拒绝：空路径、绝对路径（含 Windows 盘符）、反斜杠、`..` / `.` 片段、空片段、任何以 `.` 开头的片段（隐藏文件）、NUL。
 */
export function normalizeTopicPath(raw: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('文件路径不能为空')
  const p = raw.trim()
  if (p.includes('\0')) throw new Error(`文件路径不合法：${raw}`)
  if (p.includes('\\')) throw new Error(`文件路径不能含反斜杠：${raw}`)
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new Error(`文件路径必须是相对 topic 目录的路径，不能是绝对路径：${raw}`)
  const parts = p.split('/')
  for (const part of parts) {
    if (part === '' || part === '.') throw new Error(`文件路径不合法（空片段或 .）：${raw}`)
    if (part === '..') throw new Error(`文件路径不能包含 ..：${raw}`)
    if (part.startsWith('.')) throw new Error(`不允许隐藏文件：${raw}`)
  }
  return parts.join('/')
}

/**
 * 主文件：topic/ 顶层的 `index.html`（流式）或 `index.slide.html`（固定 16:9），有且只有一个；
 * 都没有 / 两个都有抛错。
 */
export function topicMainOf(files: readonly { path: string }[]): string {
  const mains = TOPIC_MAIN_FILES.filter((m) => files.some((f) => f.path === m))
  if (mains.length === 0) throw new Error(`files 必须在顶层包含主文件 ${TOPIC_MAIN_FLOW}（流式布局）或 ${TOPIC_MAIN_SLIDE}（固定 16:9），二选一`)
  if (mains.length > 1) throw new Error(`topic 顶层只能有一个主文件，${TOPIC_MAIN_FLOW} 与 ${TOPIC_MAIN_SLIDE} 不能同时存在`)
  return mains[0] as string
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decodeEntities = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith('#x') || e.startsWith('#X')) return String.fromCodePoint(Number.parseInt(e.slice(2), 16) || 0x20)
    if (e.startsWith('#')) return String.fromCodePoint(Number.parseInt(e.slice(1), 10) || 0x20)
    return ENTITIES[e.toLowerCase()] ?? m
  })
const oneLine = (s: string): string => decodeEntities(s).replace(/\s+/g, ' ').trim()

/**
 * html 主题在讨论正文主题位置的自动摘要：`<title>` 加去掉标签后的前 500 字（纯文本，单行）。
 * 以「【html 主题】」开头，保证任何情况下都不会在行首出现 markdown 标题而干扰 `## 讨论记录` 的切分。
 */
export function topicSummary(html: string): string {
  const title = oneLine(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
  const text = oneLine(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|title)[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  )
  const chars = Array.from(text)
  const body = chars.length > TOPIC_SUMMARY_CHARS ? `${chars.slice(0, TOPIC_SUMMARY_CHARS).join('')}…` : text
  return `【html 主题】${title}${body ? `\n\n${body}` : ''}`.trim()
}

/** 文本文件的行数：以换行分隔；末尾的换行不另算一行，空文件为 0 行。 */
export function textLineCount(content: string): number {
  if (content === '') return 0
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0)
}

/**
 * text 主题在讨论正文主题位置的自动摘要：`【文本主题】文本文件主题 · N 行`。
 * 以「【文本主题】」开头：任何情况下都不会在行首出现 markdown 标题而干扰 `## 讨论记录` 的切分（原文里可能有）。
 */
export function textTopicSummary(content: string): string {
  const lines = textLineCount(content)
  return `【文本主题】文本文件主题 · ${lines} 行${lines === 0 ? '（空文件）' : ''}`
}
