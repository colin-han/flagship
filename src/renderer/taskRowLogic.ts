import type { NameBook } from './workerNames'
import type { Phase, Task, TaskStatus } from '@shared/types'
import { GLOSSARY, type GlossaryKey } from '@shared/glossary'
import { LEVEL_HINT, levelOf, notReadyReason, tiersFor, type RunMode } from '@shared/dispatchRules'
import { IN_MAIN_LABEL, unmergedToMain } from '@flagship/board-core'
import { isRejectionAlert, isStalled, isTaskDone } from './attention'

/** 右栏任务条目的纯逻辑（TK-200）：主状态、执行者短名、组内排序、次要信息折叠。 */

/** 第 2 行唯一的主状态标签。 */
export type MainStatusKind = 'blocked' | 'paused' | 'rejected' | 'stalled' | 'running' | 'review' | 'todo' | 'pending' | 'done' | 'cancelled' | 'inMain' | 'confirm'
export interface MainStatus {
  kind: MainStatusKind
  label: string
  /** 语义色：alert = 红（需要用户处理 / 异常），warn = 橙（执行中），accent = 强调色，neutral = 中性，blocked = 挂起色 */
  tone: 'alert' | 'warn' | 'accent' | 'neutral' | 'blocked'
}

/** 主状态 → 术语表条目（tooltip 取文案）。 */
const STATUS_GLOSSARY: Record<MainStatusKind, GlossaryKey> = {
  blocked: 'blocked',
  paused: 'paused',
  rejected: 'taskRejected',
  stalled: 'taskStalled',
  running: 'taskRunning',
  review: 'pendingMerge',
  todo: 'taskTodo',
  pending: 'pendingRelease',
  done: 'taskDone',
  inMain: 'taskInMain',
  confirm: 'mainConfirm',
  cancelled: 'taskCancelled'
}

/** 主状态的 tooltip：术语表的一句话解释。 */
export const statusGlossaryHint = (kind: MainStatusKind): string => {
  const g = GLOSSARY[STATUS_GLOSSARY[kind]]
  return `${g.term}：${g.brief}`
}

/**
 * 每个任务只显示一个主状态，按优先级取：挂起 > 已暂停 > 打回 > 停滞 > 执行中 > 待合并 > 待派单 > 待发布 > 已完成。
 * 打回连续多次 / 久未处理（isRejectionAlert）用红色，普通打回中性；`shown` 是 displayStatus 的结果。
 */
export function mainStatusOf(t: Task, shown: TaskStatus, now: number, hasRelease: boolean, all: readonly Task[] = []): MainStatus {
  if (unmergedToMain(t, all)) return { kind: 'inMain', label: IN_MAIN_LABEL, tone: 'neutral' }
  if (t.status === 'blocked') return { kind: 'blocked', label: '挂起', tone: 'blocked' }
  if (t.status === 'todo' && t.pausedReason) return { kind: 'paused', label: '已暂停', tone: 'neutral' }
  if (t.status === 'rejected') return { kind: 'rejected', label: '打回', tone: isRejectionAlert(t, now) ? 'alert' : 'neutral' }
  if (isStalled(t, now)) return { kind: 'stalled', label: '停滞', tone: 'alert' }
  if (shown === 'in_progress') return { kind: 'running', label: '执行中', tone: 'warn' }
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
  /** 显示文字：负责人短名 */
  text: string
  /** 弱标签 `W-n`（有显示名时） */
  ref?: string
  title: string
}

/** 负责人（D-32 起没有指定执行者）：名字表里有（带编号的会话）显示显示名 + W-n，否则显示短名；tooltip 写完整名。 */
export function executorOf(t: Pick<Task, 'assignee'>, book?: NameBook): Executor | null {
  if (!t.assignee) return null
  const l = book?.get(t.assignee)
  return l ? { text: l.text, ref: l.ref, title: `负责人 ${l.full}` } : { text: shortSessionName(t.assignee), title: `负责人 ${t.assignee}` }
}

const PRIORITY_RANK: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }

/** 未收尾任务的状态分档（小在前）：0 需要关注（打回、停滞）、1 执行中、2 待合并、3 待派单、4 已暂停、5 挂起。 */
export function openRank(t: Task, now: number): number {
  if (t.status === 'blocked') return 5
  if (t.status === 'todo' && t.pausedReason) return 4
  if (t.status === 'rejected' || isStalled(t, now)) return 0
  if (t.status === 'in_progress') return 1
  if (t.status === 'review') return 2
  return 3
}

