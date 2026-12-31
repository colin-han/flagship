import type { SleepGuardInfo } from '../../shared/types'
import { countUnfinishedForSleep } from '../sleepGuard'
import type { CostByTask, CostRange, CostRealtime, CostRealtimeQuery, CostSummary, CostTimeline, CostTimelineQuery } from '../../shared/cost'
import { APP_EVENT_ACTOR, SLEEP_GUARD_CHECK_MS, errMsg } from './constants'
import type { WindowId } from './types'
import type { AppController } from '../appController'

/** SleepCostService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type SleepCostServiceHost = Pick<AppController, 'checkDispatch' | 'contexts' | 'cost' | 'deps' | 'runWatchdog' | 'sleepGuard' | 'watchdog'>

/** 阻止系统空闲休眠（TK-98）与成本统计（TK-72） */
export class SleepCostService {
  sleepTimer: ReturnType<typeof setInterval> | undefined

  private readonly h: SleepCostServiceHost

  constructor(h: SleepCostServiceHost) {
    this.h = h
  }

  /** 所有已加载项目的未完成任务数，正在跑的全量测试也算一个（排除 notBefore 太久之后的暂停任务）。 */
  async countUnfinishedTasks(): Promise<number> {
    const maxMs = (this.h.deps.settings.sleepGuardNotBeforeHours ?? 2) * 3_600_000
    const now = Date.now()
    let total = 0
    for (const ctx of this.h.contexts.values()) total += countUnfinishedForSleep(await ctx.board.listTasks(), now, maxMs) + (ctx.fullTest.working ? 1 : 0) + (ctx.checkSetup.working ? 1 : 0)
    return total
  }

  getSleepGuard(): SleepGuardInfo {
    return this.h.sleepGuard.info
  }

  /** 开始定时复查（notBefore 阈值、电池状态会随时间变化）并做一次初始判定。 */
  startSleepGuard(): void {
    void this.h.sleepGuard.refresh()
    this.sleepTimer ??= setInterval(() => void this.h.sleepGuard.refresh(), SLEEP_GUARD_CHECK_MS)
  }

  /** 系统休眠恢复：时间线记一条，并立即触发一次巡检与派单检查（休眠期间它们都暂停了）。 */
  async noteSystemSleep(sleptMs: number): Promise<void> {
    if (sleptMs < 60_000) return
    const minutes = Math.round(sleptMs / 60_000)
    for (const ctx of this.h.contexts.values()) {
      ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `系统曾休眠约 ${minutes} 分钟，期间 agent 暂停；已恢复并触发一次巡检与派单检查`, action: { type: 'sleep', minutes } })
        .catch((e: unknown) => console.error('[休眠] 写入事件失败：', errMsg(e)))
    }
    this.h.watchdog.noteSleep(sleptMs) // 先记下休眠时长，紧接的巡检就不会把它算进时长
    await this.h.runWatchdog()
    await this.h.checkDispatch()
    void this.h.sleepGuard.refresh()
  }

  costSummary(q: { range: CostRange; projects?: string[] }): Promise<CostSummary> {
    return this.h.cost.summary(q)
  }

  costByTask(q: { range: CostRange; project?: string }): Promise<CostByTask> {
    return this.h.cost.byTask(q)
  }

  costTimeline(q: CostTimelineQuery): Promise<CostTimeline> {
    return this.h.cost.timeline(q)
  }

  costRealtime(q: CostRealtimeQuery): Promise<CostRealtime> {
    return this.h.cost.realtime(q)
  }

  /** 启动常驻的每分钟成本统计（TK-317）。 */
  startCost(): void {
    this.h.cost.startAuto()
  }

  costSubscribe(windowId: WindowId, active: boolean): void {
    this.h.cost.subscribe(windowId, active)
  }

  costRebuild(project?: string): Promise<void> {
    return this.h.cost.rebuild(project)
  }
}
