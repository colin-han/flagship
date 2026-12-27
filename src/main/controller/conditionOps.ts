import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dependencyState } from '@flagship/board-core'
import {
  CONDITION_CONFIRM,
  CONDITION_FAIL_NOTIFY,
  conditionsOfTask,
  conditionWaitText,
  isConditionId,
  type ConditionCheckResult,
  type ConditionDef,
  type ConditionInput,
  type ConditionSeen,
  type ConditionStatus,
  type ConditionSubmit,
  type ConditionView
} from '../../shared/conditionResources'
import type { Task } from '../../shared/types'
import { runConditionCheck } from '../resources/conditionCheck'
import type { ResourceService } from '../resources/resourceService'
import { BoardStore } from '../store/boardStore'
import { EventLog } from '../store/eventLog'
import { ProjectStore } from '../store/projectStore'
import { isMutexId } from '../../shared/mutexResources'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

export type ConditionOpsHost = Pick<AppController, 'baseEnv' | 'checkDispatch' | 'contexts' | 'deps' | 'notifier' | 'reportWatchdog'>

/** 各资源最近一次检查（时间与说明）：停检、唤醒、手动检查、退出时写盘，平时只在内存 */
export const CONDITION_CHECKS_FILE = 'condition-checks.json'

interface LastCheck {
  at: number
  ok: boolean
  detail?: string
}

const FINISHED: ReadonlySet<Task['status']> = new Set(['merged', 'released', 'done', 'cancelled'])

const markKey = (ctx: ProjectContext, t: Task): string => `${ctx.cfg.slug}:${t.id}:${t.unassignedAt ?? ''}`

interface Live {
  /** 这次检查开始时的序号 */
  n: number
  at: number
  ok: boolean
  detail?: string
}

/**
 * 条件资源的定期检查与任务挂起 / 恢复（docs/requirements/condition-resources.md，D-136）。
 *
 * - 只有存在未完成的依赖任务时才检查；停检、重启、唤醒后旧结果不算数，先检查再派单。
 * - 状态只在切换时落盘；每次检查的时间与说明只在内存里。
 * - 每次派单检查先跑一遍 {@link pass}：启动到点的检查（不等它结束），按当前状态挂起 / 恢复任务。
 */
export class ConditionOps {
  /** 本轮连续检查期间的最近一次结果；没有 = 还不能按持久化状态做判断 */
  private readonly live = new Map<string, Live>()
  /** 与当前状态不同的结果已连续出现几次 */
  private readonly streak = new Map<string, number>()
  private readonly fails = new Map<string, number>()
  private readonly checking = new Map<string, Promise<void>>()
  /** 定义变化、停检、唤醒时加一：旧检查的结果作废 */
  private readonly generation = new Map<string, number>()
  private waiting = new Map<string, { project: string; task: string }[]>()
  /** 界面上的「上次检查」：停检、重启后仍在 */
  private readonly last: Map<string, LastCheck>
  /** 正在手动检查：没有任务依赖时也不能作废这次结果 */
  private readonly manual = new Set<string>()
  /** 条件满足后已经催过独占管理器重新评估的任务 */
  private readonly nudged = new Set<string>()
  private started = 0
  /** 挂起的任务 → 第一次看到它挂起时已经开始过几次检查：之后开始的检查才算数（worker 刚发现连不上，状态可能还没切换） */
  private marks = new Map<string, number>()
  private timer: unknown
  private disposed = false

  constructor(
    private readonly h: ConditionOpsHost,
    private readonly service: ResourceService,
    private readonly clock: { now: () => number; setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (t: unknown) => void },
    private readonly onChange: () => void
  ) {
    this.last = this.readLast()
  }

  private get checksPath(): string {
    return join(this.h.deps.paths.dataDir, CONDITION_CHECKS_FILE)
  }

  private readLast(): Map<string, LastCheck> {
    try {
      return new Map(Object.entries(JSON.parse(readFileSync(this.checksPath, 'utf8')) as Record<string, LastCheck>))
    } catch {
      return new Map()
    }
  }

  /** 同步写：退出时没有机会等异步写完 */
  private flush(): void {
    if (this.last.size === 0) return
    try {
      mkdirSync(this.h.deps.paths.dataDir, { recursive: true })
      writeFileSync(`${this.checksPath}.tmp`, JSON.stringify(Object.fromEntries(this.last)))
      renameSync(`${this.checksPath}.tmp`, this.checksPath)
    } catch (e) {
      console.error('[条件资源] 保存上次检查时间失败：', errMsg(e))
    }
  }

  dispose(): void {
    if (!this.disposed) this.flush()
    this.disposed = true
    if (this.timer !== undefined) this.clock.clearTimer(this.timer)
    this.timer = undefined
  }