/** 任务号里的数字（TK-199 → 199）；取不到为 0。 */
export const taskNumber = (id: string): number => {
  const m = /(\d+)$/.exec(id)
  return m ? Number(m[1]) : 0
}

/** 未收尾组内排序：先按状态档，同档按优先级，再按任务号倒序；主任务按自己和未收尾子任务里最紧要的一个排。不修改入参。 */
export function sortOpenTasks(tasks: readonly Task[], now: number, childrenOf: (id: string) => readonly Task[] = () => []): Task[] {
  const rank = (t: Task): number => Math.min(openRank(t, now), ...childrenOf(t.id).filter((c) => !isTaskDone(c)).map((c) => openRank(c, now)))
  return [...tasks].sort((a, b) => rank(a) - rank(b) || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || taskNumber(b.id) - taskNumber(a.id))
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
  /** todo 任务的等待原因（短文案 + 完整原因，D-32） */
  wait?: { text: string; title: string }
  /** 正在使用的互斥资源名（D-119） */
  holding?: string[]
  /** 难度级别小标识（如 `L1`，D-40） */
  req?: { text: string; title: string }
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

/** 次要信息，按重要性排序：未读留言 > 等待原因 > 正在使用的互斥资源 > 依赖 > 执行时段 / 恢复时间 > 级别标识 > 打回原因 > 合并提交 > 阶段。 */
export function secondaryChips(i: ChipInput): Chip[] {
  const out: Chip[] = []
  if (i.unread > 0) out.push({ key: 'unread', text: `💬${i.unread}`, title: '有未读的留言回复', tone: 'alert' })
  if (i.wait) out.push({ key: 'wait', text: `⏳ ${i.wait.text}`, title: `等待原因：${i.wait.title}`, tone: 'waiting' })
  if (i.holding?.length) out.push({ key: 'mutex', text: `🔒 ${i.holding.join('、')}`, title: `正在使用互斥资源：${i.holding.join('、')}` })
  if (i.dep) out.push({ key: 'dep', text: i.dep.text ? `⛓ ${i.dep.text}` : '⛓', title: i.dep.title, tone: i.dep.waiting ? 'waiting' : undefined })
  if (i.schedule) out.push({ key: 'schedule', text: i.schedule.text, title: i.schedule.title, tone: i.schedule.waiting ? 'waiting' : undefined })
  if (i.notBefore) out.push({ key: 'notBefore', text: `⏱ ${i.notBefore.text}`, title: i.notBefore.title })
  if (i.req) out.push({ key: 'req', text: i.req.text, title: i.req.title })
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

/**
 * 难度级别小标识（D-40）：如 `L1`；任务没有声明过级别时按默认 3 级显示。
 * tooltip 写含义与可接档位。
 */
export function requirementBadge(t: Pick<Task, 'level'>, mode?: RunMode): { text: string; title: string } {
  const l = levelOf(t)
  return { text: `L${l}`, title: `${GLOSSARY.level.term}：${GLOSSARY.level.brief}\n本任务 ${l} 级：${LEVEL_HINT[l]}；可接档位 ${tiersFor(l, mode).join(' / ')}` }
}

/**
 * 待派单任务的等待原因：优先取派单引擎推送的结果（与派单规则同一个纯函数）；还没收到时用同一个 notReadyReason 本地推算，
 * 都没有原因则说明在等派单。已暂停（有 pausedReason）的任务由“暂停到…”标识说明，这里不重复；非 todo 返回 undefined。
 */
export function waitReasonOf(t: Task, waits: Readonly<Record<string, string>> | undefined, all: readonly Task[], now: number, phases: readonly Pick<Phase, 'id' | 'status'>[]): string | undefined {
  if (t.status !== 'todo' || t.pausedReason) return undefined
  return waits?.[t.id] ?? notReadyReason(t, all, now, phases) ?? '等待派单'
}

/** 挂起任务的等待原因行：没写原因时提示去哪里补（详情里的「挂起」编辑区）。 */
export const BLOCKED_NO_REASON = '等待原因未填写，可在任务详情的「挂起」里补充'

/** 第 2 行放不下完整原因：去掉括号补充说明并限长；完整原因放 tooltip。 */
export function shortWait(reason: string, max = 14): string {
  const t = reason.replace(/（[^）]*）/g, '').trim() || reason
  return t.length > max ? `${t.slice(0, max)}…` : t
}
