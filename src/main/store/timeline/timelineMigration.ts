import { eventAction } from '../../../shared/eventAction'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { formatMinute, parseEntryTime } from '@flagship/board-core'
import type { FlagshipEvent, TaskComment } from '../../../shared/types'
import { withLock, writeFileAtomic } from '../atomicFile'
import { parseDoc, serializeDoc } from '../markdownDoc'
import { encodeEvent, joinLog, logBase, splitLog, type LogData, type SplitLog } from './records'
import { TimelineDb, type NewItem } from './timelineDb'
import { closeTimeline, TIMELINE_FILE, TIMELINE_MARKER, timelineOf } from './timelineStore'

/**
 * 旧文件 ↔ 数据库（docs/requirements/unified-timeline.md §6，TK-559）。
 *
 * 迁移：备份 → 写临时库 → 核对 → 改名启用 → 移走旧记录。**改名是唯一的分界**：之前任何时刻退出都只留下临时文件，
 * 下次从头再来，旧文件一字未动；之后任何时刻退出，下次打开时接着移走旧记录。核对不一致、磁盘写满等一律不启用，继续用旧文件。
 */

export const BACKUP_DIR = 'timeline-backup'
const EVENTS_FILE = 'events.jsonl'
const TMP_FILE = `${TIMELINE_FILE}.migrating`
/** 迁移时持有看板锁和事件锁的上限：大项目几秒，留足余量 */
const LOCK_HOLD_MS = 30 * 60_000
/** 每处理这么多条让出一次，迁移时界面不卡 */
const BATCH = 400

export type MigrationStage = 'backup' | 'write' | 'verify' | 'enable' | 'cleanup'

export interface MigrationOptions {
  onProgress?: (stage: MigrationStage, percent: number) => void
  now?: () => Date
  /** 仅测试用：在各步骤之间调用，抛错模拟中途退出 */
  step?: (name: string) => void | Promise<void>
}

export interface MigrationReport {
  events: number
  /** 讨论记录条数，与其中没有对应事件的 */
  entries: number
  looseEntries: number
  comments: number
  looseComments: number
  /** 无法解析、原样保留的事件行 */
  unreadable: number
  /** 没有编号或编号重复、另给了新编号的事件 */
  renumbered: number
  /** 读不出来、没有动过的看板文件 */
  skippedFiles: string[]
  backup?: string
  ms: number
}

/** 迁移没有启用；旧文件没有改动，项目照常使用旧文件。 */
export class MigrationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'MigrationError'
  }
}

const pause = (): Promise<void> => new Promise((r) => setImmediate(r))
const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT'

interface DocFile {
  path: string
  id: string
  meta: Record<string, unknown>
  body: string
}

/** 列出话题 / 任务文件；读不出来的放进 skipped，不处理。 */
async function readDocs(dir: string, prefix: 'D' | 'TK', skipped: string[]): Promise<DocFile[]> {
  const names = await readdir(dir).catch((e: unknown) => {
    if (isMissing(e)) return [] as string[]
    throw e
  })
  const out: DocFile[] = []
  const seen = new Set<string>()
  for (const [i, name] of names.filter((n) => new RegExp(`^${prefix}-\\d+-.*\\.md$`).test(n)).sort().entries()) {
    if (i % 50 === 49) await pause()
    const path = join(dir, name)
    const id = (new RegExp(`^${prefix}-\\d+`).exec(name) as RegExpExecArray)[0]
    try {
      const { meta, body } = parseDoc<Record<string, unknown>>(await readFile(path, 'utf8'))
      // 同一编号有两个文件时看板只认第一个；半截文件看板会跳过
      if (meta.id !== id || typeof meta.title !== 'string' || seen.has(id)) throw new Error('内容不完整')
      seen.add(id)
      out.push({ path, id, meta, body })
    } catch (e) {
      if (isMissing(e) || (e as NodeJS.ErrnoException).code === undefined) skipped.push(name)
      else throw e
    }
  }
  return out
}

