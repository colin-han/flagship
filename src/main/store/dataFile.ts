/**
 * app 自己读写的 JSON 数据文件的共用读取（TK-726）：
 * 不存在 → undefined（调用方用默认值）；读取出错 → 抛错（不能当成空的再写回）；
 * 内容损坏 → 改名留底、记日志、告诉用户，再返回 undefined。
 */
import { readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { readdir, readFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { unreadableFiles, writeFileAtomic } from './atomicFile'

export const KEEP_CORRUPT = 3

let notify: ((message: string) => void) | undefined
/** 出口设置前（app 启动早期）的提示，设置后补发 */
const unsent: string[] = []

export function setDataFileNotifier(fn: (message: string) => void): () => void {
  const prev = notify
  notify = fn
  for (const m of unsent.splice(0)) fn(m)
  return () => void (notify = prev)
}

function tell(message: string): void {
  console.error(`[数据文件] ${message}`)
  if (notify) notify(message)
  else unsent.push(message)
}

export function asObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('应是 JSON 对象')
  return v as Record<string, unknown>
}

export function asArray(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error('应是 JSON 数组')
  return v
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code
const readFailure = (file: string, e: unknown): Error => {
  unreadableFiles.add(file)
  return Object.assign(new Error(`读取 ${file} 失败：${errText(e)}`, { cause: e }), { code: codeOf(e) })
}
const missing = (file: string, e: unknown): undefined => {
  if (codeOf(e) !== 'ENOENT') throw readFailure(file, e)
  unreadableFiles.delete(file)
  return undefined
}
const prefixOf = (file: string): string => `${basename(file)}.corrupt-`
/** 同一毫秒内连续留底时递增，保证不覆盖、按名字排序即按时间排序 */
let lastStamp = 0
const backupPath = (file: string): string => {
  lastStamp = Math.max(Date.now(), lastStamp + 1)
  return `${file}.corrupt-${lastStamp}`
}
const excess = (file: string, names: string[]): string[] =>
  names.filter((n) => n.startsWith(prefixOf(file))).sort().slice(0, -KEEP_CORRUPT).map((n) => join(dirname(file), n))

const parseText = <T>(text: string, parse: (v: unknown) => T): { value: T } | { error: unknown } => {
  try {
    return { value: parse(JSON.parse(text)) }
  } catch (error) {
    return { error }
  }
}

const told = (file: string, kept: string, error: unknown): void => tell(`数据文件 ${file} 内容损坏（${errText(error)}），已改名为 ${basename(kept)} 留底，改用默认值`)

export async function readDataFile<T>(file: string, parse: (v: unknown) => T, salvage?: (raw: string) => unknown): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    return missing(file, e)
  }
  unreadableFiles.delete(file)
  const r = parseText(text, parse)
  if ('value' in r) return r.value
  await salvage?.(text)
  const kept = backupPath(file)
  try {
    await rename(file, kept)
  } catch (e) {
    // 别处已经把它移走
    if (codeOf(e) === 'ENOENT') return undefined
    throw readFailure(file, e)
  }
  told(file, kept, r.error)
  const names = await readdir(dirname(file)).catch(() => [])
  await Promise.all(excess(file, names).map((p) => unlink(p).catch(() => undefined)))
  return undefined
}

export function readDataFileSync<T>(file: string, parse: (v: unknown) => T, salvage?: (raw: string) => unknown): T | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    return missing(file, e)
  }
  unreadableFiles.delete(file)
  const r = parseText(text, parse)
  if ('value' in r) return r.value
  salvage?.(text)
  const kept = backupPath(file)
  try {
    renameSync(file, kept)
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return undefined
    throw readFailure(file, e)
  }
  told(file, kept, r.error)
  try {
    for (const p of excess(file, readdirSync(dirname(file)))) unlinkSync(p)
  } catch {
    // 清理旧留底失败不影响读取
  }
  return undefined
}

// ---------- 编号 ----------
// 编号另记在 `<文件>.seq`：数据文件损坏改用默认值后，编号不能从头再来。

/** 旁路记录与 current 里较大的。 */
export async function keptCounter(file: string, current: number): Promise<number> {
  let text: string
  try {
    text = await readFile(`${file}.seq`, 'utf8')
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return current
    throw readFailure(`${file}.seq`, e)
  }
  return Math.max(current, Number(text) || 0)
}

export async function saveCounter(file: string, n: number): Promise<void> {
  const value = await keptCounter(file, n)
  await writeFileAtomic(`${file}.seq`, `${value}\n`)
}

/** 从损坏的原文里找出现过的最大编号（旁路记录还没写过的旧数据用）。pattern 须带 g 和一个数字分组。 */
export function maxNumber(raw: string, pattern: RegExp): number {
  return Math.max(0, ...[...raw.matchAll(pattern)].map((m) => Number(m[1])))
}
