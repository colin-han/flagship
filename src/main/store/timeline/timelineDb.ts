import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { decideFollowUp, type FollowUpAction } from '../../../shared/followUp'
import type { TimelineCriteria, TimelineCursor, TimelineEntry, TimelineQuery } from '../../../shared/timeline'
import type { Attachment, FlagshipEvent, TaskComment } from '../../../shared/types'
import { decodeEvent, encodeEvent, encodeLog, answeredIndex, type Entry, type EntryData, type LogRecord, type ObjectRole, type SplitLog } from './records'
import { ROUTINE_STATUS_GLOBS } from '../../../shared/routineEvent'

/**
 * 每个项目一个的时间线数据库 `timeline.db`（docs/requirements/unified-timeline.md §5）。
 * **全部 `node:sqlite` 调用都在这个文件里**：它在 Node 里仍是实验功能，以后要换只改这里。
 * 只有 app 主进程写入。接口是同步的：每次都是很小的事务，长操作（迁移）由调用方分批并让出。
 */

// 不写 import：e2e 的用例会引用这里，Playwright 的加载器处理不了 'node:sqlite'
const sqlite = (): typeof import('node:sqlite') => process.getBuiltinModule('node:sqlite')

/** 数据库结构版本（`PRAGMA user_version`）。改表结构时加一，并在 {@link UPGRADES} 里写升级语句。 */
export const TIMELINE_SCHEMA = 1

const SCHEMA = `
CREATE TABLE entries (
  seq INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('message', 'event')),
  kind TEXT NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to INTEGER,
  cause INTEGER,
  data TEXT NOT NULL,
  source_key TEXT UNIQUE
);
CREATE INDEX entries_ts ON entries (ts, seq);
CREATE INDEX entries_reply ON entries (reply_to) WHERE reply_to IS NOT NULL;
CREATE TABLE entry_objects (
  seq INTEGER NOT NULL,
  object TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('mention', 'posted', 'reply', 'origin', 'about')),
  no INTEGER,
  PRIMARY KEY (seq, object)
) WITHOUT ROWID;
CREATE INDEX entry_objects_object ON entry_objects (object, seq);
CREATE UNIQUE INDEX entry_objects_no ON entry_objects (object, no) WHERE no IS NOT NULL;
CREATE TABLE deliveries (
  seq INTEGER NOT NULL,
  session TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'delivered', 'failed')),
  queued_at TEXT,
  delivered_at TEXT,
  note TEXT,
  PRIMARY KEY (seq, session)
) WITHOUT ROWID;
CREATE TABLE attachments (
  seq INTEGER NOT NULL,
  n INTEGER NOT NULL,
  path TEXT NOT NULL,
  mime TEXT NOT NULL,
  PRIMARY KEY (seq, n)
) WITHOUT ROWID;
CREATE VIRTUAL TABLE entries_fts USING fts5(body, content='entries', content_rowid='seq', tokenize='trigram');
CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN INSERT INTO entries_fts (rowid, body) VALUES (new.seq, new.body); END;
CREATE TRIGGER entries_ad AFTER DELETE ON entries BEGIN INSERT INTO entries_fts (entries_fts, rowid, body) VALUES ('delete', old.seq, old.body); END;
CREATE TRIGGER entries_au AFTER UPDATE OF body ON entries BEGIN
  INSERT INTO entries_fts (entries_fts, rowid, body) VALUES ('delete', old.seq, old.body);
  INSERT INTO entries_fts (rowid, body) VALUES (new.seq, new.body);
END;
-- 以下不是时间线内容：迁移状态，以及“数据库已提交、看板文件还没写”的文件（见 commit）
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE pending_files (id INTEGER PRIMARY KEY, path TEXT NOT NULL, content TEXT NOT NULL);
-- 旧事件日志里无法解析的行，原样保留，导出时写回
CREATE TABLE unreadable_lines (line INTEGER PRIMARY KEY, raw BLOB NOT NULL);
`

/** 下标 = 升级前的版本。 */
const UPGRADES: Readonly<Record<number, string>> = {}

export type NewEvent = Omit<FlagshipEvent, 'seq' | 'ts'>

/** 一次写入里的一条：只有事件、只有记录（话题创建时自带的第一条），或两者合成一条。 */
export interface NewItem {
  event?: NewEvent
  record?: Omit<LogRecord, 'replyTo'> & { replyToNo?: number }
  /** 只有记录时的时间（ISO）；有事件时用写入时间 */
  ts?: string
  /** 答复的是哪一条；所属对象随之继承（§3） */
  replyTo?: number
  /** replyTo 是按送达先后推断的 */
  guessed?: true
  /** 由哪一条触发；新建对象据此追溯来源 */
  cause?: number
  /** 事件的 actor 不是会话时，实际是哪个会话做的（如手动运行计划任务） */
  by?: string
  /** 由这条产生的对象：把它的来源（用户请求，没有则是它自己）关联过去 */
  originFor?: readonly string[]
  /** 另外属于哪些对象 */
  objects?: Entry['objects']
  /** 防止重复记录：已有相同标识的记录时整条跳过 */
  sourceKey?: string
  /** 写入时已经知道送到了谁那里 */
  delivered?: readonly { session: string; at: string }[]
}

/** 送达记录的说明：只是交给 triage 分诊，还没到处理它的会话。 */
export const TRIAGE_NOTE = '交给 triage 分诊'

export type DeliveryState = 'queued' | 'delivered' | 'failed'
export interface Delivery {
  seq: number
  session: string
  state: DeliveryState
  queuedAt?: string
  deliveredAt?: string
  note?: string
}

/** 这些事件表示新建了 ref 指的对象。 */
const CREATED_KINDS: ReadonlySet<string> = new Set(['discussion_created', 'task_created', 'scheduler_created', 'monitor_created'])

export interface PendingFile {
  id: number
  /** 相对项目数据目录 */
  path: string
  content: string
}