interface Sources {
  /** 事件文件里的每个非空行：解析出的事件，或原始字节 */
  lines: Array<{ line: number; event?: FlagshipEvent; raw?: Buffer }>
  discussions: Array<DocFile & { log: SplitLog }>
  tasks: Array<DocFile & { comments: TaskComment[] }>
  skippedFiles: string[]
}

const isEvent = (v: unknown): v is Omit<FlagshipEvent, 'seq'> & { seq?: unknown } => {
  if (typeof v !== 'object' || v === null) return false
  const e = v as Record<string, unknown>
  return (['ts', 'actor', 'kind', 'text'] as const).every((k) => typeof e[k] === 'string')
}

async function readSources(dir: string): Promise<Sources> {
  const bytes = await readFile(join(dir, EVENTS_FILE)).catch((e: unknown) => {
    if (isMissing(e)) return Buffer.alloc(0)
    throw e
  })
  const lines: Sources['lines'] = []
  let line = 0
  for (let from = 0; from < bytes.length; ) {
    const nl = bytes.indexOf(10, from)
    const raw = bytes.subarray(from, nl < 0 ? bytes.length : nl)
    from += raw.length + 1
    if (++line % 5000 === 0) await pause()
    const text = raw.toString('utf8')
    if (text.trim() === '') continue
    try {
      const v: unknown = JSON.parse(text)
      if (!isEvent(v)) throw new Error('缺少字段')
      lines.push({ line, event: v as FlagshipEvent })
    } catch {
      lines.push({ line, raw: Buffer.from(raw) })
    }
  }
  const skippedFiles: string[] = []
  const discussions = (await readDocs(join(dir, 'discussions'), 'D', skippedFiles)).flatMap((d) => {
    const log = splitLog(d.body)
    return log ? [{ ...d, log }] : []
  })
  const tasks = (await readDocs(join(dir, 'tasks'), 'TK', skippedFiles)).flatMap((d) => (Array.isArray(d.meta.comments) && d.meta.comments.length > 0 ? [{ ...d, comments: d.meta.comments as TaskComment[] }] : []))
  return { lines, discussions, tasks, skippedFiles }
}

/**
 * 讨论记录 ↔ “回复话题 / 更新正文”事件：作者相同、时间在同一分钟、种类相同，且这一组里两边条数相等，按顺序一一对应。
 * 条数不等（少记了一条等）时分不清谁对谁，整组不对应。事件比记录晚到下一分钟的，再单独补一轮，要求两边都只有一条。
 */
function matchReplies(id: string, entries: SplitLog['entries'], direct: (i: number) => FlagshipEvent | undefined, events: readonly FlagshipEvent[]): Map<number, FlagshipEvent> {
  const out = new Map<number, FlagshipEvent>()
  const used = new Set<FlagshipEvent>()
  entries.forEach((_, i) => {
    const e = direct(i)
    if (e) out.set(i, e)
  })
  const kindOfText = (t: string): string | undefined => {
    if (t === `回复话题 ${id}` || t === `回复讨论 ${id}`) return 'reply'
    const m = new RegExp(`^(?:更新话题 ${id} 的正文|更新讨论 ${id} 的主题|修改讨论 ${id} 的问题陈述)（v(\\d+)）`).exec(t)
    return m ? `v${m[1]}` : undefined
  }
  const kindOfEntry = (b: string): string => {
    const m = /^已(?:更新正文|更新主题|修改问题陈述)（v(\d+)）：/.exec(b)
    return m ? `v${m[1]}` : 'reply'
  }
  const round = (shift: number, single: boolean): void => {
    const groups = new Map<string, { entries: number[]; events: FlagshipEvent[] }>()
    const group = (key: string): { entries: number[]; events: FlagshipEvent[] } => {
      const g = groups.get(key) ?? { entries: [], events: [] }
      groups.set(key, g)
      return g
    }
    entries.forEach((e, i) => {
      if (!out.has(i)) group(`${e.at}|${kindOfEntry(e.body)}|${e.author}`).entries.push(i)
    })
    for (const ev of events) {
      const kind = kindOfText(ev.text)
      const at = new Date(Date.parse(ev.ts) - shift)
      if (kind !== undefined && !used.has(ev) && !Number.isNaN(at.getTime())) group(`${formatMinute(at)}|${kind}|${ev.actor}`).events.push(ev)
    }
    for (const g of groups.values()) {
      if (g.entries.length !== g.events.length || (single && g.entries.length !== 1)) continue
      g.entries.forEach((i, k) => {
        out.set(i, g.events[k] as FlagshipEvent)
        used.add(g.events[k] as FlagshipEvent)
      })
    }
  }
  round(0, false)
  round(60_000, true)
  return out
}

