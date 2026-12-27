import { conditionsOfTask, isConditionId, type ConditionView } from '@shared/conditionResources'
import { waitingLabel } from '@flagship/board-core'
import {
  DEFAULT_MUTEX_REMIND_MIN,
  formatDuration,
  isMutexId,
  mutexWaiterText,
  type MutexCheckResult,
  type MutexDefInput,
  type MutexView
} from '@shared/mutexResources'
import { mutexClaims } from '@shared/resources'
import type { Task } from '@shared/types'

/** 互斥资源界面（D-119，TK-545）的纯逻辑：设置页表单、任务详情与任务行的等待 / 占用说明。不含 IPC 与渲染。 */

// ---------- 设置页 ----------

export interface MutexForm {
  name: string
  usage: string
  remindAfterMin: string
  checkCommand: string
}

export const emptyMutexForm = (): MutexForm => ({ name: '', usage: '', remindAfterMin: String(DEFAULT_MUTEX_REMIND_MIN), checkCommand: '' })

export const formOfMutex = (v: MutexView): MutexForm => ({ name: v.name, usage: v.usage, remindAfterMin: String(v.remindAfterMin), checkCommand: v.checkCommand ?? '' })

/** 校验表单；返回错误文字或要保存的内容（checkCommand 为空串表示清除） */
export function buildMutexInput(form: MutexForm): { error: string } | { input: Required<MutexDefInput> } {
  const name = form.name.trim()
  if (!name) return { error: '请填写名称' }
  if (name.length > 40) return { error: '名称最多 40 个字' }
  if (form.usage.length > 4000) return { error: '使用说明最多 4000 个字' }
  if (form.checkCommand.length > 2000) return { error: '占用检查命令最多 2000 个字' }
  const min = form.remindAfterMin.trim()
  if (!/^\d{1,4}$/.test(min) || Number(min) < 1 || Number(min) > 1440) return { error: '占用提醒时长应为 1–1440 分钟的整数' }
  return { input: { name, usage: form.usage.trim(), remindAfterMin: Number(min), checkCommand: form.checkCommand.trim() } }
}

export function mutexFormDirty(v: MutexView, form: MutexForm): boolean {
  const built = buildMutexInput(form)
  if ('error' in built) return JSON.stringify(form) !== JSON.stringify(formOfMutex(v))
  return JSON.stringify(built.input) !== JSON.stringify({ name: v.name, usage: v.usage, remindAfterMin: v.remindAfterMin, checkCommand: v.checkCommand ?? '' })
}

/** 不能删除的原因；可以删除返回 null */
export function mutexDeleteBlockReason(v: MutexView): string | null {
  if (v.holder) return `正被 ${v.holder.task} 使用，释放后才能删除`
  if (v.queue.length > 0) return `还有 ${v.queue.length} 个任务在等，等它们用完或取消后才能删除`
  return null
}

export function checkResultText(r: MutexCheckResult): string {
  if (r.status === 'idle') return '空闲（退出码 0）'
  const label = r.status === 'busy' ? '占用' : '检查失败'
  return r.detail ? `${label}：${r.detail}` : label
}

// ---------- 任务详情与任务行 ----------

const waits = (v: MutexView, project: string, task: string): boolean => v.queue.some((w) => w.project === project && w.task === task)
const holds = (v: MutexView, project: string, task: string): boolean => v.holder?.project === project && v.holder.task === task

export interface TaskMutexView {
  /** 正在使用：「本地栈（已用 3 分钟）」 */
  holding: string[]
  /** 排队中：「等本地栈：TK-1 正在使用，前面还有 1 个」 */
  waiting: string[]
  /** 声明了开工前要取得、此刻既没占用也没排队的资源名 */
  declared: string[]
}

type MutexTask = Pick<Task, 'id' | 'status' | 'resources' | 'blockedOn'>