  private reset(id: string): void {
    this.live.delete(id)
    this.streak.delete(id)
    this.fails.delete(id)
    this.generation.set(id, (this.generation.get(id) ?? 0) + 1)
  }

  /** 电脑唤醒：旧状态不算数，下一轮立即重新检查 */
  invalidate(): void {
    this.flush()
    for (const d of this.service.conditionDefs()) {
      this.reset(d.id)
      this.checking.delete(d.id)
    }
  }

  private statusOf(id: string): { status: ConditionStatus; detail?: string; at?: string } {
    return this.service.conditionLocks().states.find((s) => s.resource === id) ?? { status: 'unknown' }
  }

  views(): ConditionView[] {
    return this.service.conditionDefs().map((d) => {
      const s = this.statusOf(d.id)
      const last = this.last.get(d.id)
      const detail = last && last.ok === (s.status === 'available') ? last.detail : s.detail
      const checkedAt = last ? new Date(last.at).toISOString() : s.at
      const waiting = this.waiting.get(d.id) ?? []
      return { ...d, status: s.status, checking: waiting.length > 0 && d.script !== undefined, waiting, ...(detail ? { detail } : {}), ...(checkedAt ? { checkedAt } : {}) }
    })
  }

  /** 某个条件此刻不能用的原因 */
  private blocker(id: string): string | undefined {
    const def = this.service.conditionDef(id)
    if (!def) return `声明的条件资源 ${id} 不存在，请修改资源声明`
    const v = this.views().find((x) => x.id === id) as ConditionView
    return conditionWaitText({ ...v, fresh: this.live.has(id) })
  }

  /** 派单门槛 */
  gate(t: Pick<Task, 'resources' | 'blockedOn'>): string | undefined {
    const reasons = conditionsOfTask(t).flatMap((id) => this.blocker(id) ?? [])
    return reasons.length > 0 ? reasons.join('；') : undefined
  }

  // ---------- 用户与 Architect 的操作 ----------

  private changed(id: string): void {
    this.reset(id)
    this.checking.delete(id)
    this.onChange()
    void this.h.checkDispatch()
  }

  async create(input: ConditionInput): Promise<ConditionDef> {
    const def = await this.service.createCondition(input)
    this.changed(def.id)
    return def
  }

  /** 用户在设置页修改：保存即生效 */
  async update(id: string, patch: Partial<ConditionInput>): Promise<ConditionDef> {
    const before = this.service.conditionDef(id)
    const def = await this.service.updateCondition(id, patch)
    // 只改了说明：检查照旧
    if (def.script === before?.script && def.name === before?.name && def.intervalSec === before?.intervalSec) {
      this.onChange()
      return def
    }
    if (def.script !== before?.script) this.last.delete(id) // 旧脚本的检查结果不再有意义
    this.changed(id)
    return def
  }

  async remove(id: string): Promise<void> {
    // 本机所有项目共用：没打开的项目里仍依赖它的任务也要挡住
    for (const cfg of await new ProjectStore(this.h.deps.paths).list()) await this.assertUnused(id, cfg.slug)
    for (const ctx of this.h.contexts.values()) await this.assertUnused(id, ctx.cfg.slug, ctx.board)
    await this.service.removeCondition(id)
    this.last.delete(id)
    this.changed(id)
  }

  private async assertUnused(id: string, slug: string, board?: BoardStore): Promise<void> {
    const dir = this.h.deps.paths.projectDir(slug)
    const tasks = await (board ?? new BoardStore(dir, new EventLog(dir))).listTasks()
    const user = tasks.find((t) => !FINISHED.has(t.status) && conditionsOfTask(t).includes(id))
    if (user) throw new Error(`${slug} ${user.id} 还依赖它，不能删除`)
  }

  /** Architect 提交新资源或脚本修改：批准前不运行。只改说明时直接生效 */
  async submit(project: string, input: ConditionSubmit): Promise<ConditionDef> {
    const def = await this.service.proposeCondition(input)
    this.onChange()
    if (input.script === undefined) return def
    void this.h.checkDispatch()
    this.h.notifier.notify(project, { key: `condition:${def.id}:${def.pending?.submittedAt}`, title: `条件资源「${def.pending?.name ?? def.name}」的检查脚本等你批准`, body: '到「设置 → 资源」查看脚本全文后批准或拒绝', ref: def.id })
    return def
  }

  /** 批准只对用户看到的那份内容有效 */
  async approve(id: string, seen: ConditionSeen): Promise<void> {
    const before = this.service.conditionDef(id)?.script
    await this.service.decideCondition(id, seen, true)
    if (seen.script !== before) this.last.delete(id)
    this.changed(id)
  }