/** 留言 ↔ “在 TK-n 留言 #k”事件：事件里写着序号，直接对应；作者不同的不认。 */
function matchComments(id: string, comments: readonly TaskComment[], events: readonly FlagshipEvent[]): Map<number, FlagshipEvent> {
  const out = new Map<number, FlagshipEvent>()
  comments.forEach((c, i) => {
    const hits = events.filter((e) => {
      if (e.actor !== c.author || e.kind !== 'task_commented' || e.ref !== id) return false
      const a = eventAction(e)
      return a?.type === 'task_comment' && a.no === c.n
    })
    if (hits.length === 1) out.set(i, hits[0] as FlagshipEvent)
  })
  return out
}

interface Planned {
  record: NonNullable<NewItem['record']>
  ts: string
  event?: FlagshipEvent
}

const looseTime = (at: unknown): string => {
  const d = typeof at === 'string' ? (parseEntryTime(at) ?? new Date(at)) : undefined
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : ''
}

function plan(src: Sources, events: readonly FlagshipEvent[]): Planned[] {
  /** 主入口发到话题、任务里的话：事件上写着自己是第几条（导出后再迁移、或启用数据库之前写的） */
  const direct = new Map<string, FlagshipEvent>()
  const directOf = (id: string, no: number, author: string): FlagshipEvent | undefined => (author === 'user' ? direct.get(`${id}|${no}`) : undefined)
  const byRef = new Map<string, FlagshipEvent[]>()
  for (const e of events) {
    if (e.kind === 'user_input' && e.entryNo !== undefined) direct.set(`${e.targetRef}|${e.entryNo}`, e)
    if (e.kind !== 'discussion_replied' && e.kind !== 'task_commented') continue
    const k = `${e.kind}|${e.ref}`
    byRef.set(k, [...(byRef.get(k) ?? []), e])
  }
  const out: Planned[] = []
  for (const d of src.discussions) {
    const hit = matchReplies(d.id, d.log.entries, (i) => directOf(d.id, i + 1, d.log.entries[i]?.author ?? ''), byRef.get(`discussion_replied|${d.id}`) ?? [])
    d.log.entries.forEach(({ at, author, body, raw, lead }, i) => {
      const log: LogData = { at, ...(raw !== undefined ? { raw } : {}), ...(lead !== undefined ? { lead } : {}) }
      const event = hit.get(i)
      out.push({ record: { object: d.id, no: i + 1, author, body, log }, ts: event?.ts ?? looseTime(at), ...(event ? { event } : {}) })
    })
  }
  for (const t of src.tasks) {
    const hit = matchComments(t.id, t.comments, byRef.get(`task_commented|${t.id}`) ?? [])
    t.comments.forEach((c, i) => {
      const event = directOf(t.id, c.n, c.author) ?? hit.get(i)
      const log: LogData = { at: c.at, ...(c.delivery !== undefined ? { delivery: c.delivery } : {}), ...(c.ack ? { ack: true } : {}) }
      out.push({ record: { object: t.id, no: c.n, author: c.author, body: c.body, log, ...(c.replyTo !== undefined ? { replyToNo: c.replyTo } : {}) }, ts: event?.ts ?? looseTime(c.at), ...(event ? { event } : {}) })
    })
  }
  return out
}

