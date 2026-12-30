/**
 * 互斥资源（docs/requirements/mutex-resources.md，D-119，TK-544）：同一时间只能有一个任务使用的东西（如一整套本地服务栈）。
 *
 * 与本机计算资源的独占锁（resources.ts）不同：没有可独占期、不需要用户批准、不要求别的任务让出，
 * 所以不走 stepLock 状态机，只有「一个使用者 + 一条等待队列」。这里只放数据模型与纯函数。
 */

export const MUTEX_ID_RE = /^MX-\d+$/
export const isMutexId = (id: string): boolean => MUTEX_ID_RE.test(id)

export const DEFAULT_MUTEX_REMIND_MIN = 120
/** 提醒 worker 之后再过这么久仍未释放，通知用户 */
export const MUTEX_USER_NOTICE_AFTER_MIN = 60
/** 占用检查连续失败这么多次后通知用户 */
export const MUTEX_CHECK_FAIL_NOTIFY = 3

export interface MutexResourceDef {
  /** MX-n（本机唯一，删除后不复用） */
  id: string
  host: string
  kind: 'mutex'
  name: string
  /** 使用说明（怎么启动和关闭）：授予时原样发给 worker */
  usage: string
  /** 占用这么久（分钟）后提醒 worker */
  remindAfterMin: number
  /** 占用检查命令：只能由用户在设置页填写或修改，不经 MCP 暴露 */
  checkCommand?: string
}

export type MutexDefInput = Pick<MutexResourceDef, 'name'> & Partial<Pick<MutexResourceDef, 'usage' | 'remindAfterMin' | 'checkCommand'>>

/** 队列分级：0 = 因本机独占让出、恢复后排最前；1 = P0；2 = 其余 */
export type MutexQueueClass = 0 | 1 | 2

export interface MutexWaiter {
  resource: string
  /** 项目 slug */
  project: string
  /** TK-n */
  task: string
  cls: MutexQueueClass
  /** 入队 / 上次对账时的任务优先级：变化时才重新分级，不覆盖用户手动调整的顺序 */
  priority: string
  /** 同级内的先后（越小越靠前） */
  pos: number
  enqueuedAt: string
  /** 任务回到 todo 后仍要先取得资源才能派单（让出后恢复、派单失败或被收回） */
  resume?: true
  /** 任务正持有本机独占、仍在执行中，等协调者答复：值是它的 worker（会话名），拿到后原地继续，不挂起（D-147） */
  held?: string
}

export interface MutexHolder {
  resource: string
  project: string
  task: string
  /** 会话名 */
  worker: string
  acquiredAt: string
  /** 随派单授予、worker 尚未确认：派单被收回时凭它回到原来的排队位置 */
  ticket?: MutexWaiter
  remindedAt?: string
  userNotifiedAt?: string
}

export type MutexCheckStatus = 'idle' | 'busy' | 'failed'

export interface MutexCheckResult {
  status: MutexCheckStatus
  /** 命令输出的第一行 / 失败原因（已清理，按不可信文本对待） */
  detail?: string
}

export interface MutexState {
  resource: string
  /** 最近一次释放的使用者：释放后首次检查仍为占用时通知它去关 */
  lastUser?: { project: string; task: string; worker: string; releasedAt: string; notified?: true }
  lastCheck?: MutexCheckResult & { at: string }
  failCount?: number
  failNotified?: true
}

/** 持久化在 resource-locks.json 的 mutex 字段（旧文件没有该字段，按空处理） */
export interface MutexLocks {
  nextId: number
  nextPos: number
  holders: MutexHolder[]
  queue: MutexWaiter[]
  states: MutexState[]
}

/** 界面快照里的一个互斥资源 */
export interface MutexView extends MutexResourceDef {
  holder?: MutexHolder
  /** 已按授予顺序排好 */
  queue: MutexWaiter[]
  lastCheck?: MutexState['lastCheck']
}