  async reject(id: string, seen: ConditionSeen): Promise<void> {
    await this.service.decideCondition(id, seen, false)
    this.onChange()
  }

  /** 试运行：只执行，不记录、不影响状态 */
  test(script: string): Promise<ConditionCheckResult> {
    return this.runCheck(script)
  }

  async checkNow(id: string): Promise<void> {
    const def = this.service.conditionDef(id)
    if (!def?.script) throw new Error('没有可以运行的检查脚本')
    this.manual.add(id)
    try {
      await this.start(def)
    } finally {
      this.manual.delete(id)
      this.flush()
    }
  }

  // ---------- 检查 ----------

  private runCheck(script: string): Promise<ConditionCheckResult> {
    const run = this.h.deps.conditionCheck ?? ((s: string) => runConditionCheck(s, { baseEnv: this.h.baseEnv }))
    return run(script).catch((): ConditionCheckResult => ({ ok: false, failed: true, detail: '检查没有执行成功' }))
  }

  /** 同一个资源不会同时跑两次 */
  private start(def: ConditionDef): Promise<void> {
    const running = this.checking.get(def.id)
    if (running) return running
    const generation = this.generation.get(def.id) ?? 0
    const n = ++this.started
    const run: Promise<void> = this.runCheck(def.script ?? '')
      .then((r) => ((this.generation.get(def.id) ?? 0) === generation ? this.apply(def.id, n, r) : undefined))
      .catch((e: unknown) => console.error(`[条件资源] 记录 ${def.id} 的检查结果失败：`, errMsg(e)))
      .finally(() => {
        if (this.checking.get(def.id) === run) this.checking.delete(def.id)
        this.schedule()
      })
    this.checking.set(def.id, run)
    return run
  }

