import { join } from 'node:path'
import {
  emptyGrants,
  GRANT_ANSWER_MS,
  GRANT_BATCH_MS,
  GRANT_LOG_MAX,
  GRANT_REASK_MS,
  type GrantAction,
  type GrantAnswer,
  type GrantAnswerResult,
  type GrantArbiter,
  type GrantAskWhy,
  type GrantDeferral,
  type GrantEntry,
  type GrantInquiry,
  type GrantItem,
  type GrantKey,
  type GrantKind,
  type GrantsFile,
  type GrantsView,
  type GrantWait
} from '../../shared/resourceGrants'
import { LOCAL_COMPUTE } from '../../shared/resources'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import { asObject, readDataFile } from '../store/dataFile'

export const GRANTS_FILE = 'resource-grants.json'

export interface GrantBrokerDeps {
  dataDir: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 两个开关都打开 */
  enabled: () => boolean
  /** 任务结束没有；项目或任务不存在返回 undefined */
  taskState: (project: string, task: string) => Promise<'open' | 'ended' | undefined>
  /** 资源此刻空着没有；不存在返回 undefined */
  resourceFree: (id: string) => boolean | undefined
  /** 有答复、条件满足或开关变了：重新推进独占和互斥资源的发放 */
  kick: () => void
  /** 重试后仍没有答复（同一次询问只调用一次） */
  onUnanswered: (entries: GrantEntry[]) => void
  onChange: () => void
}

/** 用户点的最先，其次按调度方给出的先后，没答复而放行的按队列 */
const RANK = { user: 0, arbiter: 1, timeout: 2 } as const

const iso = (ms: number): string => new Date(ms).toISOString()

/** 持有独占的任务最晚等到什么时候（整机都在等它）：第一次询问起两个答复时限 */
const holdLimit = (e: GrantEntry): number | undefined => (e.holding && e.holdSince ? Date.parse(e.holdSince) + 2 * GRANT_ANSWER_MS : undefined)

/** 这次等待有了结果，下次重新计时 */
function endWaiting(e: GrantEntry): void {
  delete e.holdSince
  delete e.warned
  delete e.released
}

/**
 * 发放资源前的询问（docs/requirements/resources.md §6.6）。
 *
 * - 只管「问、等答复、记条件」。硬条件由发放方（ResourceService、MutexOps）判断：它们每次推进都用 {@link sync}
 *   报告此刻能发放的申请，再按 {@link allowed} 发放，发放后 {@link consume}。
 * - 内存里的状态是准的，变化后落盘；发出询问前先写完盘，app 中途退出时重启后会重发。
 * - 没接入调度方或开关关闭时 {@link active} 为 false，发放方不走这里。
 */
export class GrantBroker {
  private f: GrantsFile = emptyGrants()
  private arbiter: GrantArbiter | undefined
  private timer: unknown
  private flushAt: number | undefined
  private started = false
  private disposed = false

  constructor(private readonly d: GrantBrokerDeps) {}

  private get path(): string {
    return join(this.d.dataDir, GRANTS_FILE)
  }

  /** 要在 start 之前接入：启动时没有调度方，等于开关关闭 */
  setArbiter(a: GrantArbiter | undefined): void {
    this.arbiter = a
    if (this.started) this.settingsChanged()
  }

  get active(): boolean {
    return this.started && !this.disposed && this.arbiter !== undefined && this.d.enabled()
  }

