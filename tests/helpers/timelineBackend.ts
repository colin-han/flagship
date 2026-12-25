import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { TimelineDb } from '../../src/main/store/timeline/timelineDb'

/** 建一个空的消息数据库（等同于已迁移的新项目）；已有则不动。 */
export function enableTimeline(dir: string): void {
  const file = join(dir, 'timeline.db')
  mkdirSync(dir, { recursive: true })
  if (!existsSync(file)) TimelineDb.create(file).close()
}