export const emptyMutexLocks = (): MutexLocks => ({ nextId: 1, nextPos: 1, holders: [], queue: [], states: [] })

export const normalizeMutexLocks = (m: Partial<MutexLocks>): MutexLocks => ({ ...emptyMutexLocks(), ...m })

/** 等待项的键（界面调整顺序用）：`<项目 slug>:<TK-n>` */
export const waiterKey = (w: { project: string; task: string }): string => `${w.project}:${w.task}`

export function validateMutexDef(def: MutexResourceDef, others: readonly MutexResourceDef[] = []): void {
  if (!isMutexId(def.id)) throw new Error(`互斥资源编号应为 MX-n：${def.id}`)
  if (!def.name.trim()) throw new Error('名称不能为空')
  if (def.name.length > 40) throw new Error('名称最多 40 个字')
  if (/[\r\n]/.test(def.name)) throw new Error('名称不能换行')
  if (def.usage.length > 4000) throw new Error('使用说明最多 4000 个字')
  if (!Number.isInteger(def.remindAfterMin) || def.remindAfterMin < 1 || def.remindAfterMin > 1440) throw new Error('占用提醒时长应为 1–1440 分钟')
  if (def.checkCommand !== undefined && def.checkCommand.length > 2000) throw new Error('占用检查命令最多 2000 个字')
  const same = others.find((o) => o.id !== def.id && o.name.toLowerCase() === def.name.toLowerCase())
  if (same) throw new Error(`名称「${def.name}」已被 ${same.id} 使用`)
}

const compareWaiters = (a: MutexWaiter, b: MutexWaiter): number => a.cls - b.cls || a.pos - b.pos

export const mutexQueueOf = (m: Pick<MutexLocks, 'queue'>, resource: string): MutexWaiter[] => m.queue.filter((w) => w.resource === resource).sort(compareWaiters)

export const mutexHolderOf = (m: Pick<MutexLocks, 'holders'>, resource: string): MutexHolder | undefined => m.holders.find((h) => h.resource === resource)

const same = (a: { project: string; task: string }, project: string, task: string): boolean => a.project === project && a.task === task

export const priorityClass = (priority: string): MutexQueueClass => (priority === 'P0' ? 1 : 2)

/** 入队（已在队列里则保留原位置）；分级缺省按优先级 */
export function enqueueWaiter(m: MutexLocks, w: { resource: string; project: string; task: string; priority: string; cls?: MutexQueueClass; resume?: true; held?: string }, now: number): MutexWaiter {
  const old = m.queue.find((x) => x.resource === w.resource && same(x, w.project, w.task))
  if (old) return old
  const out: MutexWaiter = { ...w, cls: w.cls ?? priorityClass(w.priority), pos: m.nextPos++, enqueuedAt: new Date(now).toISOString() }
  m.queue.push(out)
  return out
}

export function dequeueWaiter(m: MutexLocks, resource: string, project: string, task: string): MutexWaiter | undefined {
  const i = m.queue.findIndex((x) => x.resource === resource && same(x, project, task))
  return i < 0 ? undefined : m.queue.splice(i, 1)[0]
}

/** 优先级变化后更新分级：升为 P0 提前，降级回普通；让出后恢复的（0 级）不变 */
export function reclassWaiter(w: MutexWaiter, priority: string): void {
  if (w.priority === priority) return
  const p0Changed = priorityClass(priority) !== priorityClass(w.priority)
  w.priority = priority
  if (p0Changed && w.cls !== 0) w.cls = priorityClass(priority)
}

export function stateOfMutex(m: MutexLocks, resource: string): MutexState {
  let s = m.states.find((x) => x.resource === resource)
  if (!s) {
    s = { resource }
    m.states.push(s)
  }
  return s
}