/** 要改动或移走的文件，完整复制一份。先写 .partial 目录再改名：看到正式名字就是完整的备份。 */
async function backup(dir: string, src: Sources, stamp: string): Promise<string | undefined> {
  const files = [...(existsSync(join(dir, EVENTS_FILE)) ? [join(dir, EVENTS_FILE)] : []), ...src.discussions.map((d) => d.path), ...src.tasks.map((t) => t.path)]
  const root = join(dir, BACKUP_DIR)
  for (const n of await readdir(root).catch(() => [] as string[])) if (n.endsWith('.partial')) await rm(join(root, n), { recursive: true, force: true })
  if (files.length === 0) return undefined
  const partial = join(root, `${stamp}.partial`)
  for (const f of files) {
    const to = join(partial, relative(dir, f))
    await mkdir(dirname(to), { recursive: true })
    await copyFile(f, to)
    if ((await stat(to)).size !== (await stat(f)).size) throw new MigrationError(`备份 ${basename(f)} 不完整`)
  }
  await rename(partial, join(root, stamp))
  return join(BACKUP_DIR, stamp)
}

/** 事件的编号：保持不变；没有编号、编号不合法或重复的排在最后，给新编号。 */
function numbered(src: Sources): { events: FlagshipEvent[]; renumbered: Map<FlagshipEvent, FlagshipEvent> } {
  const events: FlagshipEvent[] = []
  const late: FlagshipEvent[] = []
  const seen = new Set<number>()
  for (const { event } of src.lines) {
    if (!event) continue
    if (Number.isSafeInteger(event.seq) && event.seq > 0 && !seen.has(event.seq)) {
      seen.add(event.seq)
      events.push(event)
    } else late.push(event)
  }
  let next = events.reduce((m, e) => Math.max(m, e.seq), 0)
  const renumbered = new Map(late.map((e) => [{ ...e, seq: ++next }, e]))
  return { events: [...events, ...renumbered.keys()], renumbered }
}

async function writeDb(file: string, src: Sources, events: readonly FlagshipEvent[], planned: readonly Planned[], progress: (p: number) => void): Promise<void> {
  const db = TimelineDb.create(file)
  try {
    await fillDb(db, src, events, planned, progress)
  } finally {
    db.close()
  }
}

/** 没能启用数据库的项目：把旧文件读进内存里的库，界面照常显示。不写任何文件。 */
export async function previewTimeline(dir: string): Promise<TimelineDb> {
  const src = await readSources(dir)
  const { events } = numbered(src)
  const db = TimelineDb.create(':memory:')
  try {
    await fillDb(db, src, events, plan(src, events), () => undefined)
    return db
  } catch (e) {
    db.close()
    throw e
  }
}

async function fillDb(db: TimelineDb, src: Sources, events: readonly FlagshipEvent[], planned: readonly Planned[], progress: (p: number) => void): Promise<void> {
  const merged = new Set(planned.flatMap((p) => (p.event ? [p.event] : [])))
  const plain = events.filter((e) => !merged.has(e))
  const total = events.length + planned.length
  let done = 0
  const batches = async <T>(items: readonly T[], one: (x: T) => void): Promise<void> => {
    for (let i = 0; i < items.length; i += BATCH) {
      db.tx(() => items.slice(i, i + BATCH).forEach(one))
      done += Math.min(BATCH, items.length - i)
      progress(done / Math.max(1, total))
      await pause()
    }
  }
  await batches(plain, (e) => db.insertEntry(encodeEvent(e)))
  let seq = events.reduce((m, e) => Math.max(m, e.seq), 0)
  await batches(planned, (p) => db.insertEntry(db.toEntry(p.record, p.event?.seq ?? ++seq, p.ts, p.event)))
  db.tx(() => {
    for (const l of src.lines) if (l.raw) db.addUnreadableLine(l.line, l.raw)
  })
}

