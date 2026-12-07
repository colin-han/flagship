import type { ExecStatsView, LongRunningCmd, MergingInfo, SystemLoadInfo } from '@shared/types'

/** 顶部"系统负载过高"提示的文案。 */
export const overloadText = (i: SystemLoadInfo): string => `系统负载过高（load ${i.load}，${i.cores} 核，已持续 ${i.minutes} 分钟），测试可能超时`

/** 占用最高的进程的一行说明。 */
export const topLine = (t: SystemLoadInfo['top'][number]): string => `${t.summary}（pid ${t.pid}，CPU ${t.cpu}%）`

/** 左栏会话下"合并进行中"的文案（中性信息）；跑压力段（TK-438）时为「压力段：覆盖 TK-a +N」。 */
export const mergingText = (m: MergingInfo): string => {
  if (m.kind === 'stress') {
    const ids = m.taskIds ?? []
    return `压力段：覆盖 ${ids[0] ?? ''}${ids.length > 1 ? ` +${ids.length - 1}` : ''}（已 ${m.minutes} 分钟）`
  }
  return `合并进行中${m.taskId ? `：${m.taskId}` : ''}（已 ${m.minutes} 分钟）`
}

/** 左栏长时间运行命令的徽标文字与悬停说明。 */
export function longRunBadge(c: LongRunningCmd): { text: string; title: string } {
  const started = new Date(c.startedAt).toLocaleString('zh-CN', { hour12: false })
  return { text: `⏱ ${c.summary}（${c.minutes} 分钟）`, title: `${c.command}\nCPU ${c.cpu}%，开始于 ${started}（pid ${c.pid}）` }
}

/** 子进程创建统计的文案：总数、统计时长，以及按来源的前几项。 */
export function execStatsText(s: ExecStatsView, top = 10): string {
  const min = Math.max(1, Math.round(s.elapsedMs / 60_000))
  const perMin = Math.round((s.total / Math.max(1, s.elapsedMs / 60_000)) * 10) / 10
  const parts = s.bySource.slice(0, top).map((x) => `${x.source}×${x.count}`)
  return `统计 ${min} 分钟，共 ${s.total} 次（约 ${perMin} 次/分钟）${parts.length > 0 ? `：${parts.join('、')}` : ''}`
}