/** 释放：清掉使用者并记下它（供「释放后仍占用」通知）；不是该任务占用时返回 undefined */
export function releaseHolder(m: MutexLocks, resource: string, project: string, task: string, now: number): MutexHolder | undefined {
  const i = m.holders.findIndex((h) => h.resource === resource && same(h, project, task))
  if (i < 0) return undefined
  const [h] = m.holders.splice(i, 1)
  // 派单后从未确认的 worker 没有机会启动资源，不算使用者
  if (!h.ticket) stateOfMutex(m, resource).lastUser = { project, task, worker: h.worker, releasedAt: new Date(now).toISOString() }
  return h
}

/** 派单失败 / 被收回：撤掉占用，凭原排队凭据回到原位置 */
export function returnTicket(m: MutexLocks, h: MutexHolder): void {
  m.holders = m.holders.filter((x) => x !== h)
  if (h.ticket && !m.queue.some((x) => x.resource === h.resource && same(x, h.project, h.task))) m.queue.push({ ...h.ticket, resume: true })
}

/**
 * 用户调整等待顺序：keys 须恰好包含该资源队列的全部等待项。
 * 沿用原有的位置号按新顺序重排；排到 P0 前面的普通任务同时提到 P0 那一级，保证新顺序生效。
 */
export function reorderWaiters(m: MutexLocks, resource: string, keys: readonly string[]): void {
  const q = mutexQueueOf(m, resource)
  const byKey = new Map(q.map((w) => [waiterKey(w), w]))
  if (keys.length !== q.length || new Set(keys).size !== keys.length || !keys.every((k) => byKey.has(k))) throw new Error('新顺序必须恰好包含队列中的全部任务')
  const next = keys.map((k) => byKey.get(k) as MutexWaiter)
  const stamps = q.map((w) => w.pos).sort((a, b) => a - b)
  next.forEach((w, i) => (w.pos = stamps[i]))
  for (let i = next.length - 2; i >= 0; i--) next[i].cls = Math.min(next[i].cls, next[i + 1].cls) as MutexQueueClass
}

/** 使用者 / 等待者的显示：同项目只写任务号，别的项目带上 slug */
const who = (x: { project: string; task: string }, project: string): string => (x.project === project ? x.task : `${x.project} ${x.task}`)

/** 一个等待项此刻在等什么，如「等本地栈：TK-1 正在使用，前面还有 1 个」 */
export function mutexWaiterText(v: MutexView, project: string, task: string): string {
  const ahead = v.queue.findIndex((w) => same(w, project, task))
  const parts: string[] = []
  if (v.holder) parts.push(`${who(v.holder, project)} 正在使用`)
  else if (v.lastCheck?.status === 'busy') parts.push(`检查发现仍被占用${v.lastCheck.detail ? `（${v.lastCheck.detail}）` : ''}`)
  else if (v.lastCheck?.status === 'failed') parts.push(`占用检查失败${v.lastCheck.detail ? `（${v.lastCheck.detail}）` : ''}`)
  if (ahead > 0) parts.push(`前面还有 ${ahead} 个`)
  if (parts.length === 0) parts.push(v.queue[ahead]?.held ? '已空闲，任务保留本机独占等着' : '已空闲，等合适的空闲 worker')
  return `等${v.name}：${parts.join('，')}`
}

/** 某任务在等的全部互斥资源的说明；没有在排队返回 undefined */
export function mutexWaitText(views: readonly MutexView[] | undefined, project: string, task: string): string | undefined {
  const mine = (views ?? []).filter((v) => v.queue.some((w) => same(w, project, task)))
  return mine.length === 0 ? undefined : mine.map((v) => mutexWaiterText(v, project, task)).join('；')
}

/** 去掉占用检查命令（给 MCP 用：agent 看不到命令原文） */
export const withoutCheckCommand = (v: MutexView): MutexView => {
  const { checkCommand, ...rest } = v
  void checkCommand
  return rest
}

export function formatDuration(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000))
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时${min % 60 ? ` ${min % 60} 分钟` : ''}`
}
