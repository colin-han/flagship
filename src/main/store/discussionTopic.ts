import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { normalizeTopicPath, TOPIC_FILE_MAX_BYTES, TOPIC_IMAGE_EXTS, TOPIC_MAIN_FLOW, TOPIC_MAIN_SLIDE, TOPIC_MAIN_TEXT, TOPIC_MAX_FILES, TOPIC_TOTAL_MAX_BYTES, TOPIC_TEXT_MAX_BYTES, topicLayoutOf, topicMainOf, type TopicLayout } from '@flagship/board-core'
import { invisibleCharsReason } from '../../shared/fileRefs'

// 路径校验、大小上限、主文件判定与摘要在看板核心包（D-108 M0）；这里只留读写目录。保留从这里导出，现有调用方不必改
export { normalizeTopicPath, TOPIC_FILE_MAX_BYTES, TOPIC_IMAGE_EXTS, TOPIC_MAX_FILES, TOPIC_SUMMARY_CHARS, TOPIC_TOTAL_MAX_BYTES, topicMainOf, topicSummary } from '@flagship/board-core'

/**
 * 讨论的 html 主题存储（D-73，TK-382）：`<项目数据目录>/discussions/D-n/topic/` 下放 `index.html` 与资源文件。
 * 所有路径都视为不可信输入：只接受相对 topic 目录的普通路径（不含绝对路径、`..`、隐藏文件），并限制大小与数量。
 */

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

/** 目录里的主文件与布局（读历史 / 当前 topic 目录时用）；没有主文件返回 undefined。 */
export async function topicMainOfDir(dir: string): Promise<{ main: string; layout: TopicLayout } | undefined> {
  for (const m of [TOPIC_MAIN_SLIDE, TOPIC_MAIN_FLOW]) {
    if ((await stat(join(dir, m)).catch(() => undefined))?.isFile()) return { main: m, layout: topicLayoutOf(m) }
  }
  return undefined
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

// ---------- text 主题（本机看板 D-7 / TK-36）：topic 目录里只有一个 index.txt，内容是文本文件的原文 ----------

/** 读 topic 目录（当前版本或 history 里的副本）的 text 主文件；没有返回 undefined。 */
export async function readTextTopicFile(topicDir: string): Promise<string | undefined> {
  try {
    return await readFile(join(topicDir, TOPIC_MAIN_TEXT), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

/**
 * 校验 text 主题的内容并转成要落盘的字节：不超过 1MB、不含不可见字符（与「文件能不能绑定讨论」同一套规则，
 * 否则入库后主题反而显示不了）、能按 UTF-8 原样保存（没有落单的代理项）。不合法抛出中文原因。
 */
export function textTopicData(content: string): Buffer {
  const data = Buffer.from(content, 'utf8')
  if (data.length > TOPIC_TEXT_MAX_BYTES) throw new Error(`文本主题超过上限 ${TOPIC_TEXT_MAX_BYTES / 1024 / 1024} MB`)
  if (data.toString('utf8') !== content) throw new Error('文本主题里有无法按 UTF-8 保存的字符（落单的代理项）')
  const problem = invisibleCharsReason(data)
  if (problem) throw new Error(`文本主题含不可见字符（${problem}），不能保存`)
  return data
}