interface Row {
  seq: number
  ts: string
  kind: string
  author: string
  body: string
  data: string
}

const NO_FILES: Attachment[] = []

/** 重复很多的短字符串共用一份，事件缓存占的内存比逐行新建少得多。 */
class Interner {
  private readonly seen = new Map<string, string>()
  get(s: string): string {
    const hit = this.seen.get(s)
    if (hit !== undefined) return hit
    this.seen.set(s, s)
    return s
  }
}

/** 条目对应的事件类型；合并进讨论记录、留言的，事件类型在 data 里。 */
const EVENT_KIND = "COALESCE(json_extract(e.data, '$.event.kind'), e.kind)"

/** 与 {@link isRoutineSessionEvent} 同一判断；参数依次是 {@link ROUTINE_STATUS_GLOBS}。 */
const ROUTINE = `(${EVENT_KIND} = 'session_started' OR (${EVENT_KIND} = 'session_status' AND
  COALESCE(json_extract(e.data, '$.event.routine'), ${ROUTINE_STATUS_GLOBS.map(() => 'e.body GLOB ?').join(' OR ')})))`

/**
 * o 这一行就是消息「在哪里说的」（与 {@link homeOf} 同一规则）。
 * 提问新建话题时，题目那条记录并进提问卡片（{@link IN_CARD}），不另算一条。
 */
const IN_CARD = `(e.kind = 'question' AND o.no = 1 AND json_extract(e.data, '$.event') IS NULL
  AND EXISTS (SELECT 1 FROM entry_objects c JOIN entries q ON q.seq = c.seq WHERE c.object = o.object AND q.kind = 'question_to_user'))`
const HOME_HERE = `(
  (e.type = 'message' AND o.role IN ('mention', 'posted') AND NOT EXISTS (SELECT 1 FROM entry_objects p WHERE p.seq = o.seq AND p.role IN ('mention', 'posted') AND p.object < o.object)
     AND NOT ${IN_CARD})
  OR (e.type = 'message' AND o.role = 'reply' AND NOT EXISTS (SELECT 1 FROM entry_objects p WHERE p.seq = o.seq AND (p.role IN ('mention', 'posted') OR (p.role = 'reply' AND p.object < o.object))))
  OR (e.kind = 'question_to_user' AND o.role = 'about'))`

/** 消息是在哪个对象里说的：发到那里的；没有时，答复了那里的消息。只是促成了某个对象的不算。 */
export function homeOf(objects: Entry['objects']): string | undefined {
  const min = (roles: readonly ObjectRole[]): string | undefined => objects.filter((o) => roles.includes(o.role)).map((o) => o.object).sort()[0]
  return min(['mention', 'posted']) ?? min(['reply'])
}

function timelineWhere(q: TimelineQuery): { sql: string; params: string[] } {
  const parts = ['1']
  const params: string[] = []
  const marks = (list: readonly string[]): string => list.map(() => '?').join(', ')
  if (q.of !== undefined) {
    const events = q.eventsOf ?? []
    parts.push(`(e.seq IN (SELECT seq FROM entry_objects WHERE object = ?)${events.length > 0 ? ` OR (e.type = 'event' AND e.seq IN (SELECT seq FROM entry_objects WHERE object IN (${marks(events)})))` : ''})`)
    params.push(q.of, ...events)
  }
  const w: TimelineCriteria = q.where ?? {}
  if (w.object !== undefined) {
    parts.push('e.seq IN (SELECT seq FROM entry_objects WHERE object = ?)')
    params.push(w.object)
  }
  if (w.actors && w.actors.length > 0) {
    parts.push(`e.author IN (${marks(w.actors)})`)
    params.push(...w.actors)
  }
  if (w.kinds || w.exceptKinds) {
    const either: string[] = []
    if (w.kinds && w.kinds.length > 0) either.push(`${EVENT_KIND} IN (${marks(w.kinds)})`)
    if (w.exceptKinds) either.push(`${EVENT_KIND} NOT IN (${marks(w.exceptKinds)})`)
    if (either.length > 0) parts.push(`(${either.join(' OR ')})`)
    params.push(...(w.kinds ?? []), ...(w.exceptKinds ?? []))
  }
  // 主时间线在读取时就排除例行状态变化（TK-635），否则一页里可能只剩几条；详情面板不受影响
  if (q.of === undefined && !w.routine) {
    parts.push(`NOT ${ROUTINE}`)
    params.push(...ROUTINE_STATUS_GLOBS)
  }
  return { sql: parts.join(' AND '), params }
}

const bodyOf = (r: Pick<Row, 'body'>, d: EntryData): string => (d.text !== undefined ? (JSON.parse(d.text) as string) : r.body)

export class TimelineDb {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private cache: FlagshipEvent[] | undefined
  private version = -1
  private readonly intern = new Interner()

  private constructor(
    readonly path: string,
    options: { readOnly?: boolean } = {}
  ) {
    this.db = new (sqlite().DatabaseSync)(path, options)
  }

