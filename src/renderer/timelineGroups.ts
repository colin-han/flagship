import type { FlagshipEvent } from '@shared/types'

/** 默认展开的事件：用户输入、知会（message_to_user，含旧的 post_to_user）与提问卡片；其余事件在两条展开消息之间折成一组。 */
export function isExpandedKind(kind: FlagshipEvent['kind']): boolean {
  return kind === 'user_input' || kind === 'post_to_user' || kind === 'message_to_user' || kind === 'question_to_user'
}

export interface GroupSummary {
  count: number
  /** 组内第一条 / 最后一条事件的时间（ISO） */
  from: string
  to: string
  /** 按类别聚合的要点，每项一段 */
  segments: string[]
  /** 含错误或合并被打回：摘要用警示色，且不自动展开 */
  alert: boolean
}

export type TimelineItem =
  | { type: 'event'; event: FlagshipEvent }
  | { type: 'group'; /** 组首个事件的 seq，作为展开状态的键 */ key: number; events: FlagshipEvent[]; summary: GroupSummary }

const MAX_LISTED = 4
const TASK_ID = /TK-\d+/
const DISCUSSION_ID = /D-\d+/

function refOf(e: FlagshipEvent, re: RegExp): string | undefined {
  if (e.ref && re.test(e.ref)) return e.ref
  return re.exec(e.text)?.[0]
}

/** 事件对任务状态的推断：推断不到返回 undefined（只列任务号）。 */
function taskStatusOf(e: FlagshipEvent): string | undefined {
  switch (e.kind) {
    case 'task_created':
      return 'todo'
    case 'merge_requested':
      return 'review'
    case 'merge_result':
      return e.text.includes('被驳回') ? 'rejected' : e.text.startsWith('已合并') ? 'merged' : undefined
    case 'task_updated': {
      if (e.text.startsWith('认领任务')) return 'claimed'
      return /状态 [\w-]+ → ([\w-]+)/.exec(e.text)?.[1]
    }
    default:
      return undefined
  }
}

function listCapped(items: string[]): string {
  return items.length <= MAX_LISTED ? items.join('、') : `${items.slice(0, MAX_LISTED).join('、')} 等 ${items.length} 项`
}

/** 折叠组的一行摘要：条数、时间范围由调用方展示；这里聚合任务 / 讨论 / 合并 / 会话 / 错误要点。 */
export function summarizeGroup(events: FlagshipEvent[]): GroupSummary {
  const tasks = new Map<string, string | undefined>()
  const discussions = new Map<string, { created: boolean; replies: number; status?: string }>()
  let merged = 0
  let rejected = 0
  let routed = 0
  let releases = 0
  let sessions = 0
  let errors = 0

  for (const e of events) {
    switch (e.kind) {
      case 'task_created':
      case 'task_updated':
      case 'merge_requested':
      case 'merge_result': {
        const id = refOf(e, TASK_ID)
        if (id) tasks.set(id, taskStatusOf(e) ?? tasks.get(id))
        if (e.kind === 'merge_result') {
          if (e.text.includes('被驳回')) rejected++
          else if (e.text.startsWith('已合并')) merged++
        }
        break
      }
      case 'discussion_created':
      case 'discussion_replied':
      case 'discussion_status': {
        const id = refOf(e, DISCUSSION_ID)
        if (!id) break
        const d = discussions.get(id) ?? { created: false, replies: 0 }
        if (e.kind === 'discussion_created') d.created = true
        else if (e.kind === 'discussion_replied') d.replies++
        else d.status = /状态变为 (\S+)/.exec(e.text)?.[1] ?? d.status
        discussions.set(id, d)
        break
      }
      case 'release':
        releases++
        break
      case 'routed':
        routed++
        break
      case 'session_started':
      case 'session_status':
        sessions++
        break
      case 'error':
      case 'session_env_mismatch':
        errors++
        break
      default:
        break
    }
  }

  const segments: string[] = []
  if (tasks.size > 0) {
    segments.push(`任务 ${listCapped([...tasks].map(([id, st]) => (st ? `${id} → ${st}` : id)))}`)
  }
  if (discussions.size > 0) {
    const parts = [...discussions].map(([id, d]) => {
      const bits = [d.created ? '新建' : '', d.replies > 0 ? `回复 ×${d.replies}` : '', d.status ? `→ ${d.status}` : ''].filter(Boolean)
      return bits.length > 0 ? `${id} ${bits.join(' ')}` : id
    })
    segments.push(`讨论 ${listCapped(parts)}`)
  }
  if (merged > 0 || rejected > 0) {
    segments.push(`合并 ${[merged > 0 ? `${merged} 成功` : '', rejected > 0 ? `${rejected} 打回` : ''].filter(Boolean).join(' / ')}`)
  }
  if (releases > 0) segments.push(`发布 ×${releases}`)
  if (routed > 0) segments.push(`转发 ×${routed}`)
  if (sessions > 0) segments.push(`会话 ×${sessions}`)
  if (errors > 0) segments.push(`⚠ 错误 ${errors}`)

  return {
    count: events.length,
    from: events[0]?.ts ?? '',
    to: events[events.length - 1]?.ts ?? '',
    segments,
    alert: errors > 0 || rejected > 0
  }
}

/**
 * 按 seq 顺序扫描：user_input / message_to_user（及旧 post_to_user）/ question_to_user 各自独立成项（默认展开）；
 * 它们之间连续的其他事件合成一个 group。入参需已按 seq 升序（store 保证）。
 */
export function groupTimeline(events: FlagshipEvent[]): TimelineItem[] {
  const items: TimelineItem[] = []
  let run: FlagshipEvent[] = []
  const flush = (): void => {
    if (run.length === 0) return
    items.push({ type: 'group', key: run[0].seq, events: run, summary: summarizeGroup(run) })
    run = []
  }
  for (const e of events) {
    if (isExpandedKind(e.kind)) {
      flush()
      items.push({ type: 'event', event: e })
    } else {
      run.push(e)
    }
  }
  flush()
  return items
}