/** 从临时库读回来，与原文件逐条比较；不一致抛错。 */
async function verify(file: string, src: Sources, events: readonly FlagshipEvent[], progress: (p: number) => void): Promise<void> {
  const db = TimelineDb.open(file)
  try {
    const bad = db.integrityProblem()
    if (bad) throw new MigrationError(`数据库完整性检查没通过：${bad}`)
    const sorted = [...events].sort((a, b) => a.seq - b.seq)
    let n = 0
    for (const got of db.readEvents()) {
      if (!isDeepStrictEqual(got, sorted[n])) throw new MigrationError(`事件 #${sorted[n]?.seq ?? got.seq} 与原文件不一致`)
      if (++n % 2000 === 0) {
        progress(n / (sorted.length + 1))
        await pause()
      }
    }
    if (n !== sorted.length) throw new MigrationError(`事件条数不一致：原文件 ${sorted.length} 条，数据库 ${n} 条`)
    await pause()
    const logs = db.discussionLogs()
    if (logs.size !== src.discussions.length) throw new MigrationError(`话题个数不一致：原文件 ${src.discussions.length} 个，数据库 ${logs.size} 个`)
    for (const d of src.discussions) if (joinLog(logBase(d.body), logs.get(d.id) ?? []) !== d.body) throw new MigrationError(`${d.id} 的讨论记录与原文件不一致`)
    await pause()
    const comments = db.taskComments()
    if (comments.size !== src.tasks.length) throw new MigrationError(`有留言的任务个数不一致：原文件 ${src.tasks.length} 个，数据库 ${comments.size} 个`)
    for (const t of src.tasks) if (!isDeepStrictEqual(comments.get(t.id), t.comments)) throw new MigrationError(`${t.id} 的留言与原文件不一致`)
    const raw = src.lines.filter((l) => l.raw)
    const kept = db.unreadableLines()
    if (kept.length !== raw.length || kept.some((k, i) => k.line !== raw[i]?.line || !Buffer.from(k.raw).equals(raw[i]?.raw as Buffer))) throw new MigrationError('无法解析的事件行没有原样保留')
  } finally {
    db.close()
    for (const s of ['-wal', '-shm']) await rm(`${file}${s}`, { force: true })
  }
}

async function syncFile(path: string): Promise<void> {
  const h = await open(path, 'r+')
  try {
    await h.sync()
  } finally {
    await h.close()
  }
}

const markerText = (backupDir: string | undefined): string => `${JSON.stringify({ note: '项目的消息和事件存在 timeline.db；不要删除它', ...(backupDir ? { backup: backupDir } : {}) }, null, 2)}\n`

/**
 * 启用之后移走旧记录：话题和任务文件去掉已经在数据库里的部分，事件文件确认备份里有一份后删除。
 * 可以重复执行；数据库里没有的（读不出来的文件、之后从外面放进来的文件）一律不动。
 */
async function cleanup(dir: string, db: TimelineDb, step: NonNullable<MigrationOptions['step']>): Promise<void> {
  if (!existsSync(join(dir, TIMELINE_MARKER))) await writeFileAtomic(join(dir, TIMELINE_MARKER), markerText(db.getMeta('backup')))
  if (db.getMeta('cleaned') === '1') return
  await step('cleanup-files')
  const logs = db.discussionLogs()
  for (const d of await readDocs(join(dir, 'discussions'), 'D', [])) {
    const base = logBase(d.body)
    if (logs.has(d.id) && base !== d.body) await writeFileAtomic(d.path, serializeDoc(d.meta, base))
  }
  await step('cleanup-tasks')
  const comments = db.taskComments()
  for (const t of await readDocs(join(dir, 'tasks'), 'TK', [])) {
    if (comments.has(t.id) && Array.isArray(t.meta.comments) && t.meta.comments.length > 0) await writeFileAtomic(t.path, serializeDoc({ ...t.meta, comments: [] }, t.body))
  }
  await step('cleanup-events')
  const events = join(dir, EVENTS_FILE)
  if (existsSync(events)) {
    const copy = db.getMeta('backup')
    const same = copy !== undefined && (await readFile(join(dir, copy, EVENTS_FILE)).catch(() => undefined))?.equals(await readFile(events))
    // 导出中途退出留下的事件文件是从数据库写出来的，也可以删
    if (same || db.getMeta('exporting') === '1') await unlink(events)
    else throw new Error(`${events} 与备份不一致，没有删除`)
  }
  db.tx(() => {
    db.setMeta('exporting', '0')
    db.setMeta('cleaned', '1')
  })
}