  async start(): Promise<void> {
    let corrupt = false
    try {
      const saved = await readDataFile(this.path, asObject, () => (corrupt = true))
      if (saved) this.f = { ...emptyGrants(), ...(saved as Partial<GrantsFile>) }
    } catch (e) {
      console.error(`[资源] ${e instanceof Error ? e.message : String(e)}`)
      corrupt = true
    }
    if (corrupt) this.f = { ...emptyGrants(), nextVersion: this.d.now() } // 版本不能和丢掉的重复，否则旧答复会被当成新的
    this.started = true
    if (!this.active) this.clear()
    if (this.f.entries.some((e) => e.phase === 'new')) this.flushAt = this.d.now() + GRANT_BATCH_MS
    await this.refresh()
    this.schedule()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) this.d.clearTimer(this.timer)
    this.timer = undefined
  }

  /** 开关变了：关闭时放弃全部待定的询问，发放方随即按现有规则处理 */
  settingsChanged(): void {
    if (!this.started) return
    if (!this.active) this.clear()
    this.schedule()
    this.d.kick()
  }

  private clear(): void {
    if (this.f.entries.length === 0) return
    for (const e of this.f.entries) if (e.phase !== 'idle') this.log(e, 'off', '协调者不再安排资源，按现有规则处理')
    this.f.entries = []
    this.flushAt = undefined
    void this.changed()
  }

  view(): GrantsView {
    return structuredClone({ active: this.active, entries: this.f.entries.filter((e) => e.phase !== 'idle'), log: this.f.log })
  }

  entry(key: GrantKey): GrantEntry | undefined {
    return this.f.entries.find((e) => e.key === key)
  }

  // ---------- 发放方调用 ----------

  /**
   * 报告一类申请的现状：alive = 还在队列里的，按队列先后（询问里也按这个顺序列出）；ready = 此刻满足硬条件的；hold = 暂时判断不了、保持原样的（如占用检查还在跑）。
   * 新出现的、等的条件已满足的进入下一次询问；不再满足硬条件的作废，满足后重新问。
   * 互斥资源正在询问的申请例外：空闲 worker 来来去去，先留着，到该重发时仍不满足才作废。
   */
  sync(kind: GrantKind, s: { alive: ReadonlySet<GrantKey>; ready: readonly GrantItem[]; hold?: ReadonlySet<GrantKey> }): void {
    const before = JSON.stringify(this.f.entries)
    const ready = new Map(s.ready.map((i) => [i.key, i]))
    this.f.entries = this.f.entries.filter((e) => e.kind !== kind || s.alive.has(e.key))
    for (const e of this.f.entries) {
      if (e.kind !== kind || ready.has(e.key) || s.hold?.has(e.key)) continue
      if (e.phase === 'asking' && kind === 'mutex') e.away = true
      else if (e.phase === 'new' || e.phase === 'asking' || e.phase === 'allowed') this.invalidate(e)
    }
    for (const item of ready.values()) {
      const e = this.entry(item.key)
      if (e) {
        // 要的资源变多了：之前的询问和答复不包括新的，重新问
        const more = item.resources.some((r) => !e.resources.includes(r))
        delete e.holding
        delete e.joint
        delete e.away
        Object.assign(e, item)
        // 放行过（哪怕后来撤回）又多要资源，是一次新的等待；没放行过的沿用原来的总时限
        if (!e.holding || (more && e.released)) endWaiting(e)
        if (more && e.phase !== 'idle' && e.phase !== 'new') {
          e.why = 'changed'
          this.queue(e, item)
        }
      }
      if (this.needsAsk(item.key)) this.queue(e, item)
    }
    const order = [...s.alive]
    this.f.entries = [...this.f.entries.filter((e) => e.kind !== kind), ...this.f.entries.filter((e) => e.kind === kind).sort((x, y) => order.indexOf(x.key) - order.indexOf(y.key))]
    if (JSON.stringify(this.f.entries) !== before) void this.changed()
    this.schedule()
  }

  /** 要先问过才能发放（还没问，或等的条件已满足） */
  needsAsk(key: GrantKey): boolean {
    const e = this.entry(key)
    return !e || e.phase === 'idle' || (e.phase === 'deferred' && e.due === true)
  }

  /** 已同意、还没发放的申请，按发放先后；没答复而放行的按 order 排 */
  allowed(kind: GrantKind, order: readonly GrantKey[]): GrantKey[] {
    const pos = new Map(order.map((k, i) => [k, i]))
    const rank = (e: GrantEntry): number => RANK[e.allowedBy ?? 'timeout']
    return this.f.entries
      .filter((e) => e.kind === kind && e.phase === 'allowed')
      .sort((a, b) => rank(a) - rank(b) || (a.seq ?? 0) - (b.seq ?? 0) || (pos.get(a.key) ?? Infinity) - (pos.get(b.key) ?? Infinity))
      .map((e) => e.key)
  }

  /** 很快会有结果，值得空着机器等 */
  pending(key: GrantKey): boolean {
    const e = this.entry(key)
    return e !== undefined && (e.phase === 'new' || e.phase === 'allowed' || (e.phase === 'asking' && !e.unanswered))
  }

  /** 已经发放：同意只管一次 */
  consume(key: GrantKey): void {
    const n = this.f.entries.length
    this.f.entries = this.f.entries.filter((e) => e.key !== key)
    if (this.f.entries.length !== n) void this.changed()
  }

  /** 用户点「现在就给」；硬条件由调用方先核对 */
  allowByUser(item: GrantItem): void {
    let e = this.entry(item.key)
    if (!e) {
      e = { ...item, version: this.f.nextVersion++, phase: 'idle' }
      this.f.entries.push(e)
    }
    this.log(e, 'user', '用户选择现在就给')
    endWaiting(e)
    this.allow(e, 'user')
    void this.changed()
    this.d.kick()
  }

  /** 对另一条申请的「先不给」转到这一条上（持有独占的任务改为联合申请）；已经有记录的以现有的为准 */
  adopt(item: GrantItem, deferred: GrantDeferral): void {
    if (this.entry(item.key)) return
    this.f.entries.push({ ...item, version: this.f.nextVersion++, phase: 'deferred', askedAt: deferred.at, deferred: structuredClone(deferred) })
    void this.changed()
    this.schedule()
  }

  // ---------- 调度方答复 ----------

  /** 逐条处理；没有接受的写明原因，可以改了再答。deferred 的申请可以随时改答复 */
  async answer(answers: readonly GrantAnswer[]): Promise<GrantAnswerResult[]> {
    const out: GrantAnswerResult[] = []
    for (const a of answers) {
      const problem = a.give ? (a.reason.trim() ? undefined : '给也要写明原因') : await this.checkWait(a)
      const e = this.entry(a.key)
      const error = !this.active
        ? '现在没有由协调者安排资源'
        : !e || e.version !== a.version || e.phase === 'idle' || e.phase === 'new'
          ? '这次询问已经过期（申请已处理、撤回或情况变了），需要决定时会重新问'
          : problem
      if (error !== undefined || !e) {
        out.push({ key: a.key, ok: false, error })
        continue
      }
      endWaiting(e)
      if (a.give) {
        this.log(e, 'give', a.reason)
        this.allow(e, 'arbiter')
      } else {
        this.log(e, 'defer', a.reason, a.wait)
        this.settle(e)
        e.phase = 'deferred'
        e.deferred = { reason: a.reason.trim(), wait: a.wait, at: iso(this.d.now()) }
      }
      out.push({ key: a.key, ok: true })
    }
    if (out.some((r) => r.ok)) {
      await this.changed()
      this.schedule()
      this.d.kick()
    }
    return out
  }

  private async checkWait(a: { key: GrantKey; reason: string; wait: GrantWait }): Promise<string | undefined> {
    const { tasks = [], resources = [], until } = a.wait
    if (!a.reason.trim()) return '先不给要写明原因'
    if (tasks.length === 0 && resources.length === 0 && until === undefined) return '先不给要写明等什么：某些任务结束、某个资源空出来，或到某个时间'
    if (until !== undefined && !Number.isFinite(Date.parse(until))) return `时间写法不对：${until}（要用 ISO 时间）`
    const own = this.entry(a.key)
    if (own?.holding && resources.includes(LOCAL_COMPUTE)) return `${LOCAL_COMPUTE} 现在就是它自己占着，先不给它就会释放，不能等这个`
    for (const t of tasks) {
      if ((await this.d.taskState(t.project, t.task)) === undefined) return `任务 ${t.project} ${t.task} 不存在`
      if (own?.project === t.project && own.task === t.task) return `${t.project} ${t.task} 就是在等资源的任务，不能等它自己结束`
    }
    const missing = resources.find((r) => this.d.resourceFree(r) === undefined)
    if (missing !== undefined) return `资源 ${missing} 不存在（可以等 local:compute 或互斥资源编号 MX-n）`
    if (await this.met(a.wait)) return '等的条件现在已经满足，请改写条件，或者直接给'
    return undefined
  }

  // ---------- 等待条件与计时 ----------

  /** 核对「先不给」的条件；任务状态变化、资源占用变化后由发放方调用 */
  async refresh(): Promise<void> {
    if (!this.active) return
    let hit = false
    for (const e of [...this.f.entries]) {
      const { deferred, version } = e
      if (e.phase !== 'deferred' || e.due || !deferred) continue
      const why: GrantAskWhy | undefined = (await this.met(deferred.wait)) ? 'condition' : this.d.now() >= Date.parse(e.askedAt ?? deferred.at) + GRANT_REASK_MS ? 'hourly' : undefined
      // 核对期间可能已改了答复
      if (why === undefined || e.phase !== 'deferred' || e.version !== version || e.deferred !== deferred) continue
      e.due = true
      e.why = why
      hit = true
    }
    if (!hit) return
    void this.changed()
    this.d.kick()
  }

  private async met(w: GrantWait): Promise<boolean> {
    if (w.until !== undefined && Date.parse(w.until) > this.d.now()) return false
    if (w.resources?.some((r) => this.d.resourceFree(r) === false)) return false
    for (const t of w.tasks ?? []) if ((await this.d.taskState(t.project, t.task)) !== 'ended') return false
    return true
  }

  private schedule(): void {
    if (this.timer !== undefined) this.d.clearTimer(this.timer)
    this.timer = undefined
    if (!this.active) return
    const at: number[] = this.flushAt === undefined ? [] : [this.flushAt]
    for (const e of this.f.entries) {
      const asked = Date.parse(e.askedAt ?? '')
      const limit = holdLimit(e)
      if (limit !== undefined && (e.phase === 'new' || e.phase === 'asking')) at.push(limit)
      if (e.phase === 'asking') at.push(asked + (e.unanswered ? GRANT_REASK_MS : GRANT_ANSWER_MS))
      if (e.phase !== 'deferred' || e.due) continue
      at.push(asked + GRANT_REASK_MS)
      const until = Date.parse(e.deferred?.wait.until ?? '')
      if (until > this.d.now()) at.push(until)
    }
    const next = Math.min(...at.filter(Number.isFinite))
    if (next === Infinity) return
    this.timer = this.d.setTimer(
      () => {
        this.timer = undefined
        void this.onTimer().catch((e: unknown) => console.error('[资源] 询问协调者出错：', e instanceof Error ? e.message : String(e)))
      },
      Math.max(0, next - this.d.now())
    )
  }

  private async onTimer(): Promise<void> {
    await this.refresh()
    if (!this.active) return
    const now = this.d.now()
    const unanswered: GrantEntry[] = []
    let resend = false
    for (const e of this.f.entries) {
      const limit = holdLimit(e)
      const over = limit !== undefined && now >= limit && (e.phase === 'new' || e.phase === 'asking')
      if (!over && (e.phase !== 'asking' || now < Date.parse(e.askedAt ?? '') + (e.unanswered ? GRANT_REASK_MS : GRANT_ANSWER_MS))) continue
      if (e.away) this.invalidate(e)
      // 持有独占的只看总时限，没到就一直重发
      else if (!over && (limit !== undefined || e.unanswered || (e.tries ?? 1) < 2)) {
        e.tries = (e.tries ?? 1) + 1
        e.askedAt = iso(now)
        resend = true
      } else {
        e.unanswered = true
        if (!e.warned) unanswered.push(structuredClone(e))
        if (e.holding) e.warned = true
        this.log(e, 'timeout', e.kind === 'mutex' ? '协调者没有答复，按默认规则（先到先得）发放' : '协调者没有答复，按默认规则继续等')
        if (e.kind === 'mutex') this.allow(e, 'timeout')
      }
    }
    const fresh = this.flushAt !== undefined && now >= this.flushAt
    if (fresh) this.flushAt = undefined
    if (fresh || resend) await this.send(now)
    else await this.changed()
    if (unanswered.length > 0) {
      this.d.onUnanswered(unanswered)
      this.d.kick()
    }
    this.schedule()
  }

  /** 把此刻全部待定的申请合成一次询问 */
  private async send(now: number): Promise<void> {
    const fresh = this.f.entries.filter((e) => e.phase === 'new')
    for (const e of fresh) {
      Object.assign(e, { phase: 'asking', askedAt: iso(now), tries: 1 })
      if (e.holding) e.holdSince ??= iso(now)
    }
    const items = this.f.entries.filter((e) => e.phase === 'asking' && !e.away)
    const inquiry: GrantInquiry = {
      id: `RQ-${this.f.nextInquiry++}`,
      at: iso(now),
      retry: fresh.length === 0,
      items: items.map((e) => ({
        key: e.key,
        kind: e.kind,
        project: e.project,
        task: e.task,
        resources: [...e.resources],
        version: e.version,
        ...(e.reason === undefined ? {} : { reason: e.reason }),
        ...(e.holding ? { holding: e.holding } : {}),
        ...(e.joint ? { joint: e.joint } : {}),
        ...(e.why === undefined ? {} : { why: e.why }),
        ...(e.last === undefined ? {} : { last: structuredClone(e.last) })
      }))
    }
    await this.changed()
    if (items.length === 0 || !this.active) return
    try {
      await this.arbiter?.ask(inquiry)
    } catch (e) {
      console.error('[资源] 询问没有送到协调者，稍后重试：', e instanceof Error ? e.message : String(e))
    }
  }

  // ---------- 状态迁移 ----------

  private queue(e: GrantEntry | undefined, item: GrantItem): void {
    if (!e) this.f.entries.push({ ...item, version: this.f.nextVersion++, phase: 'new' })
    else {
      if (e.deferred) e.last = { reason: e.deferred.reason, wait: e.deferred.wait }
      this.settle(e)
      delete e.released // 新的询问还没放行过：等答复期间再多要资源，不重新计时
      e.version = this.f.nextVersion++
      e.phase = 'new'
    }
    this.flushAt ??= this.d.now() + GRANT_BATCH_MS
  }

  /** 不再满足硬条件：答复作废，满足后重新问 */
  private invalidate(e: GrantEntry): void {
    if (e.phase === 'allowed') this.log(e, 'void', '条件已变，没有发放；满足后重新询问')
    if (e.phase !== 'new') e.why = 'changed'
    this.settle(e)
    e.phase = 'idle'
  }

  private allow(e: GrantEntry, by: 'user' | 'arbiter' | 'timeout'): void {
    this.settle(e)
    e.phase = 'allowed'
    e.released = true
    e.allowedBy = by
    if (by !== 'timeout') e.seq = this.f.nextVersion++
  }

  /** 清掉上一阶段留下的标记 */
  private settle(e: GrantEntry): void {
    delete e.unanswered
    delete e.away
    delete e.deferred
    delete e.due
    delete e.allowedBy
    delete e.seq
  }

  private log(e: GrantEntry, action: GrantAction, reason?: string, wait?: GrantWait): void {
    const text = reason?.trim()
    this.f.log.push({ at: iso(this.d.now()), key: e.key, project: e.project, task: e.task, resources: [...e.resources], action, ...(text ? { reason: text } : {}), ...(wait ? { wait } : {}) })
    this.f.log = this.f.log.slice(-GRANT_LOG_MAX)
  }

  private async changed(): Promise<void> {
    this.d.onChange()
    // 写的是拿到锁那一刻的最新状态，先后几次写入不会互相盖旧
    await withLock(join(this.d.dataDir, 'resource-grants.lock'), () => writeFileAtomic(this.path, `${JSON.stringify(this.f, null, 2)}\n`)).catch((e: unknown) => console.error('[资源] 保存询问状态失败：', e instanceof Error ? e.message : String(e)))
  }
}
