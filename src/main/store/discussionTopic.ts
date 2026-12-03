import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { TOPIC_MAIN_FILES, TOPIC_MAIN_FLOW, TOPIC_MAIN_SLIDE, topicLayoutOf, type TopicLayout } from '../../shared/discussionTopic'

/**
 * 讨论的 html 主题存储（D-73，TK-382）：`<项目数据目录>/discussions/D-n/topic/` 下放 `index.html` 与资源文件。
 * 所有路径都视为不可信输入：只接受相对 topic 目录的普通路径（不含绝对路径、`..`、隐藏文件），并限制大小与数量。
 */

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

/** 工具入参里的一个文件：文本用 `content`，图片等二进制用 `fromPath`（本机绝对路径）。二选一。 */
export interface TopicFileInput {
  path: string
  content?: string
  fromPath?: string
}

export interface TopicFile {
  path: string
  data: Buffer
}

/**
 * 校验并规范化 topic 内的相对路径；不合法抛出带原因的错误。
 * 拒绝：空路径、绝对路径（含 Windows 盘符）、反斜杠、`..` / `.` 片段、空片段、任何以 `.` 开头的片段（隐藏文件）、NUL。
 */
export function normalizeTopicPath(raw: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('文件路径不能为空')
  const p = raw.trim()
  if (p.includes('\0')) throw new Error(`文件路径不合法：${raw}`)
  if (p.includes('\\')) throw new Error(`文件路径不能含反斜杠：${raw}`)
  if (p.startsWith('/') || isAbsolute(p) || /^[A-Za-z]:/.test(p)) throw new Error(`文件路径必须是相对 topic 目录的路径，不能是绝对路径：${raw}`)
  const parts = p.split('/')
  for (const part of parts) {
    if (part === '' || part === '.') throw new Error(`文件路径不合法（空片段或 .）：${raw}`)
    if (part === '..') throw new Error(`文件路径不能包含 ..：${raw}`)
    if (part.startsWith('.')) throw new Error(`不允许隐藏文件：${raw}`)
  }
  return parts.join('/')
}

/** 把入参读成待写入的文件列表并做全部校验（路径、大小、数量、必须含 index.html、fromPath 只接受本机图片）。 */
export async function loadTopicFiles(inputs: readonly TopicFileInput[]): Promise<TopicFile[]> {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('html 主题必须提供 files，且顶层包含主文件 index.html 或 index.slide.html')
  if (inputs.length > TOPIC_MAX_FILES) throw new Error(`文件数量超出上限（${TOPIC_MAX_FILES}）`)
  const seen = new Set<string>()
  const out: TopicFile[] = []
  let total = 0
  for (const f of inputs) {
    const path = normalizeTopicPath(f.path)
    const key = path.toLowerCase()
    if (seen.has(key)) throw new Error(`文件路径重复：${path}`)
    seen.add(key)
    const hasContent = f.content !== undefined
    const hasFrom = f.fromPath !== undefined
    if (hasContent === hasFrom) throw new Error(`文件 ${path} 必须二选一提供 content（文本）或 fromPath（本机图片路径）`)
    let data: Buffer
    if (hasContent) {
      data = Buffer.from(f.content as string, 'utf8')
    } else {
      const from = f.fromPath as string
      if (!isAbsolute(from)) throw new Error(`fromPath 必须是本机绝对路径：${from}`)
      if (!TOPIC_IMAGE_EXTS.has(extname(from).toLowerCase())) throw new Error(`fromPath 只接受图片文件（${[...TOPIC_IMAGE_EXTS].join(' ')}）：${from}`)
      const s = await stat(from).catch(() => undefined)
      if (!s?.isFile()) throw new Error(`fromPath 不是可读的文件：${from}`)
      if (s.size > TOPIC_FILE_MAX_BYTES) throw new Error(`文件 ${path} 超过单文件上限 ${TOPIC_FILE_MAX_BYTES / 1024 / 1024} MB`)
      data = await readFile(from)
    }
    if (data.length > TOPIC_FILE_MAX_BYTES) throw new Error(`文件 ${path} 超过单文件上限 ${TOPIC_FILE_MAX_BYTES / 1024 / 1024} MB`)
    total += data.length
    if (total > TOPIC_TOTAL_MAX_BYTES) throw new Error(`topic 目录总大小超过上限 ${TOPIC_TOTAL_MAX_BYTES / 1024 / 1024} MB`)
    out.push({ path, data })
  }
  topicMainOf(out)
  return out
}

/**
 * 主文件：topic/ 顶层的 `index.html`（流式）或 `index.slide.html`（固定 16:9），有且只有一个；
 * 都没有 / 两个都有抛错。
 */
export function topicMainOf(files: readonly Pick<TopicFile, 'path'>[]): string {
  const mains = TOPIC_MAIN_FILES.filter((m) => files.some((f) => f.path === m))
  if (mains.length === 0) throw new Error(`files 必须在顶层包含主文件 ${TOPIC_MAIN_FLOW}（流式布局）或 ${TOPIC_MAIN_SLIDE}（固定 16:9），二选一`)
  if (mains.length > 1) throw new Error(`topic 顶层只能有一个主文件，${TOPIC_MAIN_FLOW} 与 ${TOPIC_MAIN_SLIDE} 不能同时存在`)
  return mains[0] as string
}

/** 目录里的主文件与布局（读历史 / 当前 topic 目录时用）；没有主文件返回 undefined。 */
export async function topicMainOfDir(dir: string): Promise<{ main: string; layout: TopicLayout } | undefined> {
  for (const m of [TOPIC_MAIN_SLIDE, TOPIC_MAIN_FLOW]) {
    if ((await stat(join(dir, m)).catch(() => undefined))?.isFile()) return { main: m, layout: topicLayoutOf(m) }
  }
  return undefined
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

/** 把文件写进目录（目录须不存在或为空）。 */
export async function writeTopicFiles(dir: string, files: readonly TopicFile[]): Promise<void> {
  for (const f of files) {
    const target = join(dir, ...f.path.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, f.data)
  }
}

/** 目录是否存在。 */
export async function dirExists(dir: string): Promise<boolean> {
  return (await stat(dir).catch(() => undefined))?.isDirectory() === true
}

/**
 * 用新文件替换 topic 目录：先在同级临时目录写完，再把旧目录换掉（旧目录由调用方事先复制进历史）。
 * 写入失败时清理临时目录，原 topic 目录不变。
 */
export async function replaceTopicDir(topicDir: string, files: readonly TopicFile[]): Promise<void> {
  const tmp = `${topicDir}.new-${Date.now().toString(36)}`
  await rm(tmp, { recursive: true, force: true })
  try {
    await writeTopicFiles(tmp, files)
    await rm(topicDir, { recursive: true, force: true })
    await rename(tmp, topicDir)
  } catch (e) {
    await rm(tmp, { recursive: true, force: true })
    throw e
  }
}

/** 把整个 topic 目录复制成历史版本目录。 */
export async function copyTopicDir(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true })
  await cp(from, to, { recursive: true, errorOnExist: true, force: false })
}

/** 删除 topic 目录（切回 md 时）。 */
export async function removeTopicDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}