  private async apply(id: string, n: number, r: ConditionCheckResult): Promise<void> {
    const def = this.service.conditionDef(id)
    if (!def || this.disposed) return
    const now = this.clock.now()
    const first = !this.live.has(id)
    this.live.set(id, { n, at: now, ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) })
    this.last.set(id, { at: now, ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) })
    const next: ConditionStatus = r.ok ? 'available' : 'unavailable'
    const current = this.statusOf(id).status
    let flipped = false
    if (next === current) this.streak.delete(id)
    else {
      const seen = (this.streak.get(id) ?? 0) + 1
      if (first || current === 'unknown' || seen >= CONDITION_CONFIRM) {
        this.streak.delete(id)
        flipped = true
        await this.service.setConditionState({ resource: id, status: next, at: new Date(now).toISOString(), ...(r.detail ? { detail: r.detail } : {}) }, `「${def.name}」变为${r.ok ? '可用' : '不可用'}${r.detail ? `（检查脚本输出：${r.detail}）` : ''}`)
      } else this.streak.set(id, seen)
    }
    const fails = r.failed ? (this.fails.get(id) ?? 0) + 1 : 0
    this.fails.set(id, fails)
    if (fails === CONDITION_FAIL_NOTIFY) this.tellUser(id, `「${def.name}」的检查脚本连续无法执行${r.detail ? `（${r.detail}）` : ''}，按不可用处理。请到「设置 → 资源」检查脚本`)
    this.onChange()
    // 状态定下来了，或有挂起的任务在等一次更新的成功结果
    if (first || flipped || (r.ok && (this.waiting.get(id)?.length ?? 0) > 0)) void this.h.checkDispatch()
  }

  private tellUser(id: string, detail: string): void {
    const project = this.waiting.get(id)?.[0]?.project
    const ctx = project ? this.h.contexts.get(project) : undefined
    if (project && ctx?.activated) this.h.reportWatchdog({ slug: project, session: `${project}-architect`, label: '条件检查脚本无法执行', detail, level: 'error' })
  }

  // ---------- 对账 ----------

  /** 启动到点的检查，按当前状态挂起 / 恢复任务。没有条件资源时什么都不做。 */
  async pass(): Promise<void> {
    const defs = this.service.conditionDefs()
    if (this.disposed || defs.length === 0) return
    const boards: { ctx: ProjectContext; tasks: Task[] }[] = []
    const waiting = new Map<string, { project: string; task: string }[]>()
    const marks = new Map<string, number>()
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const tasks = await ctx.board.listTasks()
      boards.push({ ctx, tasks })
      for (const t of tasks) {
        if (FINISHED.has(t.status)) continue
        if (t.status === 'blocked') {
          const key = markKey(ctx, t)
          marks.set(key, this.marks.get(key) ?? this.started)
        }
        for (const id of conditionsOfTask(t)) waiting.set(id, [...(waiting.get(id) ?? []), { project: ctx.cfg.slug, task: t.id }])
      }
    }
    const moved = JSON.stringify([...waiting]) !== JSON.stringify([...this.waiting])
    this.waiting = waiting
    this.marks = marks
    for (const def of defs) {
      if (!waiting.has(def.id)) {
        if (!this.manual.has(def.id) && (this.live.has(def.id) || this.checking.has(def.id))) {
          this.reset(def.id)
          this.checking.delete(def.id)
          this.flush()
        }
        continue
      }
      const live = this.live.get(def.id)
      if (def.script !== undefined && (!live || this.clock.now() - live.at >= def.intervalSec * 1000)) void this.start(def)
    }
    for (const { ctx, tasks } of boards) {
      for (const t of tasks) {
        if (conditionsOfTask(t).length === 0) continue
        try {
          if (t.status === 'todo') await this.suspend(ctx, t)
          else if (t.status === 'blocked') await this.resume(ctx, t, tasks)
        } catch (e) {
          console.error(`[条件资源] ${ctx.cfg.slug} ${t.id} 对账失败：`, errMsg(e))
        }
      }
    }
    if (moved) this.onChange()
    this.schedule()
  }

  private names(ids: readonly string[]): string {
    return ids.map((id) => this.service.conditionDef(id)?.name ?? id).join('、')
  }

  private async suspend(ctx: ProjectContext, t: Task): Promise<void> {
    const down = conditionsOfTask(t).filter((id) => this.live.has(id) && this.statusOf(id).status === 'unavailable')
    if (down.length === 0) return
    await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { status: 'blocked', waitFor: { resources: down }, note: `自动挂起：等${this.names(down)}恢复（${down.join('、')}）` })
  }

  /** 挂起任务在等的条件是否都满足（没有在等条件也算满足）。授予独占 / 互斥资源前也要过这一关。 */
  satisfied(ctx: ProjectContext, t: Task): boolean {
    // 要一次在挂起之后开始的成功检查：worker 刚发现连不上时，状态可能还没来得及切换
    const mark = this.marks.get(markKey(ctx, t)) ?? this.started
    return (t.blockedOn?.resources ?? []).filter(isConditionId).every((id) => {
      const live = this.live.get(id)
      return !!live && live.ok && live.n > mark && this.statusOf(id).status === 'available'
    })
  }

  /** 全部条件同时满足才解除；不从等待条件里提前去掉任何一项。 */
  private async resume(ctx: ProjectContext, t: Task, tasks: readonly Task[]): Promise<void> {
    const b = t.blockedOn
    const mine = (b?.resources ?? []).filter(isConditionId)
    const key = markKey(ctx, t)
    if (mine.length === 0 || !this.satisfied(ctx, t)) {
      this.nudged.delete(key)
      return
    }
    const names = this.names(mine)
    const deps = dependencyState(t, tasks)
    const settled = b?.discussions?.length ? new Set((await ctx.board.listDiscussions()).filter((d) => d.status === 'settled').map((d) => d.id)) : new Set<string>()
    const granted = this.service.stateOf()
    // 互斥资源由 MutexOps 授予时解除；独占申请已经拿到锁的不用再等
    const locks = (b?.resources ?? []).filter((r) => !isConditionId(r) && (isMutexId(r) || !(granted.phase === 'exclusive' && granted.request === r)))
    const pending = [...deps.unmet, ...deps.cancelled, ...(b?.discussions ?? []).filter((d) => !settled.has(d)), ...locks, ...(b?.reason ? [b.reason] : [])]
    if (pending.length > 0) {
      // 独占申请在条件不满足时被跳过；现在满足了，让它重新评估
      if (locks.some((r) => !isMutexId(r)) && !this.nudged.has(key)) {
        this.nudged.add(key)
        void this.service.tick().catch((e) => console.error('[条件资源] 重新评估独占申请失败：', errMsg(e)))
      }
      const note = `${names}已可用；仍在等 ${pending.join('、')}`
      if (!t.body.includes(note)) await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { note })
      return
    }
    await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { status: 'todo', refreshAffinity: true, note: `${names}已恢复，自动解除挂起` })
  }

  private schedule(): void {
    if (this.disposed) return
    if (this.timer !== undefined) this.clock.clearTimer(this.timer)
    this.timer = undefined
    const due = this.service.conditionDefs().flatMap((d) => {
      const live = this.live.get(d.id)
      return live && this.waiting.has(d.id) && !this.checking.has(d.id) ? [live.at + d.intervalSec * 1000] : []
    })
    if (due.length === 0) return
    this.timer = this.clock.setTimer(
      () => {
        this.timer = undefined
        void this.h.checkDispatch()
      },
      Math.max(1000, Math.min(...due) - this.clock.now())
    )
  }
}
