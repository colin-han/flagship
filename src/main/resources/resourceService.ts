import { join } from 'node:path'
import { withLock, writeFileAtomic } from '../store/atomicFile'
export type { ExclusiveDecision, ResourceSnapshot } from '../../shared/resources'
import {
  availabilityOf,
  AVAILABILITY_LABEL,
  defaultResources,
  emptyLocks,
  exclusiveClaim,
  exclusiveFree,
  grantable,
  openAt,
  effectiveClaims,
  formatHM,
  HISTORY_MAX,
  LOCAL_COMPUTE,
  LOCAL_HOST,
  nextWake,
  queueOf,
  sharedState,
  startFromNextNight,
  stepLock,
  suspendRequest,
  validateResourceDef,
  type ExclusiveDecision,
  type ExclusiveRequest,
  type LockEffect,
  type RequestTaskStates,
  type ResourceSnapshot,
  type StepInput,
  type ResourceDef,
  type ResourceLocksFile,
  type ResourceLockState,
  type TaskResourceClaim
} from '../../shared/resources'
import { grantText, type GrantItem } from '../../shared/resourceGrants'
import type { GrantBroker } from './grantBroker'
import {
  emptyMutexLocks,
  mutexHolderOf,
  mutexQueueOf,
  normalizeMutexLocks,
  validateMutexDef,
  DEFAULT_MUTEX_REMIND_MIN,
  type MutexDefInput,
  type MutexLocks,
  type MutexResourceDef,
  type MutexView
} from '../../shared/mutexResources'
import {
  cleanConditionText,
  DEFAULT_CONDITION_INTERVAL_SEC,
  emptyConditionLocks,
  normalizeConditionLocks,
  validateConditionDef,
  type ConditionDef,
  type ConditionInput,
  type ConditionLocks,
  type ConditionSeen,
  type ConditionState,
  type ConditionSubmit
} from '../../shared/conditionResources'
import { asArray, asObject, keptCounter, maxNumber, readDataFile, saveCounter } from '../store/dataFile'

/** 本机级资源定义与锁状态的文件名（放在数据目录根下，本机所有项目共用） */
export const RESOURCES_FILE = 'resources.json'
export const LOCKS_FILE = 'resource-locks.json'
const LOCKS_LOCK = 'resource-locks.lock'

/** 定时推进的最长间隔：即使算不出下一个时刻，也每隔这么久复查一次（防时钟跳变、睡眠唤醒） */
export const RESOURCE_TICK_MAX_MS = 10 * 60_000
/** 同一次推进里连续迁移的上限（防止死循环） */
const MAX_STEPS = 6


/** 活跃的申请（还没结束） */
const ACTIVE = new Set<ExclusiveRequest['status']>(['pending', 'approved', 'running', 'suspended'])


export interface ResourceServiceDeps {
  dataDir: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 某资源当前仍未停下的共享持有者数（worker 会话仍在运行被让出的任务、reviewer 正在合并等） */
  sharedHolders: (resource: string) => Promise<number>
  /** 各队列申请对应任务此刻能否执行（TK-509，授锁前检查）；没有给出的申请按能执行处理 */
  taskStates?: (requests: readonly ExclusiveRequest[]) => Promise<RequestTaskStates>
  /** 正在交回独占的任务停下没有（worker 已收尾、会话不在运行） */
  handbackDone?: (request: ExclusiveRequest) => Promise<boolean>
  /** 执行状态机产生的副作用（挂起 / 恢复任务、通知、中断会话……）；抛错只记日志 */
  apply: (effect: LockEffect, def: ResourceDef) => Promise<void>
  /** 锁状态 / 队列 / 定义变化（广播给所有窗口） */
  onChange: (snap: ResourceSnapshot) => void
  /** 有新的独占申请等待用户确认（弹确认卡） */
  onPending?: (requests: ExclusiveRequest[]) => void
  log?: (msg: string) => void
  /** 授锁前先询问（D-147）；它不生效时按原规则 */
  grants?: GrantBroker
}

/**
 * 资源锁管理器（TK-492，主进程单例）：
 * - 资源定义与锁状态持久化在数据目录（resources.json / resource-locks.json，写锁文件互斥、原子替换），app 重启后恢复；
 * - 按定时器推进锁状态机（可独占期开始、宽限到期、到期提醒、可独占期结束），副作用交给 deps.apply 落到各项目；
 * - 本机所有项目共用这一份状态：派单 / 合并 / 全量测试在各自项目里通过 gate / isShared 查询。
 */
const usageOf = (usage: string | undefined): { usage?: string } => {
  const text = cleanConditionText(usage ?? '')
  return text ? { usage: text } : {}
}

function setUsage(def: ConditionDef, usage: string): void {
  delete def.usage
  Object.assign(def, usageOf(usage))
}

export class ResourceService {
  private defs: ResourceDef[] = defaultResources()
  /** 用户新建的互斥资源（TK-544）；与内置资源存在同一个 resources.json */
  private mutexDefList: MutexResourceDef[] = []
  private conditionDefList: ConditionDef[] = []
  private locks: ResourceLocksFile = emptyLocks()
  private timer: unknown
  private chain: Promise<unknown> = Promise.resolve()
  private disposed = false
  /** 各资源最近一次推进时统计到的共享持有者数（随快照推给界面） */
  private holders: Record<string, number> = {}

