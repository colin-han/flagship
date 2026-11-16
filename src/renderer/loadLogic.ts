import type { LongRunningCmd, SystemLoadInfo } from '@shared/types'

/** 顶部"系统负载过高"提示的文案。 */
export const overloadText = (i: SystemLoadInfo): string => `系统负载过高（load ${i.load}，${i.cores} 核，已持续 ${i.minutes} 分钟），测试可能超时`

/** 占用最高的进程的一行说明。 */
export const topLine = (t: SystemLoadInfo['top'][number]): string => `${t.summary}（pid ${t.pid}，CPU ${t.cpu}%）`

/** 左栏会话下"合并进行中"的文案（中性信息）。 */
export const mergingText = (m: { taskId?: string; minutes: number }): string => `合并进行中${m.taskId ? `：${m.taskId}` : ''}（已 ${m.minutes} 分钟）`

/** 左栏长时间运行命令的徽标文字与悬停说明。 */
export function longRunBadge(c: LongRunningCmd): { text: string; title: string } {
  const started = new Date(c.startedAt).toLocaleString('zh-CN', { hour12: false })
  return { text: `⏱ ${c.summary}（${c.minutes} 分钟）`, title: `${c.command}\nCPU ${c.cpu}%，开始于 ${started}（pid ${c.pid}）` }
}
