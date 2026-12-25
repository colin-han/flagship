import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Attachment, FlagshipEvent, TaskComment } from '../../../shared/types'
import { decodeEvent, encodeEvent, encodeLog, answeredIndex, type Entry, type EntryData, type LogRecord, type SplitLog } from './records'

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

/** 一次写入里的一条：只有事件、只有记录（讨论创建时自带的第一条），或两者合成一条。 */
export interface NewItem {
  event?: NewEvent
  record?: Omit<LogRecord, 'replyTo'> & { replyToNo?: number }
  /** 只有记录时的时间（ISO）；有事件时用写入时间 */
  ts?: string
}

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

const bodyOf = (r: Pick<Row, 'body'>, d: EntryData): string => (d.text !== undefined ? (JSON.parse(d.text) as string) : r.body)

export class TimelineDb {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private cache: FlagshipEvent[] | undefined
  private version = -1
  private readonly intern = new Interner()

  private constructor(readonly path: string) {
    this.db = new (sqlite().DatabaseSync)(path)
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

  insertEntry(e: Entry): void {
    const ok = e.body.isWellFormed()
    const data: EntryData = ok ? e.data : { ...e.data, text: JSON.stringify(e.body) }
    this.sql('INSERT INTO entries (seq, ts, type, kind, author, body, reply_to, cause, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      e.seq, e.ts, e.type, e.kind, e.author, ok ? e.body : e.body.toWellFormed(), e.replyTo ?? null, e.cause ?? null, JSON.stringify(data)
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
        seq++
        const event: FlagshipEvent | undefined = it.event ? { seq, ts: now, ...it.event } : undefined
        if (it.record) {
          if (it.record.object.startsWith('D-')) this.fixLastRaw(it.record.object, it.record.no)
          this.insertEntry(this.toEntry(it.record, seq, event ? now : (it.ts ?? now), event))
        } else if (event) this.insertEntry(encodeEvent(event))
        else throw new Error('空的时间线记录')
        seqs.push(seq)
        if (event) events.push(event)
      }
      if (file) pending = Number(this.sql('INSERT INTO pending_files (path, content) VALUES (?, ?)').run(file.path, file.content).lastInsertRowid)
    })
    this.cache?.push(...events)
    return { events, seqs, ...(pending !== undefined ? { pending } : {}) }
  }

  fileWritten(ids: readonly number[]): void {
    for (const id of ids) this.sql('DELETE FROM pending_files WHERE id = ?').run(id)
  }

  /** 看板文件没写成（磁盘写满等）：撤销刚才那次提交，两边都保持原样。 */
  undo(seqs: readonly number[], pending: number): void {
    this.cache = undefined
    this.tx(() => {
      for (const seq of seqs) this.deleteEntry(seq)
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
    this.cache ??= [...this.readEvents()]
    return this.cache
  }

  *readEvents(): Generator<FlagshipEvent> {
    const files = new Map<number, Attachment[]>()
    for (const a of this.sql('SELECT seq, n, path, mime FROM attachments ORDER BY seq, n').all() as unknown as (Attachment & { seq: number })[]) {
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
    for (let after = 0; ; ) {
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

  /** 讨论记录：给编号只读这一个讨论，不给读全部。 */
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
      const replyTo = r.replyNo ?? d.log?.replyToNo
      return { n: r.no, at: d.log?.at ?? '', author: r.author, body: bodyOf(r, d), ...(replyTo !== undefined ? { replyTo } : {}), ...(d.log?.delivery !== undefined ? { delivery: d.log.delivery } : {}), ...(d.log?.ack ? { ack: true } : {}) }
    })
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