  constructor(private readonly deps: ResourceServiceDeps) {}

  private get locksPath(): string {
    return join(this.deps.dataDir, LOCKS_FILE)
  }
  private get defsPath(): string {
    return join(this.deps.dataDir, RESOURCES_FILE)
  }
  private log(msg: string): void {
    ;(this.deps.log ?? ((m: string) => console.log(m)))(`[资源] ${msg}`)
  }

  /** 读入定义与锁状态（不存在则写默认值），然后推进一次 */
  async start(): Promise<void> {
    await this.serial(async () => {
      this.defs = await this.readDefs()
      await withLock(join(this.deps.dataDir, LOCKS_LOCK), async () => {
        this.locks = await this.readLocks()
        await this.writeLocks(this.locks)
      })
    })
    await this.tick()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    this.timer = undefined
  }

  snapshot(): ResourceSnapshot {
    return structuredClone({ resources: this.defs, states: this.defs.map((d) => this.stateOf(d.id)), requests: this.locks.requests, history: this.locks.history, holders: this.holders, mutexes: this.mutexViews() })
  }

  def(resource = LOCAL_COMPUTE): ResourceDef | undefined {
    return this.defs.find((d) => d.id === resource)
  }

  stateOf(resource = LOCAL_COMPUTE): ResourceLockState {
    return this.locks.states.find((s) => s.resource === resource) ?? sharedState(resource)
  }

  /** 资源是否处于共享状态（新的 S 锁可授权） */
  isShared(resource = LOCAL_COMPUTE): boolean {
    return this.stateOf(resource).phase === 'shared'
  }

  /** 资源恢复共享的预计时间文字，如「资源被独占至 08:00」；共享时返回 undefined */
  busyText(resource = LOCAL_COMPUTE): string | undefined {
    const s = this.stateOf(resource)
    if (s.phase === 'shared') return undefined
    const until = s.windowEnd ? formatHM(Date.parse(s.windowEnd)) : undefined
    if (s.phase === 'exclusive') return until ? `资源被独占至 ${until}` : '资源被独占（任务完成后释放）'
    return until ? `资源让出中（独占至 ${until}）` : '资源让出中'
  }

  /** 活跃的独占申请（某项目某任务） */
  activeRequestOf(project: string, task: string): ExclusiveRequest | undefined {
    return this.locks.requests.find((r) => r.project === project && r.task === task && ACTIVE.has(r.status))
  }

  /**
   * 任务此刻不能取得声明的锁的原因（派单用）；能取得返回 undefined。
   * 没有声明 = 共享访问：资源处于共享状态即可。
   */
  gate(project: string, task: { id: string; resources?: TaskResourceClaim[] }): string | undefined {
    for (const c of effectiveClaims(task.resources)) {
      if (!this.def(c.resource)) continue // 互斥资源由 MutexOps 判断
      const s = this.stateOf(c.resource)
      if (c.mode === 'shared') {
        if (s.phase !== 'shared') return this.busyText(c.resource)
        continue
      }
      const r = this.activeRequestOf(project, task.id)
      if (!r) return '独占申请未提交'
      if (r.status === 'pending') return `独占申请 ${r.id} 待用户批准`
      if (s.phase === 'exclusive' && s.request === r.id) continue
      if (r.notBefore && Date.parse(r.notBefore) > this.deps.now()) return `独占申请 ${r.id} 已批准，从 ${new Date(r.notBefore).toLocaleString()} 起排队`
      const def = this.def(c.resource) as ResourceDef
      const mode = availabilityOf(def)
      if (mode === 'never') return `独占申请 ${r.id} 已批准，已禁止独占，等解除`
      const pos = queueOf(this.locks.requests, c.resource).findIndex((x) => x.id === r.id)
      const asking = this.deps.grants?.active ? grantText(this.deps.grants.entry(r.id)) : undefined
      return `独占申请 ${r.id} 排队中${pos >= 0 ? `（第 ${pos + 1} 位）` : ''}${asking ? `，${asking}` : mode === 'window' ? '，等可独占期' : ''}`
    }
    return undefined
  }

  /**
   * 提交独占申请（architect，resource_request 或 task_update(resources=独占)）：按给出的顺序排同一批；
   * 已有活跃申请的任务跳过。返回新建的申请（需要用户在确认卡上批准）。
   */
  async request(project: string, tasks: string[], reason: string, resource = LOCAL_COMPUTE): Promise<ExclusiveRequest[]> {
    if (!this.def(resource)) throw new Error(`未知资源：${resource}`)
    if (tasks.length === 0) throw new Error('至少要有一个任务')
    const created = await this.mutate((f, now) => {
      const out: ExclusiveRequest[] = []
      let batch = ''
      tasks.forEach((task) => {
        if (f.requests.some((r) => r.project === project && r.task === task && ACTIVE.has(r.status))) return
        const id = `XR-${f.nextRequestId++}`
        batch ||= id
        const r: ExclusiveRequest = { id, resource, project, task, order: out.length, batch, reason, status: 'pending', requestedAt: new Date(now).toISOString() }
        f.requests.push(r)
        out.push(r)
      })
      if (out.length > 0) this.history(f, now, resource, `${project} 申请独占：${out.map((r) => `${r.task}（${r.id}）`).join('、')}；理由：${reason}`, out[0].id)
      return out
    })
    if (created.length > 0) this.deps.onPending?.(created)
    return created
  }

