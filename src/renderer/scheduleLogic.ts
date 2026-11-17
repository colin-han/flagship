import type { Task } from '@shared/types'
import { formatWindow, inWindow } from '@shared/schedule'

/** 任务的执行时段标注（TK-103）：`⏰ 18:00–09:00`；todo 且此刻在窗口外时标"等待执行时段"（灰色）。没有执行时段返回 undefined。 */
export function scheduleBadge(t: Pick<Task, 'schedule' | 'status'>, now: number): { text: string; title: string; waiting: boolean } | undefined {
  if (!t.schedule) return undefined
  const win = formatWindow(t.schedule)
  const tz = t.schedule.tz ? `（${t.schedule.tz}）` : '（本机时区）'
  const waiting = t.status === 'todo' && !inWindow(t.schedule, now)
  return {
    text: waiting ? `⏰ ${win} · 等待执行时段` : `⏰ ${win}`,
    title: `执行时段 ${win}${tz}：只在该时段内派单与执行，窗口结束时会通知负责人暂停${waiting ? '；当前在窗口外，等待下一个窗口' : ''}`,
    waiting
  }
}
