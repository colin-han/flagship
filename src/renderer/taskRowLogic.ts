import type { Task, TaskStatus } from '@shared/types'
import { isRejectionAlert, isStalled } from './attention'

/** 右栏任务条目的纯逻辑（TK-200）：主状态、执行者短名、组内排序、次要信息折叠。 */

/** 第 2 行唯一的主状态标签。 */
export type MainStatusKind = 'blocked' | 'paused' | 'rejected' | 'stalled' | 'running' | 'review' | 'todo' | 'pending' | 'done' | 'cancelled'
export interface MainStatus {
  kind: MainStatusKind
  label: string
  /** 语义色：alert = 红（需要用户处理 / 异常），warn = 橙（执行中），accent = 强调色，neutral = 中性，blocked = 挂起色 */
  tone: 'alert' | 'warn' | 'accent' | 'neutral' | 'blocked'
}

/**
 * 每个任务只显示一个主状态，按优先级取：挂起 > 已暂停 > 打回 > 停滞 > 执行中 > 待合并 > 待派单 > 待发布 > 已完成。
 * 打回连续多次 / 久未处理（isRejectionAlert）用红色，普通打回中性；`shown` 是 displayStatus 的结果（历史 claimed 且负责人在忙 → in_progress）。
 */
export function mainStatusOf(t: Task, shown: TaskStatus, now: number, hasRelease: boolean): MainStatus {
  if (t.status === 'blocked') return { kind: 'blocked', label: '挂起', tone: 'blocked' }
  if (t.status === 'todo' && t.pausedReason) return { kind: 'paused', label: '已暂停', tone: 'neutral' }
  if (t.status === 'rejected') return { kind: 'rejected', label: '打回', tone: isRejectionAlert(t, now) ? 'alert' : 'neutral' }
  if (isStalled(t, now)) return { kind: 'stalled', label: '停滞', tone: 'alert' }
  if (shown === 'in_progress' || shown === 'claimed') return { kind: 'running', label: shown === 'claimed' ? '已认领' : '执行中', tone: 'warn' }
  if (t.status === 'review') return { kind: 'review', label: '待合并', tone: 'accent' }
  if (t.status === 'todo') return { kind: 'todo', label: '待派单', tone: 'neutral' }
  if (t.status === 'merged') return hasRelease ? { kind: 'pending', label: '待发布', tone: 'accent' } : { kind: 'done', label: '已完成', tone: 'neutral' }
  if (t.status === 'cancelled') return { kind: 'cancelled', label: '已取消', tone: 'neutral' }
  return { kind: 'done', label: '已完成', tone: 'neutral' }
}

/** 会话名去掉项目前缀：`flagship-worker-ui` → `worker-ui`；没有连字符原样返回。 */
export const shortSessionName = (name: string): string => {
  const i = name.indexOf('-')
  return i > 0 && i < name.length - 1 ? name.slice(i + 1) : name
}

export interface Executor {
  /** 显示文字：负责人直接写短名；只有指定执行者时加 `→` 前缀（表示只有它能做） */
  text: string
  title: string
  /** true = 只是指定执行者（还没人认领） */
  designated: boolean
}

/** 负责人与指定执行者合并成一处：有负责人显示负责人，否则显示指定执行者；tooltip 写完整名（两者不同时都写）。 */
export function executorOf(t: Pick<Task, 'assignee' | 'worker'>): Executor | null {
  if (t.assignee) {
    const title = t.worker && t.worker !== t.assignee ? `负责人 ${t.assignee}；指定执行者 ${t.worker}` : `负责人 ${t.assignee}`
    return { text: shortSessionName(t.assignee), title, designated: false }
  }
  if (t.worker) return { text: `→ ${shortSessionName(t.worker)}`, title: `指定执行者 ${t.worker}（只有它能认领）`, designated: true }
  return null
}

const PRIORITY_RANK: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }

/** 未收尾任务的状态分档（小在前）：0 需要关注（打回、停滞）、1 执行中、2 待合并、3 待派单、4 已暂停、5 挂起。 */
export function openRank(t: Task, now: number): number {
  if (t.status === 'blocked') return 5
  if (t.status === 'todo' && t.pausedReason) return 4
  if (t.status === 'rejected' || isStalled(t, now)) return 0
  if (t.status === 'in_progress' || t.status === 'claimed') return 1
  if (t.status === 'review') return 2
  return 3
}

/** 任务号里的数字（TK-199 → 199）；取不到为 0。 */
export const taskNumber = (id: string): number => {
  const m = /(\d+)$/.exec(id)
  return m ? Number(m[1]) : 0
}

/** 未收尾组内排序：先按状态档，同档按优先级，再按任务号倒序。不修改入参。 */
export function sortOpenTasks(tasks: readonly Task[], now: number): Task[] {
  return [...tasks].sort((a, b) => openRank(a, now) - openRank(b, now) || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || taskNumber(b.id) - taskNumber(a.id))
}

export interface Chip {
  key: string
  text: string
  title: string
  tone?: 'alert' | 'waiting' | 'mono'
}

export interface ChipInput {
  /** 未读留言数 */
  unread: number
  /** 依赖：已渲染好的短文案与完整说明 */
  dep?: { text: string; title: string; waiting: boolean }
  /** 执行时段徽标（text 已带 ⏰） */
  schedule?: { text: string; title: string; waiting: boolean } | null
  /** 暂停任务的恢复时间（text 如 `今天 18:00 后`） */
  notBefore?: { text: string; title: string }
  /** 打回原因文案 */
  rejection?: string
  /** 所属阶段（只在待发布 / 已完成里显示） */
  phase?: string
  /** 合并提交（待发布） */
  merge?: { text: string; title: string }
}

/** 次要信息，按重要性排序：未读留言 > 依赖 > 执行时段 / 恢复时间 > 打回原因 > 合并提交 > 阶段。 */
export function secondaryChips(i: ChipInput): Chip[] {
  const out: Chip[] = []
  if (i.unread > 0) out.push({ key: 'unread', text: `💬${i.unread}`, title: '有未读的留言回复', tone: 'alert' })
  if (i.dep) out.push({ key: 'dep', text: i.dep.text ? `⛓ ${i.dep.text}` : '⛓', title: i.dep.title, tone: i.dep.waiting ? 'waiting' : undefined })
  if (i.schedule) out.push({ key: 'schedule', text: i.schedule.text, title: i.schedule.title, tone: i.schedule.waiting ? 'waiting' : undefined })
  if (i.notBefore) out.push({ key: 'notBefore', text: `⏱ ${i.notBefore.text}`, title: i.notBefore.title })
  if (i.rejection) out.push({ key: 'rejection', text: i.rejection, title: `打回原因：${i.rejection}` })
  if (i.merge) out.push({ key: 'merge', text: i.merge.text, title: i.merge.title, tone: 'mono' })
  if (i.phase) out.push({ key: 'phase', text: i.phase, title: `所属阶段 ${i.phase}` })
  return out
}

export interface FoldedChips {
  shown: Chip[]
  /** 折叠掉的个数（0 = 没有折叠） */
  hidden: number
  /** 折叠部分的完整说明（悬停显示），每项一行 */
  hiddenTitle: string
}

/** 放不下的折叠成 `+n`：最多直接显示 max 个，其余的完整内容放进 hiddenTitle；绝不直接丢弃。 */
export function foldChips(chips: readonly Chip[], max = 3): FoldedChips {
  const shown = chips.slice(0, max)
  const rest = chips.slice(max)
  return { shown, hidden: rest.length, hiddenTitle: rest.map((c) => `${c.text}：${c.title}`).join('\n') }
}