  /** 用户在确认卡上的决定（对同一批申请整体生效） */
  async decide(batch: string, decision: ExclusiveDecision): Promise<ExclusiveRequest[]> {
    const def = this.def(LOCAL_COMPUTE)
    const out = await this.mutate((f, now) => {
      const rs = f.requests.filter((r) => r.batch === batch && r.status === 'pending')
      if (rs.length === 0) throw new Error(`没有待确认的独占申请 ${batch}`)
      const at = new Date(now).toISOString()
      const notBefore = decision === 'approveFromNextNight' && def ? startFromNextNight(def.exclusiveWindows, now) : null
      for (const r of rs) {
        r.status = decision === 'reject' ? 'rejected' : 'approved'
        r.decidedAt = at
        if (notBefore !== null) r.notBefore = new Date(notBefore).toISOString()
        if (decision === 'reject') r.endedAt = at
      }
      const what = decision === 'reject' ? '拒绝' : decision === 'approve' ? '批准' : '批准（从明晚开始）'
      this.history(f, now, rs[0].resource, `用户${what}独占申请：${rs.map((r) => `${r.project} ${r.task}`).join('、')}`, rs[0].id)
      return rs.map((r) => ({ ...r }))
    })
    await this.tick()
    return out
  }

  /** 撤回 / 取消申请（project 给出时只能撤回该项目的） */
  async cancel(id: string, opts: { project?: string; note?: string } = {}): Promise<ExclusiveRequest> {
    const out = await this.mutate((f, now) => {
      const r = f.requests.find((x) => x.id === id)
      if (!r) throw new Error(`没有独占申请 ${id}`)
      if (opts.project !== undefined && r.project !== opts.project) throw new Error(`独占申请 ${id} 不属于本项目`)
      if (!ACTIVE.has(r.status)) throw new Error(`独占申请 ${id} 已是 ${r.status}，不能撤回`)
      r.status = 'cancelled'
      r.endedAt = new Date(now).toISOString()
      r.note = opts.note ?? '申请方撤回'
      this.history(f, now, r.resource, `${r.project} ${r.task} 的独占申请 ${r.id} 已取消（${r.note}）`, r.id)
      return { ...r }
    })
    await this.tick()
    return out
  }

  /**
   * 任务状态变化（任一项目）：结束（merged / done / cancelled / review 之后合并）时结束它的申请；
   * 资源声明改回共享时撤回申请。
   */
  async taskChanged(project: string, task: { id: string; status: string; resources?: TaskResourceClaim[] }): Promise<void> {
    const r = this.activeRequestOf(project, task.id)
    if (!r) return
    const finished = task.status === 'merged' || task.status === 'released' || task.status === 'done' || task.status === 'cancelled'
    if (finished) {
      await this.mutate((f, now) => {
        const x = f.requests.find((y) => y.id === r.id)
        if (!x || !ACTIVE.has(x.status)) return
        const wasRunning = x.status === 'running'
        x.status = wasRunning || task.status !== 'cancelled' ? 'done' : 'cancelled'
        x.endedAt = new Date(now).toISOString()
        x.note = `任务 ${task.status}`
        this.history(f, now, x.resource, `${x.project} ${x.task} 已结束（${task.status}），独占申请 ${x.id} ${x.status === 'done' ? '完成' : '取消'}`, x.id)
      })
      await this.tick()
    } else if (!exclusiveClaim(task.resources, r.resource)) {
      await this.cancel(r.id, { note: '资源声明改回共享' })
    }
  }

  /** 修改资源定义（设置页 / 左栏）：独占时段模式、可独占期、让出宽限、到期提醒；改完立即推进一次 */
  async updateDef(resource: string, patch: Partial<Pick<ResourceDef, 'availability' | 'exclusiveWindows' | 'preemptGraceMin' | 'expiryWarnMin'>>): Promise<ResourceDef> {
    const out = await this.serial(() => this.saveDef(resource, patch))
    await this.tick()
    this.deps.onChange(this.snapshot()) // 定义变了：设置页立即显示新值（tick 只在状态迁移时才广播）
    return out
  }

  /** 只能在串行队列里调用 */
  private async saveDef(resource: string, patch: Partial<ResourceDef>): Promise<ResourceDef> {
    const defs = await this.readDefs()
    const i = defs.findIndex((d) => d.id === resource)
    if (i < 0) throw new Error(`未知资源：${resource}`)
    const next: ResourceDef = { ...defs[i], ...patch }
    validateResourceDef(next)
    defs[i] = next
    await this.writeDefs(defs, this.mutexDefList)
    this.defs = defs
    return structuredClone(next)
  }