/**
 * 打开项目时调用：还没启用数据库就迁移，上次没收尾就接着收尾，已经完成的什么都不做（返回 undefined）。
 * 迁移不成抛 {@link MigrationError}，旧文件没有改动；数据库损坏抛 TimelineUnavailableError。
 */
export async function ensureTimeline(dir: string, opts: MigrationOptions = {}): Promise<MigrationReport | undefined> {
  const step = opts.step ?? (() => undefined)
  const db = timelineOf(dir)
  if (db) {
    if (db.getMeta('cleaned') === '1' && existsSync(join(dir, TIMELINE_MARKER))) return undefined
    await withLock(join(dir, 'board.lock'), async () => cleanup(dir, timelineOf(dir) as TimelineDb, step), { maxHoldMs: LOCK_HOLD_MS })
    return undefined
  }
  const started = performance.now()
  const now = (opts.now ?? (() => new Date()))()
  const progress = (stage: MigrationStage, p: number): void => opts.onProgress?.(stage, Math.floor(p * 100))
  const tmp = join(dir, TMP_FILE)
  const dropTmp = async (): Promise<void> => {
    for (const s of ['', '-journal', '-wal', '-shm']) await rm(`${tmp}${s}`, { force: true })
  }
  // 与读写旧文件用同一对锁、同一顺序：迁移期间没有别的写入
  return withLock(
    join(dir, 'board.lock'),
    () =>
      withLock(
        join(dir, 'events.lock'),
        async () => {
          let backupDir: string | undefined
          let report: MigrationReport
          try {
            await dropTmp()
            progress('backup', 0)
            const src = await readSources(dir)
            await step('backup')
            backupDir = await backup(dir, src, now.toISOString().replace(/[-:.]/g, ''))
            await step('write')
            const { events, renumbered } = numbered(src)
            const planned = plan(src, events)
            await writeDb(tmp, src, events, planned, (p) => progress('write', p))
            await step('verify')
            await verify(tmp, src, events, (p) => progress('verify', p))
            const db = TimelineDb.open(tmp)
            try {
              if (backupDir) db.setMeta('backup', backupDir)
              db.setMeta('migratedAt', now.toISOString())
            } finally {
              db.close()
              for (const s of ['-wal', '-shm']) await rm(`${tmp}${s}`, { force: true })
            }
            await syncFile(tmp)
            const loose = planned.filter((p) => !p.event)
            const isTask = (p: Planned): boolean => p.record.object.startsWith('TK-')
            report = {
              events: events.length,
              entries: planned.filter((p) => !isTask(p)).length,
              looseEntries: loose.filter((p) => !isTask(p)).length,
              comments: planned.filter(isTask).length,
              looseComments: loose.filter(isTask).length,
              unreadable: src.lines.filter((l) => l.raw).length,
              renumbered: renumbered.size,
              skippedFiles: src.skippedFiles,
              ...(backupDir ? { backup: backupDir } : {}),
              ms: 0
            }
            await step('enable')
            progress('enable', 1)
            await rename(tmp, join(dir, TIMELINE_FILE))
          } catch (e) {
            await dropTmp().catch(() => undefined)
            // 这次的备份没有用处了：旧文件都还在原处
            if (backupDir) await rm(join(dir, backupDir), { recursive: true, force: true }).catch(() => undefined)
            throw e instanceof MigrationError ? e : new MigrationError(e instanceof Error ? e.message : String(e), e)
          }
          await step('cleanup')
          progress('cleanup', 0)
          await cleanup(dir, timelineOf(dir) as TimelineDb, step)
          return { ...report, ms: Math.round(performance.now() - started) }
        },
        { maxHoldMs: LOCK_HOLD_MS }
      ),
    { maxHoldMs: LOCK_HOLD_MS }
  )
}