/** 任务详情里的互斥资源信息；与任务无关时返回 null（界面与以前一致）。已收尾的任务不再显示声明。 */
export function taskMutexView(t: MutexTask, project: string | null, views: readonly MutexView[] | undefined, now: number): TaskMutexView | null {
  if (!project || !views || views.length === 0) return null
  const out: TaskMutexView = { holding: [], waiting: [], declared: [] }
  const claimed = ['todo', 'blocked', 'in_progress'].includes(t.status) ? mutexClaims(t.resources) : []
  const blocked = t.status === 'blocked' ? (t.blockedOn?.resources ?? []) : []
  for (const v of views) {
    if (holds(v, project, t.id)) out.holding.push(`${v.name}（已用 ${formatDuration(now - Date.parse(v.holder?.acquiredAt ?? ''))}）`)
    else if (waits(v, project, t.id)) out.waiting.push(mutexWaiterText(v, project, t.id))
    else if (blocked.includes(v.id)) out.waiting.push(`等${v.name}`) // 刚挂起、还没对账进队列
    else if (claimed.includes(v.id)) out.declared.push(v.name)
  }
  return out.holding.length + out.waiting.length + out.declared.length === 0 ? null : out
}

/** 任务正在使用的互斥资源名（任务行上标出来） */
export function heldMutexNames(views: readonly MutexView[] | undefined, project: string | null, task: string): string[] {
  return project ? (views ?? []).filter((v) => holds(v, project, task)).map((v) => v.name) : []
}

/** 挂起任务在等的条件资源：「等VPN恢复（最近一次检查的说明）」 */
export function conditionText(views: readonly ConditionView[] | undefined, id: string): string {
  const v = views?.find((x) => x.id === id)
  if (!v) return `🔒 ${id}`
  if (v.script === undefined) return `等用户批准「${v.name}」的检查脚本`
  return `等${v.name}恢复${v.detail ? `（${v.detail}）` : ''}`
}

/** 任务声明或在等的条件资源，任务详情用 */
export function taskConditionLines(t: Pick<Task, 'status' | 'resources' | 'blockedOn'>, views: readonly ConditionView[] | undefined): { waiting: string[]; declared: string[] } {
  const out: { waiting: string[]; declared: string[] } = { waiting: [], declared: [] }
  if (!['todo', 'blocked', 'in_progress'].includes(t.status)) return out
  for (const id of conditionsOfTask(t)) {
    const v = views?.find((x) => x.id === id)
    const down = !v || v.script === undefined || v.status === 'unavailable'
    if (t.status === 'blocked' && (t.blockedOn?.resources ?? []).includes(id)) out.waiting.push(conditionText(views, id))
    else if (t.status !== 'in_progress' && down) out.waiting.push(conditionText(views, id))
    else out.declared.push(v?.name ?? id)
  }
  return out
}

/** 挂起任务的等待原因行：互斥资源编号换成实时的「在等什么、谁在用、前面还有几个」，其余条件照旧 */
export function blockedWaitLabel(t: Task, max: number, ctx: Parameters<typeof waitingLabel>[2], project: string | null, views: readonly MutexView[] | undefined, conditions?: readonly ConditionView[]): string {
  const isMine = (r: string): boolean => isMutexId(r) || isConditionId(r)
  const mine = (t.blockedOn?.resources ?? []).filter(isMine)
  if (mine.length === 0 || !project) return waitingLabel(t, max, ctx)
  const rest = waitingLabel({ ...t, blockedOn: { ...t.blockedOn, resources: (t.blockedOn?.resources ?? []).filter((r) => !isMine(r)) } }, max, ctx)
  const texts = mine.map((id) => {
    if (isConditionId(id)) return conditionText(conditions, id)
    const v = views?.find((x) => x.id === id)
    if (!v) return `🔒 ${id}`
    return waits(v, project, t.id) ? mutexWaiterText(v, project, t.id) : `等${v.name}`
  })
  return [...texts, ...(rest ? [rest] : [])].join('；')
}

/** 原因行与悬停文字：互斥资源的说明本身以「等…」开头，不再加「等待：」前缀 */
export const blockedLine = (label: string, prefix: string): string => (label.startsWith('等') ? label : `${prefix}${label}`)
