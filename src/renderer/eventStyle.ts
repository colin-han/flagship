import type { FlagshipEvent } from '@shared/types'
import type { EventLevel } from './timelineGroups'

/** 事件行的颜色。 */
export function kindClass(kind: FlagshipEvent['kind'], level?: EventLevel, opts: { acked?: boolean; noticeLevel?: 'warn' | 'info'; recovered?: boolean } = {}): string {
  // 告警级别来自 timelineGroups.classifyEvents：与折叠组摘要同一口径，展开后行的颜色必与组一致。
  // 「知道了」（本机看板 TK-28）与「已恢复」：文案保留，但不再用告警色。
  if (level && !opts.acked && !opts.recovered) return `ev-${level}`
  if (opts.recovered) return 'ev-recovered'
  if (opts.acked) return 'ev-info'
  if (kind === 'notice') return opts.noticeLevel === 'warn' ? 'ev-notice-warn' : 'ev-info'
  if (kind === 'user_input') return 'ev-user'
  if (kind === 'routed') return 'ev-routed'
  if (kind === 'post_to_user' || kind === 'message_to_user') return 'ev-post'
  if (kind === 'question_to_user') return 'ev-question'
  if (kind === 'agent_request') return 'ev-agent'
  return 'ev-info' // 已解决 / 无害的 error 与 merge_result（打回后已合并）不再标色
}

/** 今天的只显示时刻，更早的带上日期（按需加载后，往上翻很容易翻到前几天）。now 不给时只显示时刻。 */
export function formatEventTime(ts: string, now?: number): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts
  const time = d.toLocaleTimeString('zh-CN', { hour12: false })
  if (now === undefined || d.toDateString() === new Date(now).toDateString()) return time
  return `${d.getMonth() + 1}月${d.getDate()}日 ${time}`
}
