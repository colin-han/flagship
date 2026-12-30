import type { Task } from '@shared/types'
import { formatWindow } from '@shared/schedule'

/** 任务的每天时段标注（TK-103）：`⏰ 18:00–09:00`；此刻要不要等由等待状态说明。没有每天时段返回 undefined。 */
export function scheduleBadge(t: Pick<Task, 'schedule'>, now: number): { text: string; title: string } | undefined {
  if (!t.schedule) return undefined
  const win = formatWindow(t.schedule)
  const tz = t.schedule.tz ? `（${t.schedule.tz}）` : '（本机时区）'
  const skipped = t.schedule.skipUntil !== undefined && Date.parse(t.schedule.skipUntil) > now ? `；本次等待已跳过，${new Date(t.schedule.skipUntil).toLocaleString('zh-CN', { hour12: false })}（本机时间）下一个时段开始时恢复` : ''
  return {
    text: `⏰ ${win}`,
    title: `每天时段 ${win}${tz}：只在该时段内派单与执行，窗口结束时会通知负责人暂停${skipped}`
  }
}
