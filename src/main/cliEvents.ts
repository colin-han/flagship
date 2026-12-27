import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { FlagshipEvent } from '../shared/types'
import { TimelineDb } from './store/timeline/timelineDb'
import { TIMELINE_FILE, TIMELINE_MARKER } from './store/timeline/timelineStore'

/**
 * `flagship events`（docs/requirements/external-messages.md §10）：只读读取各项目的事件。
 * 不经过 app，不建库、不迁移、不写任何文件；数据库每次读完就关，不长期占着。
 */

export type OutEvent = FlagshipEvent & { project: string }

export interface TailOptions {
  /** 只看这个项目；不给 = 全部 */
  project?: string
  /** 只要这个时间（毫秒）之后的 */
  since?: number
  /** 持续跟踪：之后每次 read 只返回新事件；没给 since 时第一次 read 不返回历史 */
  follow?: boolean
  now?: () => number
}

export interface TailResult {
  events: OutEvent[]
  errors: { project: string; message: string }[]
}

interface Seen {
  lastSeq: number
  /** 文件的大小与修改时间：没变就不用再打开 */
  stamp: string
  /** 早于它的事件不输出 */
  cutoff: number
}

const stampOf = (...files: string[]): string =>
  files
    .map((f) => {
      const s = statSync(f, { throwIfNoEntry: false })
      return s ? `${s.ino}:${s.size}:${s.mtimeMs}` : '-'
    })
    .join('|')

/** events.jsonl 里序号大于 after 的事件；解析不了的行（如还没写完的最后一行）跳过。 */
function fileEvents(file: string, after: number): { events: FlagshipEvent[]; max: number } {
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    // 没有事件，或刚好迁移完、文件移走了（下次读数据库）
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const events: FlagshipEvent[] = []
  let max = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const e = JSON.parse(line) as FlagshipEvent
      if (!Number.isSafeInteger(e.seq)) continue
      max = Math.max(max, e.seq)
      if (e.seq > after) events.push(e)
    } catch {
      continue
    }
  }
  return { events, max }
}

export class EventTail {
  private readonly seen = new Map<string, Seen>()
  private readonly startedAt: number
  private first = true

  constructor(
    private readonly dataDir: string,
    private readonly opts: TailOptions = {}
  ) {
    this.startedAt = (opts.now ?? Date.now)()
  }

  private projects(): string[] {
    if (this.opts.project !== undefined) return [this.opts.project]
    try {
      return readdirSync(join(this.dataDir, 'projects'), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw e
    }
  }

  read(): TailResult {
    const out: TailResult = { events: [], errors: [] }
    for (const project of this.projects()) {
      try {
        out.events.push(...this.readProject(project))
      } catch (e) {
        out.errors.push({ project, message: e instanceof Error ? e.message : String(e) })
      }
    }
    this.first = false
    return out
  }

  private readProject(project: string): OutEvent[] {
    const dir = join(this.dataDir, 'projects', project)
    const db = join(dir, TIMELINE_FILE)
    const file = join(dir, 'events.jsonl')
    const hasDb = existsSync(db)
    if (!hasDb && existsSync(join(dir, TIMELINE_MARKER))) throw new Error('消息数据库不见了')

    // 跟踪开始时已经在的项目从末尾接着读；之后才出现的项目只要开始跟踪以后的事件
    const { follow, since } = this.opts
    const known = this.seen.get(project)
    const skipHistory = follow === true && since === undefined && this.first
    const cutoff = known?.cutoff ?? since ?? (follow && !this.first ? this.startedAt : 0)
    const after = known?.lastSeq ?? 0
    const stamp = hasDb ? stampOf(db, `${db}-wal`) : stampOf(file)
    if (known && known.stamp === stamp) return []

    let events: FlagshipEvent[]
    let max: number
    if (hasDb) {
      const t = TimelineDb.openReadOnly(db)
      try {
        // 先取末尾再读：读的过程中新写的下次再取
        max = t.maxSeq()
        events = skipHistory ? [] : [...t.readEvents(after)]
      } finally {
        t.close()
      }
    } else {
      const r = fileEvents(file, after)
      max = r.max
      events = skipHistory ? [] : r.events
    }
    const lastSeq = events.reduce((m, e) => Math.max(m, e.seq), Math.max(after, max))
    this.seen.set(project, { lastSeq, stamp, cutoff })
    return events.filter((e) => cutoff === 0 || Date.parse(e.ts) >= cutoff).map((e) => ({ ...e, project }))
  }
}