  /** 调整独占队列顺序（设置页）：ids 为该资源队列的新顺序（须包含队列全部申请） */
  async reorder(resource: string, ids: string[]): Promise<void> {
    await this.mutate((f, now) => {
      const q = queueOf(f.requests, resource)
      if (q.length !== ids.length || !q.every((r) => ids.includes(r.id))) throw new Error('新顺序必须恰好包含队列中的全部申请')
      // 沿用原有的批准时间序列，按新顺序重新分配；同一批内 order 归零后按位置区分
      // 批准时间相同（同一批）时逐个加 1ms，保证新顺序严格递增
      const stamps = q.map((r) => Date.parse(r.decidedAt ?? new Date(now).toISOString())).sort((a, b) => a - b)
      for (let k = 1; k < stamps.length; k++) stamps[k] = Math.max(stamps[k], stamps[k - 1] + 1)
      ids.forEach((id, k) => {
        const r = f.requests.find((x) => x.id === id) as ExclusiveRequest
        r.decidedAt = new Date(stamps[k]).toISOString()
        r.batch = r.id
        r.order = 0
      })
      this.history(f, now, resource, `独占队列调整为：${ids.join(' → ')}`)
    })
    await this.tick()
  }

  /** 授了锁但任务缺别的资源跑不起来（TK-592）：申请退回队列，让出独占；资源可取得后按原顺序重新授权 */
  async requeue(id: string, note: string): Promise<void> {
    await this.mutate((f, now) => {
      const r = f.requests.find((x) => x.id === id)
      if (!r || r.status !== 'running') return
      f.requests = f.requests.map((x) => (x === r ? suspendRequest(r, note) : x))
      this.history(f, now, r.resource, `${r.project} ${r.task} ${note}，独占退回队列`, id)
    })
    // 不在这里等：调用方可能正处在 tick 的副作用里
    void this.tick()
  }

  /**
   * 立即结束独占（设置页，二次确认后）：持锁申请挂起回队列，本可独占期内不再授权（顺延到下一晚）。
   * 「随时」下没有下一晚可顺延：改为切到「禁止」，免得刚结束又马上授权。
   */
  async endExclusiveNow(resource = LOCAL_COMPUTE): Promise<void> {
    const def = this.def(resource)
    const always = !!def && availabilityOf(def) === 'always'
    if (always) await this.serial(() => this.saveDef(resource, { availability: 'never' }))
    await this.mutate((f, now) => {
      const next = def && !always ? startFromNextNight(def.exclusiveWindows, now) : null
      f.requests = f.requests.map((r) => (r.resource === resource && r.status === 'running' ? suspendRequest(r, '用户立即结束独占') : r))
      for (const r of f.requests) {
        if (r.resource !== resource) continue
        if ((r.status === 'approved' || r.status === 'suspended') && next !== null) r.notBefore = new Date(next).toISOString()
      }
      this.history(f, now, resource, always ? '用户立即结束独占；独占时段切换为「禁止」' : '用户立即结束独占；队列顺延到下一个可独占期')
    })
    await this.tick()
  }

  /**
   * 推进状态机：读最新文件 → 按持有者数迁移（连续迁移直到没有新副作用）→ 写回 → 依次执行副作用 → 排下一次定时。
   * 外部在相关事件（任务结束、会话空闲、合并结束）与周期循环里调用。
   */
  tick(): Promise<void> {
    return this.serial(async () => {
      if (this.disposed) return
      for (let i = 0; i < MAX_STEPS; i++) {
        const effects: { effect: LockEffect; def: ResourceDef }[] = []
        const holders = new Map<string, number>()
        for (const d of this.defs) holders.set(d.id, await this.deps.sharedHolders(d.id).catch(() => 0))
        const holdersChanged = JSON.stringify(this.holders) !== JSON.stringify(Object.fromEntries(holders))
        this.holders = Object.fromEntries(holders)
        const grants = this.deps.grants
        await grants?.refresh()
        const leaving = this.locks.requests.find((r) => r.status === 'running' && r.handback)
        const handbackDone = leaving !== undefined && ((await this.deps.handbackDone?.(leaving).catch(() => false)) ?? true)
        await withLock(join(this.deps.dataDir, LOCKS_LOCK), async () => {
          const f = await this.readLocks()
          const now = this.deps.now()
          const queued = f.requests.filter((r) => r.status === 'approved' || r.status === 'suspended')
          const taskStates: RequestTaskStates = queued.length > 0 ? ((await this.deps.taskStates?.(queued).catch((): RequestTaskStates => ({}))) ?? {}) : {}
          for (const def of this.defs) {
            const state = f.states.find((s) => s.resource === def.id) ?? sharedState(def.id)
            const step = { def, state, requests: f.requests, now, sharedHolders: holders.get(def.id) ?? 0, taskStates, handbackDone }
            const o = stepLock(grants?.active ? { ...step, approval: this.consult(grants, step) } : step)
            f.requests = o.requests
            f.states = [...f.states.filter((s) => s.resource !== def.id), o.state]
            for (const e of o.effects) {
              effects.push({ effect: e, def })
              const text = effectText(e)
              if (text) this.history(f, now, def.id, text, 'request' in e ? e.request.id : undefined)
            }
          }
          if (JSON.stringify(f) !== JSON.stringify(this.locks)) await this.writeLocks(f)
          this.locks = f
        })
        for (const { effect } of effects) if (effect.kind === 'yieldStart' || effect.kind === 'grant') grants?.consume(effect.request.id)
        if (effects.length > 0 || holdersChanged) this.deps.onChange(this.snapshot())
        for (const { effect, def } of effects) {
          this.log(effectText(effect) ?? effect.kind)
          await this.deps.apply(effect, def).catch((e: unknown) => this.log(`执行 ${effect.kind} 失败：${e instanceof Error ? e.message : String(e)}`))
        }
        if (effects.length === 0) break
      }
      this.schedule()
    })
  }

