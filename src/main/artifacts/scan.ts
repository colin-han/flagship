import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DISCUSSION_SUFFIX, discussionPathOf, extractTitle, kindOfFile, searchableText, type ArtifactDoc } from '../../shared/artifacts'

/**
 * 识别 artifact 目录里的文档（TK-339，docs/requirements/artifacts.md「识别规则」）：
 * - 根目录下的每个 md / html 是一个单文件文档；
 * - 非根文件夹的顶层恰好一个 md / html 时，整个文件夹是一个文档（主文件即那个 md / html，其余文件与子文件夹都是资源，`.discussion.json` 也算资源）；
 * - 其他文件夹（0 个或 ≥2 个 md / html）：其中每个 md / html 是单文件文档，子文件夹继续往下找；
 * - 以 `.` 开头的文件 / 文件夹与 node_modules 忽略。
 */

export interface ScannedDoc extends ArtifactDoc {
  /** 搜索用纯文本（主文件内容；html 去标签） */
  text: string
  /** 主文件原文 */
  content: string
}

const IGNORED = new Set(['node_modules'])
const visible = (name: string): boolean => !name.startsWith('.') && !IGNORED.has(name)
const rel = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`)

/** 递归取文件夹内全部文件的最大 mtime（不含讨论文件）。 */
async function folderMtime(abs: string): Promise<number> {
  let max = 0
  const entries = await readdir(abs, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (!visible(e.name)) continue
    const p = join(abs, e.name)
    if (e.isDirectory()) max = Math.max(max, await folderMtime(p))
    else if (e.isFile() && !e.name.endsWith(DISCUSSION_SUFFIX)) max = Math.max(max, (await stat(p).catch(() => undefined))?.mtimeMs ?? 0)
  }
  return max
}

/** 主文件内容缓存（绝对路径 → mtime + 内容）：轮询时 mtime 没变就不重读 */
export type ScanCache = Map<string, { mtimeMs: number; size: number; content: string }>

async function readCached(abs: string, cache: ScanCache | undefined): Promise<string | undefined> {
  const st = await stat(abs).catch(() => undefined)
  if (!st) return undefined
  const hit = cache?.get(abs)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.content
  const content = await readFile(abs, 'utf8').catch(() => undefined)
  if (content !== undefined) cache?.set(abs, { mtimeMs: st.mtimeMs, size: st.size, content })
  return content
}

async function docOf(root: string, id: string, main: string, folder: boolean, cache: ScanCache | undefined): Promise<ScannedDoc | undefined> {
  const kind = kindOfFile(main)
  if (!kind) return undefined
  const content = await readCached(join(root, main), cache)
  if (content === undefined) return undefined
  const name = (folder ? id : main).split('/').pop() ?? id
  const fallback = folder ? name : name.replace(/\.[^.]+$/, '')
  const mtime = folder ? await folderMtime(join(root, id)) : ((await stat(join(root, main)).catch(() => undefined))?.mtimeMs ?? 0)
  return { id, title: extractTitle(kind, content, fallback), kind, folder, main, discussion: discussionPathOf(main), mtime, content, text: searchableText(kind, content) }
}

/** 扫描 artifact 目录（绝对路径）；目录不存在返回空数组。结果按 id 排序。 */
export async function scanArtifacts(root: string, cache?: ScanCache): Promise<ScannedDoc[]> {
  const out: ScannedDoc[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir === '' ? root : join(root, dir), { withFileTypes: true }).catch(() => [])
    const docs = entries.filter((e) => e.isFile() && visible(e.name) && kindOfFile(e.name) !== undefined).map((e) => e.name)
    const subdirs = entries.filter((e) => e.isDirectory() && visible(e.name)).map((e) => e.name)
    if (dir !== '' && docs.length === 1) {
      const d = await docOf(root, dir, rel(dir, docs[0]), true, cache)
      if (d) out.push(d)
      return
    }
    for (const name of docs) {
      const d = await docOf(root, rel(dir, name), rel(dir, name), false, cache)
      if (d) out.push(d)
    }
    for (const sub of subdirs) await walk(rel(dir, sub))
  }
  await walk('')
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** 变化检测用的签名：文档 id + mtime + 标题（任何一项变了就推送）。 */
export const scanSignature = (docs: readonly ScannedDoc[]): string => docs.map((d) => `${d.id}\t${d.mtime}\t${d.title}`).join('\n')