/**
 * 旧版 Flagship 在迁移之后又写过这个项目（没有先导出就退回旧版）：它不认识数据库，会另起一份 events.jsonl。
 * 返回那个文件的路径，由调用方提示用户；不自动合并、不删除。
 */
export function strayEventsFile(dir: string): string | undefined {
  const file = join(dir, EVENTS_FILE)
  return timelineOf(dir)?.getMeta('cleaned') === '1' && existsSync(file) ? file : undefined
}

export interface ExportResult {
  events: number
  entries: number
  comments: number
}

/**
 * 导出：把数据库内容写回原来的文件格式，包括迁移之后的新消息。
 * - 给 outDir：只在那里写一份（events.jsonl、discussions/、tasks/），项目不变。
 * - 不给：退回旧格式。写回项目数据目录后把数据库移进备份目录，之后旧版 Flagship 可以直接打开；新版再打开时会重新迁移。
 *   移走数据库是分界：之前中断仍然用数据库，下次打开会清掉写了一半的旧格式内容。
 */
export async function exportTimeline(dir: string, outDir?: string, step: NonNullable<MigrationOptions['step']> = () => undefined): Promise<ExportResult> {
  return withLock(
    join(dir, 'board.lock'),
    async () => {
      const db = timelineOf(dir)
      if (!db) throw new Error('这个项目还没有使用消息数据库，不需要导出')
      const target = outDir ?? dir
      if (!outDir) {
        db.tx(() => {
          db.setMeta('exporting', '1')
          db.setMeta('cleaned', '0')
        })
      }
      const logs = db.discussionLogs()
      const comments = db.taskComments()
      const skipped: string[] = []
      for (const d of await readDocs(join(dir, 'discussions'), 'D', skipped)) {
        const entries = logs.get(d.id)
        await writeFileAtomic(join(target, 'discussions', basename(d.path)), entries ? serializeDoc(d.meta, joinLog(logBase(d.body), entries)) : await readFile(d.path, 'utf8'))
      }
      await step('export-tasks')
      for (const t of await readDocs(join(dir, 'tasks'), 'TK', skipped)) {
        const list = comments.get(t.id)
        await writeFileAtomic(join(target, 'tasks', basename(t.path)), list ? serializeDoc({ ...t.meta, comments: list }, t.body) : await readFile(t.path, 'utf8'))
      }
      if (outDir) for (const n of skipped) await copyFile(join(dir, n.startsWith('D-') ? 'discussions' : 'tasks', n), join(outDir, n.startsWith('D-') ? 'discussions' : 'tasks', n))
      await step('export-events')
      const lines: Array<string | Uint8Array> = [...db.readEvents()].map((e) => JSON.stringify(e))
      const events = lines.length
      for (const u of db.unreadableLines()) lines.splice(Math.min(u.line - 1, lines.length), 0, u.raw)
      const tmp = join(target, `.${EVENTS_FILE}.exporting`)
      await mkdir(target, { recursive: true })
      await writeFile(tmp, Buffer.concat(lines.flatMap((l) => [Buffer.from(l), Buffer.from('\n')])))
      await rename(tmp, join(target, EVENTS_FILE))
      const count = (m: Map<string, unknown[]>): number => [...m.values()].reduce((n, l) => n + l.length, 0)
      if (!outDir) {
        await step('export-switch')
        closeTimeline(dir)
        const kept = join(dir, BACKUP_DIR, `exported-${new Date().toISOString().replace(/[-:.]/g, '')}.db`)
        await mkdir(dirname(kept), { recursive: true })
        // 先去掉标记：中断在这里时数据库还在，照常使用，标记下次打开时补上
        await rm(join(dir, TIMELINE_MARKER), { force: true })
        await rename(join(dir, TIMELINE_FILE), kept)
        for (const s of ['-wal', '-shm']) await rm(join(dir, `${TIMELINE_FILE}${s}`), { force: true })
      }
      return { events, entries: count(logs), comments: count(comments) }
    },
    { maxHoldMs: LOCK_HOLD_MS }
  )
}