  /** 把此刻能授锁的申请报给询问方，取回已同意的 */
  private consult(grants: GrantBroker, step: Pick<StepInput, 'def' | 'state' | 'requests' | 'now' | 'taskStates'>): NonNullable<StepInput['approval']> {
    const { ready, checking } = grantable(step)
    const queue = queueOf(step.requests, step.def.id).map((r) => r.id)
    for (const r of queueOf(step.requests, step.def.id)) if (r.joint?.deferred) grants.adopt(grantItem(r), r.joint.deferred)
    grants.sync('exclusive', { alive: new Set(queue), ready: ready.map(grantItem), hold: new Set(checking.map((r) => r.id)) })
    return { allowed: grants.allowed('exclusive', queue), waiting: [...ready, ...checking].some((r) => grants.pending(r.id)) }
  }

  /** 用户要「现在就给」时核对硬条件；不能给就抛出原因 */
  async grantableNow(id: string): Promise<GrantItem> {
    const r = this.locks.requests.find((x) => x.id === id)
    if (!r || (r.status !== 'approved' && r.status !== 'suspended')) throw new Error(`独占申请 ${id} 没有在等发放`)
    const def = this.def(r.resource) as ResourceDef
    const now = this.deps.now()
    const state = this.stateOf(def.id)
    if (!exclusiveFree(state, this.locks.requests)) throw new Error(`现在还不能给：${this.busyText(def.id) ?? '资源正在使用'}`)
    if (!openAt(def, now)) throw new Error(`现在还不能给：不在独占时段内（当前设置：${AVAILABILITY_LABEL[availabilityOf(def)]}）`)
    if (r.notBefore && Date.parse(r.notBefore) > now) throw new Error(`现在还不能给：你批准时选了从 ${new Date(r.notBefore).toLocaleString()} 开始`)
    const taskStates = (await this.deps.taskStates?.([r])) ?? {}
    const { ready, checking } = grantable({ def, state, requests: this.locks.requests, now, taskStates })
    if (![...ready, ...checking].some((x) => x.id === id)) {
      const st = taskStates[id]
      throw new Error(`现在还不能给：${r.task} 不能执行${st?.state === 'blocked' ? `（${st.detail}）` : ''}`)
    }
    return grantItem(r)
  }

  private schedule(): void {
    if (this.disposed) return
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    const now = this.deps.now()
    let wake = now + RESOURCE_TICK_MAX_MS
    for (const d of this.defs) {
      const w = nextWake(d, this.stateOf(d.id), this.locks.requests, now)
      if (w !== null) wake = Math.min(wake, w)
    }
    this.timer = this.deps.setTimer(() => {
      this.timer = undefined
      void this.tick()
    }, Math.max(1000, wake - now))
  }

