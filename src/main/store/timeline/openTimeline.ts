import { migrateLegacyMonitorData } from '../../migrations/monitorRename'
import { ensureTimeline, MigrationError, strayEventsFile, type MigrationReport, type MigrationStage } from './timelineMigration'

/** 打开项目时要告诉用户 / 写日志的话；problem = 要用户知道的问题。 */
export interface TimelineNote {
  text: string
  problem: boolean
}

const STAGE_TEXT: Record<MigrationStage, string> = { backup: '备份', write: '写入', verify: '核对', enable: '启用', cleanup: '整理旧文件' }

const describe = (r: MigrationReport): string =>
  `消息和事件已移入数据库：事件 ${r.events} 条、讨论记录 ${r.entries} 条（${r.looseEntries} 条没有对应的事件）、任务留言 ${r.comments} 条（${r.looseComments} 条没有对应的事件），用时 ${r.ms} 毫秒${r.backup ? `；原文件备份在 ${r.backup}` : ''}`

/**
 * 打开项目前准备好消息数据库（TK-559）：需要时迁移。迁移失败不影响使用——继续用原来的文件，返回要告诉用户的说明；
 * 已启用的数据库损坏或不见了则抛错，项目打不开，不能当成没有历史。
 */
export async function openTimeline(dir: string, onProgress: (text: string) => void = () => undefined): Promise<TimelineNote[]> {
  const notes: TimelineNote[] = []
  let last = ''
  try {
    // 更早的事件改名迁移改的是 events.jsonl，要在移入数据库之前做
    for (const n of migrateLegacyMonitorData(dir)) notes.push({ text: n, problem: false })
    const r = await ensureTimeline(dir, {
      onProgress: (stage, percent) => {
        const text = `正在整理消息记录：${STAGE_TEXT[stage]}${percent > 0 && percent < 100 ? ` ${percent}%` : ''}…`
        if (text !== last) onProgress(text)
        last = text
      }
    })
    if (r) {
      notes.push({ text: describe(r), problem: false })
      if (r.unreadable > 0) notes.push({ text: `事件日志里有 ${r.unreadable} 行无法解析，内容原样保留在消息数据库和备份里，时间线上看不到`, problem: true })
      if (r.skippedFiles.length > 0) notes.push({ text: `${r.skippedFiles.length} 个讨论或任务文件读不出来，没有改动：${r.skippedFiles.slice(0, 5).join('、')}`, problem: true })
    }
  } catch (e) {
    if (!(e instanceof MigrationError)) throw e
    notes.push({ text: `消息记录没能移入数据库，继续使用原来的文件，内容没有改动；下次打开项目时会再试。原因：${e.message}`, problem: true })
  }
  const stray = strayEventsFile(dir)
  if (stray) notes.push({ text: `旧版 Flagship 在这个项目里又写过一份事件记录（${stray}），它的内容没有并入时间线，文件原样保留`, problem: true })
  return notes
}