  /** 只读打开（`flagship events`）：不建库、不升级，只能用读取事件的接口。用完尽快关闭。 */
  static openReadOnly(path: string): TimelineDb {
    const t = new TimelineDb(path, { readOnly: true })
    try {
      t.db.exec('PRAGMA busy_timeout = 2000')
      const v = Number((t.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      if (v !== TIMELINE_SCHEMA) throw new Error(v > TIMELINE_SCHEMA ? `由更新版本的 Flagship 写入（结构版本 ${v}）` : '不是当前版本的时间线数据库，先用 Flagship 打开一次项目')
      return t
    } catch (e) {
      t.close()
      throw e
    }
  }

  /** 把 WAL 全部并入主文件。别的进程（命令行）还连着时，关闭连接不会自动做这一步。 */
  checkpoint(): void {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  /** 新建（迁移用的临时库）：不用 WAL，关闭后只有一个文件，可以直接改名启用。 */
  static create(path: string): TimelineDb {
    const t = new TimelineDb(path)
    try {
      t.db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; BEGIN; ${SCHEMA} PRAGMA user_version = ${TIMELINE_SCHEMA}; COMMIT;`)
      return t
    } catch (e) {
      t.close()
      throw e
    }
  }

  static open(path: string): TimelineDb {
    const t = new TimelineDb(path)
    try {
      t.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA cache_size = -1024')
      let v = Number((t.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      if (v > TIMELINE_SCHEMA) throw new Error(`由更新版本的 Flagship 写入（结构版本 ${v}，当前支持到 ${TIMELINE_SCHEMA}），请升级后再打开`)
      if (v < 1) throw new Error('不是有效的时间线数据库')
      for (; v < TIMELINE_SCHEMA; v++) t.tx(() => t.db.exec(`${UPGRADES[v] ?? ''}; PRAGMA user_version = ${v + 1}`))
      return t
    } catch (e) {
      t.close()
      throw e
    }
  }

  close(): void {
    this.statements.clear()
    if (this.db.isOpen) this.db.close()
  }

  private sql(text: string): StatementSync {
    let s = this.statements.get(text)
    if (!s) {
      s = this.db.prepare(text)
      this.statements.set(text, s)
    }
    return s
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      this.cache = undefined
      throw e
    }
  }

  /** 完整性检查；没问题返回 undefined。 */
  integrityProblem(): string | undefined {
    const rows = this.db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]
    const bad = rows.map((r) => r.integrity_check).filter((x) => x !== 'ok')
    return bad.length > 0 ? bad.slice(0, 3).join('；') : undefined
  }

  getMeta(key: string): string | undefined {
    return (this.sql('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value
  }

  setMeta(key: string, value: string): void {
    this.sql('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  // ---------- 写入 ----------

  insertEntry(e: Entry, sourceKey?: string): void {
    const ok = e.body.isWellFormed()
    const data: EntryData = ok ? e.data : { ...e.data, text: JSON.stringify(e.body) }
    this.sql('INSERT INTO entries (seq, ts, type, kind, author, body, reply_to, cause, data, source_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      e.seq, e.ts, e.type, e.kind, e.author, ok ? e.body : e.body.toWellFormed(), e.replyTo ?? null, e.cause ?? null, JSON.stringify(data), sourceKey ?? null
    )
    for (const o of e.objects) this.sql('INSERT INTO entry_objects (seq, object, role, no) VALUES (?, ?, ?, ?)').run(e.seq, o.object, o.role, o.no ?? null)
    for (const a of e.attachments) this.sql('INSERT INTO attachments (seq, n, path, mime) VALUES (?, ?, ?, ?)').run(e.seq, a.n, a.path, a.mime)
  }

  addUnreadableLine(line: number, raw: Uint8Array): void {
    this.sql('INSERT INTO unreadable_lines (line, raw) VALUES (?, ?)').run(line, raw)
  }

  maxSeq(): number {
    return (this.sql('SELECT COALESCE(MAX(seq), 0) AS n FROM entries').get() as { n: number }).n
  }

  // ---------- 归属与来源（§3） ----------

  objectsOf(seq: number): Entry['objects'] {
    const rows = this.sql('SELECT object, role, no FROM entry_objects WHERE seq = ? ORDER BY object').all(seq) as unknown as { object: string; role: ObjectRole; no: number | null }[]
    return rows.map((r) => ({ object: r.object, role: r.role, ...(r.no !== null ? { no: r.no } : {}) }))
  }

  /** 已经属于该对象的保持原来的原因。 */
  private own(seq: number, object: string, role: ObjectRole): void {
    this.sql('INSERT OR IGNORE INTO entry_objects (seq, object, role) VALUES (?, ?, ?)').run(seq, object, role)
  }

  hasEntry(seq: number): boolean {
    return this.kindOf(seq) !== undefined
  }

  /** 沿触发关系向上找到最近的用户消息；没有用户消息时返回最早能追到的那条。编号不存在返回 undefined。 */
  originOf(seq: number): number | undefined {
    const seen = new Set<number>()
    let last: number | undefined
    for (let cur: number | undefined = seq; cur !== undefined && !seen.has(cur); ) {
      const r = this.sql('SELECT type, author, reply_to, cause FROM entries WHERE seq = ?').get(cur) as { type: string; author: string; reply_to: number | null; cause: number | null } | undefined
      if (!r) break
      seen.add(cur)
      last = cur
      if (r.type === 'message' && r.author === 'user') break
      cur = r.cause ?? r.reply_to ?? undefined
    }
    return last
  }

  /** 新写入的一条：答复继承所属对象；新建了对象时，把用户请求和已有的答复算作它的来源。 */
  private link(e: Entry): void {
    if (e.type === 'message' && e.replyTo !== undefined && e.author !== 'user') {
      for (const o of this.objectsOf(e.replyTo)) this.own(e.seq, o.object, o.role === 'origin' ? 'origin' : 'reply')
    }
    const created = CREATED_KINDS.has(e.kind) ? e.objects.find((o) => o.role === 'about') : undefined
    if (created && e.cause !== undefined) this.adopt(created.object, e.cause)
  }

  /** 从 from 向上找到来源，连同对它的答复一起关联到新对象。 */
  private adopt(object: string, from: number): void {
    const origin = this.originOf(from)
    if (origin === undefined) return
    this.own(origin, object, 'origin')
    for (const r of this.sql("SELECT seq FROM entries WHERE reply_to = ? AND type = 'message' AND author <> 'user'").all(origin) as { seq: number }[]) this.own(r.seq, object, 'origin')
  }

  brief(seq: number): { type: string; kind: string; author: string; body: string } | undefined {
    return this.sql('SELECT type, kind, author, body FROM entries WHERE seq = ?').get(seq) as { type: string; kind: string; author: string; body: string } | undefined
  }

  // ---------- 送达（§5 ③） ----------

  /** 排队或失败不会覆盖已经送达的记录。用户消息刚送达时返回更新后的事件，供推给界面。 */
  recordDelivery(d: Omit<Delivery, 'queuedAt' | 'deliveredAt'> & { at: string }): FlagshipEvent | undefined {
    if (!this.hasEntry(d.seq)) return undefined
    const done = d.state === 'delivered'
    this.sql(
      `INSERT INTO deliveries (seq, session, state, queued_at, delivered_at, note) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (seq, session) DO UPDATE SET state = excluded.state, delivered_at = excluded.delivered_at, note = COALESCE(excluded.note, note)
       WHERE deliveries.state <> 'delivered'`
    ).run(d.seq, d.session, d.state, d.at, done ? d.at : null, d.note ?? null)
    const i = done ? (this.cache?.findLastIndex((e) => e.seq === d.seq) ?? -1) : -1
    const old = this.cache?.[i]
    if (!old || !this.cache) return undefined
    const e = this.withLinks(old)
    if ((e.deliveredTo?.length ?? 0) <= (old.deliveredTo?.length ?? 0)) return undefined
    this.cache[i] = e
    return e
  }

  /** 事件加上送达记录和答复关系（见 FlagshipEvent.deliveredTo / answers），只用于读取。给编号只查这一条。 */
  private readLinks(seq?: number): (e: FlagshipEvent) => FlagshipEvent {
    const only = seq ?? null
    const delivered = new Map<number, NonNullable<FlagshipEvent['deliveredTo']>>()
    for (const r of this.sql(
      `SELECT d.seq, d.session, d.delivered_at AS at, d.note FROM deliveries d JOIN entries e ON e.seq = d.seq
       WHERE (? IS NULL OR d.seq = ?) AND d.state = 'delivered' AND d.note IS NOT ? AND e.author = 'user' ORDER BY d.seq, d.delivered_at`
    ).all(only, only, TRIAGE_NOTE) as unknown as { seq: number; session: string; at: string; note: string | null }[]) {
      delivered.set(r.seq, [...(delivered.get(r.seq) ?? []), { session: r.session, at: r.at, ...(r.note !== null ? { note: r.note } : {}) }])
    }
    const answers = new Map<number, NonNullable<FlagshipEvent['answers']>>()
    for (const r of this.sql(
      `SELECT seq, reply_to, instr(data, '"guessed":true') AS guessed FROM entries WHERE (? IS NULL OR seq = ?) AND reply_to IS NOT NULL AND type = 'message' AND author <> 'user'`
    ).all(only, only) as unknown as { seq: number; reply_to: number; guessed: number }[]) {
      answers.set(r.seq, { seq: r.reply_to, ...(r.guessed > 0 ? { guessed: true } : {}) })
    }
    return (e) => {
      const to = delivered.get(e.seq)
      const answer = e.inputSeq === undefined ? answers.get(e.seq) : undefined
      return to || answer ? { ...e, ...(to ? { deliveredTo: to } : {}), ...(answer ? { answers: answer } : {}) } : e
    }
  }

  private withLinks(e: FlagshipEvent): FlagshipEvent {
    return this.readLinks(e.seq)(e)
  }

  deliveries(seq?: number): Delivery[] {
    const rows = this.sql('SELECT seq, session, state, queued_at, delivered_at, note FROM deliveries WHERE ? IS NULL OR seq = ? ORDER BY seq, session').all(seq ?? null, seq ?? null) as unknown as { seq: number; session: string; state: DeliveryState; queued_at: string | null; delivered_at: string | null; note: string | null }[]
    return rows.map((r) => ({ seq: r.seq, session: r.session, state: r.state, ...(r.queued_at !== null ? { queuedAt: r.queued_at } : {}), ...(r.delivered_at !== null ? { deliveredAt: r.delivered_at } : {}), ...(r.note !== null ? { note: r.note } : {}) }))
  }

  /**
   * 某会话在 at 这一刻正在处理哪些条：最近一次送达所在的那一轮里，送达它的全部。一轮从会话闲下来之后的第一次送达开始。
   * 其中有对不上记录的 app 通知时多一个 undefined。
   */
  candidatesOf(session: string, at: string): (number | undefined)[] {
    const others = this.times(`turn:${session}`).filter((t) => t <= at)
    const last = (this.sql("SELECT MAX(delivered_at) AS at FROM deliveries WHERE session = ? AND state = 'delivered' AND delivered_at <= ?").get(session, at) as { at: string | null }).at
    const latest = [last ?? '', others.at(-1) ?? ''].sort().at(-1) as string
    if (latest === '') return []
    const start = this.times(`idle:${session}`).filter((t) => t < latest).at(-1) ?? ''
    const rows = this.sql("SELECT seq FROM deliveries WHERE session = ? AND state = 'delivered' AND delivered_at > ? AND delivered_at <= ? ORDER BY delivered_at, seq").all(session, start, at) as { seq: number }[]
    return [...rows.map((r) => r.seq), ...(others.some((t) => t > start) ? [undefined] : [])]
  }

  private times(key: string): string[] {
    const v = this.getMeta(key)
    return v === undefined ? [] : v.split(',')
  }

  /** 只留最近几次：读会话记录最多晚半分钟，用不到更早的。 */
  private addTime(key: string, at: string): void {
    this.setMeta(key, [...this.times(key), at].sort().slice(-20).join(','))
  }

  /** 会话收到了一条不在时间线里的通知。 */
  noteOtherTurn(session: string, at: string): void {
    this.addTime(`turn:${session}`, at)
  }

  /** 会话做完了一轮，闲下来了。 */
  noteIdle(session: string, at: string): void {
    this.addTime(`idle:${session}`, at)
  }

  /** 与某个对象有关的最近一条。 */
  latestAbout(object: string): number | undefined {
    return (this.sql('SELECT MAX(seq) AS seq FROM entry_objects WHERE object = ?').get(object) as { seq: number | null }).seq ?? undefined
  }

  hasSource(key: string): boolean {
    return this.sql('SELECT 1 FROM entries WHERE source_key = ?').get(key) !== undefined
  }

  private seqOfNo(object: string, no: number): number | undefined {
    return (this.sql('SELECT seq FROM entry_objects WHERE object = ? AND no = ?').get(object, no) as { seq: number } | undefined)?.seq
  }

  private kindOf(seq: number): string | undefined {
    return (this.sql('SELECT kind FROM entries WHERE seq = ?').get(seq) as { kind: string } | undefined)?.kind
  }

  /** 讨论记录原来的最后一条如果保存了原文，后面要接新的一条：结尾空白改成条目之间的写法（与以前直接追加到文件一致）。 */
  private fixLastRaw(object: string, no: number): void {
    const prev = this.sql('SELECT e.seq, e.data FROM entry_objects o JOIN entries e ON e.seq = o.seq WHERE o.object = ? AND o.no = ?').get(object, no - 1) as Pick<Row, 'seq' | 'data'> | undefined
    if (!prev) return
    const d = JSON.parse(prev.data) as EntryData
    if (d.log?.raw === undefined) return
    d.log.raw = `${d.log.raw.trimEnd()}\n\n`
    this.sql('UPDATE entries SET data = ? WHERE seq = ?').run(JSON.stringify(d), prev.seq)
  }

  /** 记录 → 库里的一条；题目、被回复的留言按序号找到编号。 */
  toEntry(r: NonNullable<NewItem['record']>, seq: number, ts: string, event?: FlagshipEvent): Entry {
    const { replyToNo, ...rec } = r
    const question = rec.object.startsWith('D-') ? answeredIndex(rec.body) : undefined
    const target = replyToNo ?? (question === undefined ? undefined : question + 1)
    const found = target === undefined || target >= rec.no ? undefined : this.seqOfNo(rec.object, target)
    // 答复只指向确实是题目的那条，拿不准就留空
    const replyTo = found !== undefined && replyToNo === undefined && this.kindOf(found) !== 'question' ? undefined : found
    const log = replyToNo !== undefined && replyTo === undefined ? { ...rec.log, replyToNo } : rec.log
    return encodeLog({ ...rec, log, ...(replyTo !== undefined ? { replyTo } : {}) }, seq, ts, event)
  }

  /**
   * 写入一批记录，连同要一起更新的看板文件：文件内容先随同一个事务存进 `pending_files`，提交后再由调用方写到磁盘、
   * 用 {@link fileWritten} 清掉。提交之后任何时刻退出，下次打开时补写文件，不会只写了一半。
   */
  commit(items: readonly NewItem[], file?: Omit<PendingFile, 'id'>): { events: FlagshipEvent[]; seqs: number[]; pending?: number } {
    this.refresh()
    const events: FlagshipEvent[] = []
    const seqs: number[] = []
    let pending: number | undefined
    this.tx(() => {
      let seq = this.maxSeq()
      const now = new Date().toISOString()
      for (const it of items) {
        if (it.sourceKey !== undefined && this.hasSource(it.sourceKey)) continue
        seq++
        const event: FlagshipEvent | undefined = it.event ? { seq, ts: now, ...it.event } : undefined
        if (it.record) {
          if (it.record.object.startsWith('D-')) this.fixLastRaw(it.record.object, it.record.no)
          this.add(this.toEntry(it.record, seq, event ? now : (it.ts ?? now), event), it)
        } else if (event) this.add(encodeEvent(event), it)
        else throw new Error('空的时间线记录')
        seqs.push(seq)
        if (event) events.push(event)
      }
      if (file) pending = Number(this.sql('INSERT INTO pending_files (path, content) VALUES (?, ?)').run(file.path, file.content).lastInsertRowid)
    })
    const linked = events.map((e) => this.withLinks(e))
    this.cache?.push(...linked)
    return { events: linked, seqs, ...(pending !== undefined ? { pending } : {}) }
  }

  private add(e: Entry, it: NewItem): void {
    const known = (n: number | undefined): number | undefined => (n !== undefined && n < e.seq && this.hasEntry(n) ? n : undefined)
    const replyTo = known(it.replyTo) ?? e.replyTo
    const cause = known(it.cause) ?? e.cause
    const given = it.objects ?? []
    const objects = [...e.objects.filter((o) => !given.some((x) => x.object === o.object)), ...given]
    const full: Entry = { ...e, objects, ...(replyTo !== undefined ? { replyTo } : {}), ...(cause !== undefined ? { cause } : {}) }
    if (full.cause === full.replyTo) delete full.cause
    if (it.guessed && replyTo !== undefined && replyTo === it.replyTo) full.data = { ...full.data, guessed: true }
    this.insertEntry(full, it.sourceKey)
    this.link(full)
    for (const o of it.originFor ?? []) this.adopt(o, e.seq)
    for (const d of it.delivered ?? []) this.recordDelivery({ seq: e.seq, session: d.session, state: 'delivered', at: d.at })
  }

  fileWritten(ids: readonly number[]): void {
    for (const id of ids) this.sql('DELETE FROM pending_files WHERE id = ?').run(id)
  }

  /** 看板文件没写成（磁盘写满等）：撤销刚才那次提交，两边都保持原样。 */
  undo(seqs: readonly number[], pending: number): void {
    this.cache = undefined
    this.tx(() => {
      for (const seq of seqs) {
        // 对象没建成，编号会给下一个用：用户请求上的来源标记也要去掉
        if (CREATED_KINDS.has(this.kindOf(seq) ?? '')) for (const o of this.objectsOf(seq)) this.sql("DELETE FROM entry_objects WHERE object = ? AND role = 'origin'").run(o.object)
        this.deleteEntry(seq)
      }
      this.fileWritten([pending])
    })
  }

  pendingFiles(): PendingFile[] {
    return this.sql('SELECT id, path, content FROM pending_files ORDER BY id').all() as unknown as PendingFile[]
  }

  private deleteEntry(seq: number): void {
    for (const t of ['entry_objects', 'attachments', 'deliveries', 'entries']) this.sql(`DELETE FROM ${t} WHERE seq = ?`).run(seq)
  }

  /** 整体替换一个对象的记录（只给看板存储接口的整体覆盖用）：原来合成一条的事件退回普通事件。 */
  dropRecords(object: string): void {
    const rows = this.sql('SELECT e.seq, e.ts, e.kind, e.author, e.body, e.data FROM entry_objects o JOIN entries e ON e.seq = o.seq WHERE o.object = ? AND o.no IS NOT NULL').all(object) as unknown as Row[]
    for (const r of rows) {
      const event = decodeEvent({ ...r, data: JSON.parse(r.data) as EntryData, attachments: [] })
      this.deleteEntry(r.seq)
      if (event) this.insertEntry(encodeEvent(event))
    }
  }

  /** 「接着上一条说」的标记（TK-609）；改了标记时带上更新后的事件，供推给界面。 */
  setFollowUp(seq: number, action: FollowUpAction): { note: string; event?: FlagshipEvent } {
    const d = decideFollowUp(this.events(), seq, action)
    if (d.of === undefined) return { note: d.note }
    const data = JSON.parse((this.sql('SELECT data FROM entries WHERE seq = ?').get(seq) as { data: string }).data) as EntryData
    const marks = { ...(d.of !== null ? { followUpOf: d.of } : {}), ...(d.block ? { followUpBlocked: true as const } : {}) }
    const stored: Record<string, unknown> = { ...data.event }
    delete stored.followUpOf
    this.sql('UPDATE entries SET data = ? WHERE seq = ?').run(JSON.stringify({ ...data, event: { ...stored, ...marks } }), seq)
    const cache = this.cache as FlagshipEvent[]
    const i = cache.findIndex((e) => e.seq === seq)
    const event: FlagshipEvent = { ...(cache[i] as FlagshipEvent) }
    delete event.followUpOf
    cache[i] = Object.assign(event, marks)
    return { note: d.note, event }
  }

  setDelivery(object: string, no: number, delivery: string): void {
    const seq = this.seqOfNo(object, no)
    if (seq === undefined) return
    const d = JSON.parse((this.sql('SELECT data FROM entries WHERE seq = ?').get(seq) as { data: string }).data) as EntryData
    if (d.log) d.log.delivery = delivery
    this.sql('UPDATE entries SET data = ? WHERE seq = ?').run(JSON.stringify(d), seq)
  }

  // ---------- 读取 ----------

  /** 别的连接改过数据库（只有测试和导出工具会）时丢掉缓存。 */
  private refresh(): void {
    const v = (this.sql('PRAGMA data_version').get() as { data_version: number }).data_version
    if (v !== this.version) this.cache = undefined
    this.version = v
  }

  /** 全部事件，按编号升序；返回的是内部缓存，调用方不能改。 */
  events(): readonly FlagshipEvent[] {
    this.refresh()
    this.cache ??= Array.from(this.readEvents(), this.readLinks())
    return this.cache
  }

  *readEvents(afterSeq = 0): Generator<FlagshipEvent> {
    const files = new Map<number, Attachment[]>()
    for (const a of this.sql('SELECT seq, n, path, mime FROM attachments WHERE seq > ? ORDER BY seq, n').all(afterSeq) as unknown as (Attachment & { seq: number })[]) {
      const { seq, ...rest } = a
      files.set(seq, [...(files.get(seq) ?? []), { ...rest }])
    }
    const it = (s: string): string => this.intern.get(s)
    // data 大多只有一个 ref，重复很多：相同的只解析一次。带嵌套内容的不共用，免得不同事件指向同一个对象
    const parsed = new Map<string, EntryData>()
    const parse = (text: string): EntryData => {
      const hit = parsed.get(text)
      if (hit) return hit
      const d = JSON.parse(text) as EntryData
      if (typeof d.event?.ref === 'string') d.event.ref = it(d.event.ref)
      if (text.length < 100 && text.lastIndexOf('{') <= 9 && !text.includes('[')) parsed.set(text, d)
      return d
    }
    const page = this.sql('SELECT seq, ts, kind, author, body, data FROM entries WHERE seq > ? ORDER BY seq LIMIT 4000')
    page.setReturnArrays(true)
    for (let after = afterSeq; ; ) {
      const rows = page.all(after) as unknown as [number, string, string, string, string, string][]
      for (const [seq, ts, kind, author, body, text] of rows) {
        const data = parse(text)
        const e = decodeEvent({ seq, ts, kind: it(kind), author: it(author), body: bodyOf({ body }, data), data, attachments: files.get(seq) ?? NO_FILES })
        if (e) yield e
      }
      if (rows.length < 4000) return
      after = rows[rows.length - 1]?.[0] ?? after
    }
  }

  private logRows(where: string, param: string): Array<Row & { object: string; no: number; replyNo: number | null }> {
    return this.sql(
      `SELECT o.object, o.no, e.seq, e.ts, e.kind, e.author, e.body, e.data, r.no AS replyNo FROM entry_objects o JOIN entries e ON e.seq = o.seq
       LEFT JOIN entry_objects r ON r.seq = e.reply_to AND r.object = o.object WHERE ${where} AND o.no IS NOT NULL ORDER BY o.object, o.no`
    ).all(param) as unknown as Array<Row & { object: string; no: number; replyNo: number | null }>
  }

  private static group<T>(rows: readonly { object: string }[], one: (r: never) => T): Map<string, T[]> {
    const out = new Map<string, T[]>()
    for (const r of rows) {
      const list = out.get(r.object)
      if (list) list.push(one(r as never))
      else out.set(r.object, [one(r as never)])
    }
    return out
  }

  /** 讨论记录：给编号只读这一个话题，不给读全部。 */
  discussionLogs(id?: string): Map<string, SplitLog['entries']> {
    return TimelineDb.group(this.logRows(id === undefined ? 'o.object GLOB ?' : 'o.object = ?', id ?? 'D-*'), (r: Row) => {
      const d = JSON.parse(r.data) as EntryData
      return { at: d.log?.at ?? '', author: r.author, body: bodyOf(r, d), ...(d.log?.raw !== undefined ? { raw: d.log.raw } : {}), ...(d.log?.lead !== undefined ? { lead: d.log.lead } : {}) }
    })
  }

  /** 任务留言：给编号只读这一个任务，不给读全部。 */
  taskComments(id?: string): Map<string, TaskComment[]> {
    return TimelineDb.group(this.logRows(id === undefined ? 'o.object GLOB ?' : 'o.object = ?', id ?? 'TK-*'), (r: Row & { no: number; replyNo: number | null }): TaskComment => {
      const d = JSON.parse(r.data) as EntryData
      // 推断的答复关系不算「已回复」：要 agent 明确指明
      const replyTo = d.guessed ? undefined : (r.replyNo ?? d.log?.replyToNo)
      return { n: r.no, at: d.log?.at ?? '', author: r.author, body: bodyOf(r, d), ...(replyTo !== undefined ? { replyTo } : {}), ...(d.log?.delivery !== undefined ? { delivery: d.log.delivery } : {}), ...(d.log?.ack ? { ack: true } : {}) }
    })
  }

  /**
   * 属于该对象、但不在它自己的讨论记录或留言里的消息：在别处的答复、促成它的对话、发给计划任务和 Monitor 的话。按时间先后。
   * 用户从主入口发到话题、任务里的话在记录里已有一份，不重复列出。
   */
  relatedMessages(object: string): { seq: number; ts: string; author: string; body: string; role: ObjectRole }[] {
    const rows = this.sql(
      `SELECT e.seq, e.ts, e.author, e.body, e.data, o.role FROM entry_objects o JOIN entries e ON e.seq = o.seq
       WHERE o.object = ? AND o.no IS NULL AND e.type = 'message'
         AND NOT (e.author = 'user' AND o.role IN ('posted', 'mention') AND (o.object GLOB 'D-*' OR o.object GLOB 'TK-*')) ORDER BY e.ts, e.seq`
    ).all(object) as unknown as (Row & { role: ObjectRole })[]
    return rows.map((r) => ({ seq: r.seq, ts: r.ts, author: r.author, body: bodyOf(r, JSON.parse(r.data) as EntryData), role: r.role }))
  }

  // ---------- 界面按需读取（§12） ----------

  /**
   * 符合条件的一段，从 before 往前最多 limit 条，按时间升序。给 from 则一直读到它为止，不限条数。
   */
  slice(q: TimelineQuery, before: TimelineCursor | undefined, limit: number, from?: TimelineCursor): number[] {
    const { sql, params } = timelineWhere(q)
    const range: string[] = []
    const args: (string | number)[] = []
    if (before) {
      range.push('(e.ts, e.seq) < (?, ?)')
      args.push(before.ts, before.seq)
    }
    if (from) {
      range.push('(e.ts, e.seq) >= (?, ?)')
      args.push(from.ts, from.seq)
    }
    const rows = this.db.prepare(`SELECT e.seq FROM entries e WHERE ${[sql, ...range].join(' AND ')} ORDER BY e.ts DESC, e.seq DESC${from ? '' : ' LIMIT ?'}`).all(...params, ...args, ...(from ? [] : [limit])) as { seq: number }[]
    return rows.map((r) => r.seq).reverse()
  }

  /** 某个编号之后新增的，按编号升序。 */
  newer(q: TimelineQuery, after: number, limit: number): number[] {
    const { sql, params } = timelineWhere(q)
    return (this.db.prepare(`SELECT e.seq FROM entries e WHERE ${sql} AND e.seq > ? ORDER BY e.seq LIMIT ?`).all(...params, after, limit) as { seq: number }[]).map((r) => r.seq)
  }

  cursorOf(seq: number): TimelineCursor | undefined {
    const r = this.sql('SELECT ts, seq FROM entries WHERE seq = ?').get(seq) as { ts: string; seq: number } | undefined
    return r && { ts: r.ts, seq: r.seq }
  }

  /** 在某个对象里说的消息（{@link homeOf}），按时间升序：before 之前的最多 limit 条，或从 from 起的全部。 */
  homeMessages(q: TimelineQuery, object: string, before: TimelineCursor | undefined, limit: number, from?: TimelineCursor): number[] {
    const { sql, params } = timelineWhere(q)
    const rows = this.sql(
      `SELECT e.seq FROM entry_objects o JOIN entries e ON e.seq = o.seq WHERE ${sql} AND o.object = ? AND ${HOME_HERE}
         AND (? IS NULL OR (e.ts, e.seq) < (?, ?)) AND (? IS NULL OR (e.ts, e.seq) >= (?, ?)) ORDER BY e.ts DESC, e.seq DESC LIMIT ?`
    ).all(...params, object, before?.ts ?? null, before?.ts ?? '', before?.seq ?? 0, from?.ts ?? null, from?.ts ?? '', from?.seq ?? 0, limit) as { seq: number }[]
    return rows.map((r) => r.seq).reverse()
  }

  homeCount(q: TimelineQuery, object: string): number {
    const { sql, params } = timelineWhere(q)
    return (this.sql(`SELECT COUNT(*) AS n FROM entry_objects o JOIN entries e ON e.seq = o.seq WHERE ${sql} AND o.object = ? AND ${HOME_HERE}`).get(...params, object) as { n: number }).n
  }

  /** 促成了该对象的消息。 */
  originsOf(object: string): number[] {
    return (this.sql("SELECT seq FROM entry_objects WHERE object = ? AND role = 'origin'").all(object) as { seq: number }[]).map((r) => r.seq)
  }

  /** 沿引用、答复和「接着上一条说」连在一起的对话：往上到最早那条，往下到全部答复。只跟不属于任何对象的消息。 */
  conversationOf(seqs: readonly number[], max = 300): number[] {
    const seen = new Set<number>()
    const todo = [...seqs]
    const previous = new Map<number, number>()
    const next = new Map<number, number[]>()
    for (const e of this.events()) {
      if (e.followUpOf === undefined) continue
      previous.set(e.seq, e.followUpOf)
      next.set(e.followUpOf, [...(next.get(e.followUpOf) ?? []), e.seq])
    }
    for (let seq = todo.pop(); seq !== undefined && seen.size < max; seq = todo.pop()) {
      if (seen.has(seq)) continue
      const r = this.sql('SELECT type, reply_to AS up FROM entries WHERE seq = ?').get(seq) as { type: string; up: number | null } | undefined
      if (!r || r.type !== 'message' || homeOf(this.objectsOf(seq)) !== undefined) continue
      seen.add(seq)
      const up = r.up ?? previous.get(seq)
      if (up !== undefined) todo.push(up)
      todo.push(...(next.get(seq) ?? []))
      for (const d of this.sql('SELECT seq FROM entries WHERE reply_to = ?').all(seq) as { seq: number }[]) todo.push(d.seq)
    }
    return [...seen]
  }

  /** 按编号取整条，按时间升序。 */
  timelineEntries(seqs: Iterable<number>): TimelineEntry[] {
    const out: TimelineEntry[] = []
    for (const seq of new Set(seqs)) {
      const r = this.sql('SELECT seq, ts, type, kind, author, body, data FROM entries WHERE seq = ?').get(seq) as (Row & { type: string }) | undefined
      if (r) out.push(this.timelineEntry(r))
    }
    return out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq))
  }

  private timelineEntry(r: Row & { type: string }): TimelineEntry {
    const data = JSON.parse(r.data) as EntryData
    const body = bodyOf(r, data)
    const objects = this.objectsOf(r.seq)
    const record = objects.find((o) => o.no !== undefined)
    const attachments = this.sql('SELECT n, path, mime FROM attachments WHERE seq = ? ORDER BY n').all(r.seq) as unknown as Attachment[]
    const event = decodeEvent({ ...r, body, data, attachments: attachments.map((a) => ({ ...a })) })
    const base: FlagshipEvent = event
      ? this.withLinks(event)
      : { seq: r.seq, ts: r.ts, actor: r.author, kind: record?.object.startsWith('TK-') ? 'task_commented' : 'discussion_replied', ...(record ? { ref: record.object } : {}), text: body }
    // 提问卡片也放进它那个话题的组
    const inCard = r.kind === 'question' && this.sql(`SELECT 1 FROM entry_objects o JOIN entries e ON e.seq = o.seq WHERE o.seq = ? AND ${IN_CARD}`).get(r.seq) !== undefined
    const home = r.type === 'message' ? homeOf(objects) : r.kind === 'question_to_user' ? objects.find((o) => o.role === 'about')?.object : undefined
    return {
      ...base,
      ...(r.type === 'message' ? { message: true } : {}),
      // 从主入口发来的，附件单独显示，不用拼好图片链接的那份正文
      ...(record && base.kind !== 'user_input' ? { body } : {}),
      ...(objects.length > 0 ? { objects } : {}),
      ...(home !== undefined ? { home } : {}),
      ...(inCard ? { inCard: true } : {}),
      ...(r.kind === 'topic_updated' ? { topicUpdate: true } : {}),
      ...(data.log?.delivery !== undefined ? { delivery: data.log.delivery } : {})
    }
  }

  /** 搜索：全部词都命中正文，或就是所属对象的编号。按时间升序。 */
  searchTimeline(q: TimelineQuery, terms: readonly string[], max = 2000): number[] {
    if (terms.length === 0) return []
    const { sql, params } = timelineWhere(q)
    const conds: string[] = []
    const args: string[] = []
    for (const t of terms) {
      const hit = [...t].length >= 3 ? 'e.seq IN (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?)' : 'instr(lower(e.body), ?) > 0'
      conds.push(`(${hit} OR e.seq IN (SELECT seq FROM entry_objects WHERE object = ?))`)
      args.push([...t].length >= 3 ? `"${t.replaceAll('"', '""')}"` : t.toLowerCase(), t.toUpperCase())
    }
    const rows = this.db.prepare(`SELECT e.seq FROM entries e WHERE ${[sql, ...conds].join(' AND ')} ORDER BY e.ts DESC, e.seq DESC LIMIT ?`).all(...params, ...args, max) as { seq: number }[]
    return rows.map((r) => r.seq).reverse()
  }

  recordCount(id: string): number {
    return (this.sql('SELECT COUNT(*) AS n FROM entry_objects WHERE object = ? AND no IS NOT NULL').get(id) as { n: number }).n
  }

  unreadableLines(): { line: number; raw: Uint8Array }[] {
    return this.sql('SELECT line, raw FROM unreadable_lines ORDER BY line').all() as unknown as { line: number; raw: Uint8Array }[]
  }

  /** 全文搜索（不少于 3 个字）：返回命中的编号，新的在前。 */
  search(text: string, limit = 50): number[] {
    if ([...text].length < 3) return []
    return (this.sql('SELECT rowid AS seq FROM entries_fts WHERE entries_fts MATCH ? ORDER BY rowid DESC LIMIT ?').all(`"${text.replaceAll('"', '""')}"`, limit) as { seq: number }[]).map((r) => r.seq)
  }
}