  /** 读-改-写锁文件（带文件锁），然后广播 */
  private async mutate<T>(fn: (f: ResourceLocksFile, now: number) => T): Promise<T> {
    const out = await this.serial(() =>
      withLock(join(this.deps.dataDir, LOCKS_LOCK), async () => {
        const f = await this.readLocks()
        const r = fn(f, this.deps.now())
        await this.writeLocks(f)
        this.locks = f
        return r
      })
    )
    this.deps.onChange(this.snapshot())
    return out
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  private history(f: ResourceLocksFile, now: number, resource: string, text: string, request?: string): void {
    f.history.push({ at: new Date(now).toISOString(), resource, text, ...(request ? { request } : {}) })
    // 按资源分别限长：互斥资源申请频繁，不能把独占锁的记录挤掉
    let extra = f.history.filter((x) => x.resource === resource).length - HISTORY_MAX
    if (extra > 0) f.history = f.history.filter((x) => x.resource !== resource || extra-- <= 0)
  }

  // ---------- 互斥资源（TK-544）：定义与持久化；授予 / 释放的规则在 MutexOps ----------

  mutexDefs(): readonly MutexResourceDef[] {
    return this.mutexDefList
  }

  mutexDef(id: string): MutexResourceDef | undefined {
    return this.mutexDefList.find((d) => d.id === id)
  }

  /** 当前占用与队列（只读；修改用 mutateMutex） */
  mutexLocks(): MutexLocks {
    return this.locks.mutex ?? emptyMutexLocks()
  }

  mutexViews(): MutexView[] {
    const m = this.mutexLocks()
    return this.mutexDefList.map((d) => {
      const holder = mutexHolderOf(m, d.id)
      const lastCheck = m.states.find((s) => s.resource === d.id)?.lastCheck
      return { ...d, queue: mutexQueueOf(m, d.id), ...(holder ? { holder } : {}), ...(lastCheck ? { lastCheck } : {}) }
    })
  }

  /**
   * 读-改-写互斥资源的占用与队列，有变化才写回并广播。
   * 只用文件锁、不进串行队列：派单检查会在独占锁副作用（tick 的 apply，已占着串行队列）里执行，进队列会互等。
   */
  async mutateMutex<T>(fn: (m: MutexLocks, now: number, history: (resource: string, text: string) => void, requests: ExclusiveRequest[]) => T | Promise<T>): Promise<T> {
    let changed = false
    const out = await withLock(join(this.deps.dataDir, LOCKS_LOCK), async () => {
      const f = await this.readLocks()
      const before = JSON.stringify(f)
      const now = this.deps.now()
      const m = (f.mutex ??= emptyMutexLocks())
      const r = await fn(m, now, (resource, text) => this.history(f, now, resource, text), f.requests)
      if (JSON.stringify(f) !== before) {
        await this.writeLocks(f)
        this.locks = f
        changed = true
      }
      return r
    })
    if (changed) this.deps.onChange(this.snapshot())
    return out
  }

  async createMutex(input: MutexDefInput): Promise<MutexResourceDef> {
    return this.editMutexDefs((defs, m) => {
      const command = input.checkCommand?.trim()
      const def: MutexResourceDef = { id: `MX-${m.nextId}`, host: LOCAL_HOST, kind: 'mutex', name: input.name.trim(), usage: input.usage?.trim() ?? '', remindAfterMin: input.remindAfterMin ?? DEFAULT_MUTEX_REMIND_MIN, ...(command ? { checkCommand: command } : {}) }
      validateMutexDef(def, defs)
      m.nextId += 1
      return { defs: [...defs, def], result: def }
    })
  }

  async updateMutex(id: string, patch: Partial<MutexDefInput>): Promise<MutexResourceDef> {
    return this.editMutexDefs((defs, m) => {
      const cur = defs.find((d) => d.id === id)
      if (!cur) throw new Error(`没有互斥资源 ${id}`)
      const next: MutexResourceDef = { ...cur, name: (patch.name ?? cur.name).trim(), usage: (patch.usage ?? cur.usage).trim(), remindAfterMin: patch.remindAfterMin ?? cur.remindAfterMin }
      const command = (patch.checkCommand ?? cur.checkCommand)?.trim()
      if (command) next.checkCommand = command
      else delete next.checkCommand
      validateMutexDef(next, defs)
      if (next.checkCommand !== cur.checkCommand) {
        // 换了命令：旧命令的检查结果与失败计数作废
        const s = m.states.find((x) => x.resource === id)
        if (s) {
          delete s.lastCheck
          delete s.failCount
          delete s.failNotified
        }
      }
      return { defs: defs.map((d) => (d.id === id ? next : d)), result: next }
    })
  }

  /** 删除：被占用或有任务在等时拒绝 */
  async removeMutex(id: string): Promise<void> {
    await this.editMutexDefs((defs, m) => {
      const cur = defs.find((d) => d.id === id)
      if (!cur) throw new Error(`没有互斥资源 ${id}`)
      const holder = mutexHolderOf(m, id)
      if (holder) throw new Error(`「${cur.name}」正被 ${holder.project} ${holder.task} 使用，不能删除`)
      const waiting = mutexQueueOf(m, id)
      if (waiting.length > 0) throw new Error(`还有 ${waiting.length} 个任务在等「${cur.name}」，不能删除`)
      m.states = m.states.filter((s) => s.resource !== id)
      return { defs: defs.filter((d) => d.id !== id), result: undefined }
    })
  }

  /** 改定义与改占用在同一把文件锁里：删除检查与申请不会交错 */
  private async editMutexDefs<T>(fn: (defs: MutexResourceDef[], m: MutexLocks) => { defs: MutexResourceDef[]; result: T }): Promise<T> {
    const out = await this.serial(() =>
      this.mutateMutex(async (m) => {
        const r = fn(structuredClone(this.mutexDefList), m)
        await this.writeDefs(this.defs, r.defs)
        this.mutexDefList = r.defs
        return structuredClone(r.result)
      })
    )
    this.deps.onChange(this.snapshot())
    return out
  }

  private parseConditionDefs(parsed: unknown): ConditionDef[] {
    const out: ConditionDef[] = []
    for (const x of Array.isArray(parsed) ? (parsed as ConditionDef[]) : []) {
      if (x?.kind !== 'condition') continue
      try {
        validateConditionDef(x, out)
        out.push(x)
      } catch (e) {
        this.log(`${RESOURCES_FILE} 中 ${x.id} 的定义无效，忽略：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return out
  }

  // ---------- 条件资源（D-136）：定义与状态持久化；检查与挂起的规则在 ConditionOps ----------

  conditionDefs(): readonly ConditionDef[] {
    return this.conditionDefList
  }

  conditionDef(id: string): ConditionDef | undefined {
    return this.conditionDefList.find((d) => d.id === id)
  }

  conditionLocks(): ConditionLocks {
    return this.locks.condition ?? emptyConditionLocks()
  }

  async setConditionState(state: ConditionState, text: string): Promise<void> {
    await this.mutate((f, now) => {
      const c = (f.condition ??= emptyConditionLocks())
      c.states = [...c.states.filter((s) => s.resource !== state.resource), state]
      this.history(f, now, state.resource, text)
    })
  }

  async createCondition(input: ConditionInput): Promise<ConditionDef> {
    return this.editConditionDefs((defs, c) => {
      const script = input.script?.trim()
      if (!script) throw new Error('检查脚本不能为空')
      const def: ConditionDef = { id: `CD-${c.nextId++}`, host: LOCAL_HOST, kind: 'condition', name: input.name.trim(), intervalSec: input.intervalSec ?? DEFAULT_CONDITION_INTERVAL_SEC, script, ...usageOf(input.usage) }
      return { defs: [...defs, def], result: def }
    })
  }

  async updateCondition(id: string, patch: Partial<ConditionInput>): Promise<ConditionDef> {
    return this.editConditionDefs((defs, c) => {
      const cur = defs.find((d) => d.id === id)
      if (!cur) throw new Error(`没有条件资源 ${id}`)
      const script = (patch.script ?? cur.script)?.trim()
      const next: ConditionDef = { ...cur, name: (patch.name ?? cur.name).trim(), intervalSec: patch.intervalSec ?? cur.intervalSec }
      if (script) next.script = script
      else if (patch.script !== undefined) throw new Error('检查脚本不能为空')
      if (patch.usage !== undefined) setUsage(next, patch.usage)
      // 换了脚本：旧脚本得出的状态作废
      if (next.script !== cur.script) c.states = c.states.filter((s) => s.resource !== id)
      return { defs: defs.map((d) => (d.id === id ? next : d)), result: next }
    })
  }

  async removeCondition(id: string): Promise<void> {
    await this.editConditionDefs((defs, c) => {
      if (!defs.some((d) => d.id === id)) throw new Error(`没有条件资源 ${id}`)
      c.states = c.states.filter((s) => s.resource !== id)
      return { defs: defs.filter((d) => d.id !== id), result: undefined }
    })
  }

  /** Architect 提交：脚本、名称、间隔只写到 pending，批准前不生效；说明直接生效 */
  async proposeCondition(input: ConditionSubmit): Promise<ConditionDef> {
    return this.editConditionDefs((defs, c) => {
      const cur = input.id ? defs.find((d) => d.id === input.id) : undefined
      if (input.id && !cur) throw new Error(`没有条件资源 ${input.id}`)
      const replace = (def: ConditionDef): { defs: ConditionDef[]; result: ConditionDef } => ({ defs: cur ? defs.map((d) => (d.id === def.id ? def : d)) : [...defs, def], result: def })
      if (input.script === undefined) {
        const name = input.name?.trim()
        const changesOther = (!!name && name !== cur?.name && name !== cur?.pending?.name) || (input.intervalSec !== undefined && input.intervalSec !== cur?.intervalSec && input.intervalSec !== cur?.pending?.intervalSec)
        if (!cur || input.usage === undefined || changesOther) throw new Error('新建资源、改名称或检查间隔都要同时传检查脚本 script；只有带 id 改说明 usage 时可以不传')
        const def = { ...cur }
        setUsage(def, input.usage)
        return replace(def)
      }
      const script = input.script.trim()
      if (!script) throw new Error('检查脚本不能为空')
      const name = (input.name || cur?.name || '').trim()
      const intervalSec = input.intervalSec ?? cur?.intervalSec ?? DEFAULT_CONDITION_INTERVAL_SEC
      const pending = { script, name, intervalSec, submittedAt: new Date(this.deps.now()).toISOString() }
      const def: ConditionDef = cur ? { ...cur, pending } : { id: `CD-${c.nextId++}`, host: LOCAL_HOST, kind: 'condition', name, intervalSec, pending }
      if (input.usage !== undefined) setUsage(def, input.usage)
      return replace(def)
    })
  }

  /** 用户批准 / 拒绝；seen 是用户看到的那份内容，对不上说明又改过了 */
  async decideCondition(id: string, seen: ConditionSeen, approve: boolean): Promise<void> {
    await this.editConditionDefs((defs, c) => {
      const cur = defs.find((d) => d.id === id)
      if (!cur?.pending) throw new Error(`${id} 没有等批准的脚本`)
      if (cur.pending.script !== seen.script || cur.pending.name !== seen.name || cur.pending.intervalSec !== seen.intervalSec) throw new Error('提交的内容在你查看之后又改过了，请重新查看')
      const { pending, ...rest } = cur
      const next: ConditionDef = approve ? { ...rest, name: pending.name, intervalSec: pending.intervalSec, script: pending.script } : rest
      if (approve && next.script !== cur.script) c.states = c.states.filter((s) => s.resource !== id)
      return { defs: defs.map((d) => (d.id === id ? next : d)), result: undefined }
    })
  }

  private async editConditionDefs<T>(fn: (defs: ConditionDef[], c: ConditionLocks) => { defs: ConditionDef[]; result: T }): Promise<T> {
    return this.serial(() =>
      withLock(join(this.deps.dataDir, LOCKS_LOCK), async () => {
        const f = await this.readLocks()
        const c = (f.condition ??= emptyConditionLocks())
        const r = fn(structuredClone(this.conditionDefList), c)
        for (const d of r.defs) validateConditionDef(d, r.defs)
        await this.writeDefs(this.defs, this.mutexDefList, r.defs)
        await this.writeLocks(f)
        this.locks = f
        this.conditionDefList = r.defs
        return structuredClone(r.result)
      })
    )
  }

  private async writeDefs(defs: readonly ResourceDef[], mutexes: readonly MutexResourceDef[], conditions: readonly ConditionDef[] = this.conditionDefList): Promise<void> {
    await writeFileAtomic(this.defsPath, `${JSON.stringify([...defs, ...mutexes, ...conditions], null, 2)}\n`)
  }

  private parseMutexDefs(parsed: unknown): MutexResourceDef[] {
    const out: MutexResourceDef[] = []
    for (const x of Array.isArray(parsed) ? (parsed as MutexResourceDef[]) : []) {
      if (x?.kind !== 'mutex') continue
      try {
        validateMutexDef(x, out)
        out.push(x)
      } catch (e) {
        this.log(`${RESOURCES_FILE} 中 ${x.id} 的定义无效，忽略：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return out
  }

  private async readDefs(): Promise<ResourceDef[]> {
    const parsed = (await readDataFile(this.defsPath, asArray)) as ResourceDef[] | undefined
    if (parsed !== undefined) {
      this.mutexDefList = this.parseMutexDefs(parsed)
      this.conditionDefList = this.parseConditionDefs(parsed)
      const defs = defaultResources().map((d) => {
        const saved = Array.isArray(parsed) ? parsed.find((x) => x?.id === d.id) : undefined
        if (!saved) return d
        const merged: ResourceDef = { ...d, ...(saved.availability ? { availability: saved.availability } : {}), exclusiveWindows: saved.exclusiveWindows ?? d.exclusiveWindows, preemptGraceMin: saved.preemptGraceMin ?? d.preemptGraceMin, expiryWarnMin: saved.expiryWarnMin ?? d.expiryWarnMin }
        try {
          validateResourceDef(merged)
          return merged
        } catch (e) {
          this.log(`${RESOURCES_FILE} 中 ${d.id} 的定义无效，改用默认值：${e instanceof Error ? e.message : String(e)}`)
          return d
        }
      })
      return defs
    }
    const defs = defaultResources()
    await writeFileAtomic(this.defsPath, `${JSON.stringify(defs, null, 2)}\n`)
    return defs
  }

  private async readLocks(): Promise<ResourceLocksFile> {
    const f = (await readDataFile(this.locksPath, asObject, (raw) => saveCounter(this.locksPath, Math.max(maxNumber(raw, /"nextRequestId":\s*(\d+)/g), maxNumber(raw, /"XR-(\d+)"/g) + 1)))) as Partial<ResourceLocksFile> | undefined
    const nextRequestId = await keptCounter(this.locksPath, f?.nextRequestId ?? 1)
    if (f === undefined) return { ...emptyLocks(), nextRequestId }
    return { version: 1, nextRequestId, requests: f.requests ?? [], states: f.states ?? [], history: f.history ?? [], ...(f.mutex ? { mutex: normalizeMutexLocks(f.mutex) } : {}), ...(f.condition ? { condition: normalizeConditionLocks(f.condition) } : {}) }
  }

  private async writeLocks(f: ResourceLocksFile): Promise<void> {
    await saveCounter(this.locksPath, f.nextRequestId)
    await writeFileAtomic(this.locksPath, `${JSON.stringify(f, null, 2)}\n`)
  }
}

const grantItem = (r: ExclusiveRequest): GrantItem => ({ key: r.id, kind: 'exclusive', project: r.project, task: r.task, resources: [r.resource, ...(r.joint?.mutexes ?? [])], reason: r.reason, ...(r.joint ? { joint: true } : {}) })

/** 副作用的历史文字 */
export function effectText(e: LockEffect): string | undefined {
  switch (e.kind) {
    case 'yieldStart':
      return `进入让出中：为 ${e.request.project} ${e.request.task}（${e.request.id}）让出，宽限到 ${formatHM(e.graceEnd)}`
    case 'interruptShared':
      return '让出宽限到期：中断仍在运行的共享会话的当前一轮'
    case 'grant':
      return `授权独占给 ${e.request.project} ${e.request.task}（${e.request.id}），${e.windowEnd === null ? '任务完成前一直独占' : `至 ${formatHM(e.windowEnd)}`}`
    case 'expiryWarn':
      return `可独占期将于 ${formatHM(e.windowEnd)} 结束，已提醒 ${e.request.project} ${e.request.task} 收尾`
    case 'handedBack':
      return `${e.request.project} ${e.request.task} 交回独占${e.forced ? '（宽限到期，强制释放）' : ''}：和 ${e.request.joint?.mutexes.join('、') ?? '互斥资源'} 一起重新排队`
    case 'windowEnd':
      return `可独占期结束：${e.request.project} ${e.request.task} 未完成，挂起并回到队列`
    case 'release':
      return '资源回到共享状态'
    case 'pendingMissed':
      return `可独占期结束时仍未批准的申请顺延：${e.requests.map((r) => `${r.project} ${r.task}`).join('、')}`
    case 'taskSkipped':
      return `跳过独占申请 ${e.request.id}（${e.request.project} ${e.request.task}）：任务仍处于挂起（${e.detail}），不为它让出机器`
    case 'requestEnded':
      return `独占申请 ${e.request.id}（${e.request.project} ${e.request.task}）收尾：任务已${e.taskStatus}，不让出`
  }
}
