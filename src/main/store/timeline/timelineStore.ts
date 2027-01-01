import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { writeFileAtomic } from '../atomicFile'
import { TimelineDb, type NewItem } from './timelineDb'
import type { FlagshipEvent } from '../../../shared/types'

/**
 * 按项目数据目录共用的数据库连接：事件日志、看板、状态窗口读同一个项目时只开一个连接、只存一份事件缓存。
 * `timeline.db` 存在 = 已启用；不存在 = 还没迁移，继续读写原来的文件。
 */
export const TIMELINE_FILE = 'timeline.db'
/** 启用后写的标记：数据库以后不见了时据此报错，而不是当成一个没有历史的新项目 */
export const TIMELINE_MARKER = 'timeline.json'

/** 数据库打不开或不见了：给用户看的说明，不能退回空白历史。 */
export class TimelineUnavailableError extends Error {
  constructor(dir: string, reason: string, cause?: unknown) {
    super(`项目的消息数据库 ${join(dir, TIMELINE_FILE)} ${reason}。没有改动任何文件；迁移前的完整备份在 ${join(dir, 'timeline-backup')}`, { cause })
    this.name = 'TimelineUnavailableError'
  }
}

interface Open {
  db: TimelineDb
  ino: number
}
const open = new Map<string, Open>()

const inode = (file: string): number | undefined => statSync(file, { throwIfNoEntry: false })?.ino

/** 已启用返回连接；还没迁移返回 undefined；损坏或丢失时抛 {@link TimelineUnavailableError}。 */
export function timelineOf(dir: string): TimelineDb | undefined {
  const file = join(dir, TIMELINE_FILE)
  const ino = inode(file)
  const hit = open.get(dir)
  if (hit && hit.ino === ino) return hit.db
  if (hit) closeTimeline(dir)
  if (ino === undefined) {
    if (existsSync(join(dir, TIMELINE_MARKER))) throw new TimelineUnavailableError(dir, '不见了')
    return undefined
  }
  let db: TimelineDb | undefined
  try {
    db = TimelineDb.open(file)
    replayPendingFiles(dir, db)
  } catch (e) {
    db?.close()
    throw new TimelineUnavailableError(dir, `打不开（${e instanceof Error ? e.message : String(e)}）`, e)
  }
  open.set(dir, { db, ino })
  return db
}

/** 上次提交后没来得及写的看板文件，在本次运行的任何读写之前补上（见 TimelineDb.commit）。 */
function replayPendingFiles(dir: string, db: TimelineDb): void {
  for (const f of db.pendingFiles()) {
    const path = join(dir, f.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${path}.replay`, f.content)
    renameSync(`${path}.replay`, path)
    db.fileWritten([f.id])
  }
}

/** 关闭连接（归档、删除项目、移动数据库之前）：关闭时 WAL 会并入主文件。之后再读会自动重新打开。 */
export function closeTimeline(dir: string): void {
  const hit = open.get(dir)
  open.delete(dir)
  if (!hit) return
  try {
    // 归档、移动数据库前内容要全在主文件里；`flagship events` 此刻连着时，只靠 close 不会并入
    hit.db.checkpoint()
  } catch (e) {
    console.warn(`[时间线] ${dir} 关闭前没能并入 WAL：`, e instanceof Error ? e.message : String(e))
  } finally {
    hit.db.close()
  }
}

/** 归档打包用：全部内容并入一个文件，并去掉 WAL 附属文件。 */
export function sealTimeline(dir: string): void {
  if (!timelineOf(dir)) return
  closeTimeline(dir)
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `${TIMELINE_FILE}${s}`), { force: true })
}

/** 提交记录并写看板文件；文件写失败时撤销提交并抛错。返回新事件。 */
export async function commitTimeline(dir: string, db: TimelineDb, items: readonly NewItem[], file?: { path: string; content: string }): Promise<FlagshipEvent[]> {
  const { events, pending, seqs } = db.commit(items, file && { path: relative(dir, file.path), content: file.content })
  if (file && pending !== undefined) {
    try {
      await writeFileAtomic(file.path, file.content)
    } catch (e) {
      ;(timelineOf(dir) ?? db).undo(seqs, pending)
      throw e
    }
    // 写文件期间连接可能被关闭（项目关闭），重新取一次
    timelineOf(dir)?.fileWritten([pending])
  }
  return events
}
