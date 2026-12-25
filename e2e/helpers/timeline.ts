import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync as Database } from 'node:sqlite'

// Playwright 的加载器处理不了 import 'node:sqlite'
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')

/** 直接读写项目的消息数据库（TK-559）：用例用它准备事件、核对落盘内容。app 会发现外部改动并重新读取。 */
const open = (projectDir: string): Database => {
  const db = new DatabaseSync(join(projectDir, 'timeline.db'))
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

interface SeedEvent {
  seq: number
  ts: string
  actor: string
  kind: string
  text: string
}

/** 与 app 的写入一致：这几类是沟通消息，其余是进展 */
const MESSAGE_KINDS = new Set(['user_input', 'message_to_user', 'post_to_user'])

/** 追加事件；replace = 先清空已有内容。 */
export function seedEvents(projectDir: string, events: readonly SeedEvent[], opts: { replace?: boolean } = {}): void {
  const db = open(projectDir)
  try {
    db.exec('BEGIN IMMEDIATE')
    if (opts.replace) db.exec('DELETE FROM entry_objects; DELETE FROM attachments; DELETE FROM entries')
    const insert = db.prepare("INSERT INTO entries (seq, ts, type, kind, author, body, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    for (const { seq, ts, actor, kind, text, ...rest } of events) insert.run(seq, ts, MESSAGE_KINDS.has(kind) ? 'message' : 'event', kind, actor, text, JSON.stringify({ event: rest }))
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

/** 全部记录的正文，按编号顺序；还没有数据库时返回空串。 */
export function readTimeline(projectDir: string): string {
  if (!existsSync(join(projectDir, 'timeline.db'))) return ''
  const db = open(projectDir)
  try {
    return db.prepare('SELECT body FROM entries ORDER BY seq').all().map((r) => String(r.body)).join('\n')
  } finally {
    db.close()
  }
}
