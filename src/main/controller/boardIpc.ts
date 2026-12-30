import type { Phase, PhaseStatus, Scheduler } from '../../shared/types'
import { phaseSummaryStats, type PhaseSummaryStats } from '@flagship/board-core'

import type { MonitorCreateInput, MonitorDetail, MonitorUpdateInput, MonitorView } from '../../shared/monitor'
import type { SchedulerUpdateInput } from '../../shared/scheduler'
import { USER } from './constants'
import type { WindowId } from './types'
import type { AppController } from '../appController'

/** BoardIpcService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type BoardIpcServiceHost = Pick<AppController, 'checkDispatch' | 'requireBound'>

/** monitor / 计划任务（scheduler）的界面 IPC（TK-120） */
export class BoardIpcService {
  private readonly h: BoardIpcServiceHost

  constructor(h: BoardIpcServiceHost) {
    this.h = h
  }

  /** 路线图阶段（TK-182）：列表 / 统计 / 增改 / 开始阶段 / 设置任务所属阶段；用户直接操作，不受 MCP 角色限制 */
  listPhases(windowId: WindowId): Promise<Phase[]> {
    return this.h.requireBound(windowId).board.listPhases()
  }

  async getPhaseStats(windowId: WindowId, id: string): Promise<PhaseSummaryStats> {
    const board = this.h.requireBound(windowId).board
    await board.getPhase(id)
    return phaseSummaryStats(id, await board.listTasks())
  }

  createPhase(windowId: WindowId, input: { title: string; goal?: string; order?: number; targetDate?: string }): Promise<Phase> {
    return this.h.requireBound(windowId).board.createPhase({ title: input.title, goal: input.goal ?? '', order: input.order, targetDate: input.targetDate, actor: USER })
  }

  async updatePhase(
    windowId: WindowId,
    id: string,
    patch: { title?: string; goal?: string; order?: number; status?: PhaseStatus; targetDate?: string; summary?: string; autoAdvance?: boolean }
  ): Promise<Phase> {
    const ctx = this.h.requireBound(windowId)
    const blocked = patch.status === 'done' ? await ctx.fullTest.phaseBlock(id) : undefined
    if (blocked !== undefined) throw new Error(blocked)
    return ctx.board.updatePhase(id, USER, patch)
  }

  /** 开始阶段：planned → active；已有 active 阶段时由 BoardStore 拒绝并提示先完成它。开始后立即触发一次派单检查。 */
  async startPhase(windowId: WindowId, id: string): Promise<Phase> {
    const p = await this.h.requireBound(windowId).board.updatePhase(id, USER, { status: 'active' })
    await this.h.checkDispatch()
    return p
  }

  /** 设置任务所属阶段（null = 回到"随时"通道） */
  async setTaskPhase(windowId: WindowId, taskId: string, phase: string | null): Promise<void> {
    await this.h.requireBound(windowId).board.updateTask(taskId, USER, { phase: phase ?? '' })
    await this.h.checkDispatch()
  }

  listMonitors(windowId: WindowId): Promise<MonitorView[]> {
    return this.h.requireBound(windowId).monitors.list({ includeArchived: true })
  }

  getMonitor(windowId: WindowId, name: string): Promise<MonitorDetail> {
    return this.h.requireBound(windowId).monitors.get(name)
  }

  approveMonitor(windowId: WindowId, name: string): Promise<MonitorView> {
    return this.h.requireBound(windowId).monitors.approve(name, USER)
  }

  revertMonitor(windowId: WindowId, name: string, kind: 'script' | 'instructions', version: string): Promise<MonitorView> {
    return this.h.requireBound(windowId).monitors.revert(name, USER, kind, version)
  }

  restartMonitor(windowId: WindowId, name: string): Promise<MonitorView> {
    return this.h.requireBound(windowId).monitors.restart(name, USER)
  }

  /** 用户亲自新建的 Monitor 直接视为已批准：创建后立即批准并启动脚本。 */
  async createMonitor(windowId: WindowId, input: MonitorCreateInput): Promise<MonitorView> {
    const ctx = this.h.requireBound(windowId)
    const created = await ctx.monitors.create(USER, input) // 会话的创建在服务内部已串行进配置队列，这里不能再套 serialConfig（嵌套会死锁）
    return ctx.monitors.approve(created.name, USER)
  }

  updateMonitor(windowId: WindowId, name: string, patch: MonitorUpdateInput): Promise<MonitorView> {
    return this.h.requireBound(windowId).monitors.update(name, USER, patch)
  }

  archiveMonitor(windowId: WindowId, name: string): Promise<void> {
    return this.h.requireBound(windowId).monitors.remove(name, USER)
  }

  readMonitorHistory(windowId: WindowId, name: string, kind: 'script' | 'instructions', version: string): Promise<string> {
    return this.h.requireBound(windowId).monitors.historyText(name, kind, version)
  }

  listSchedulers(windowId: WindowId): Promise<Scheduler[]> {
    return this.h.requireBound(windowId).schedulers.list({ includeArchived: true })
  }

  getScheduler(windowId: WindowId, id: string): Promise<Scheduler> {
    return this.h.requireBound(windowId).schedulers.get(id)
  }

  setSchedulerEnabled(windowId: WindowId, id: string, enabled: boolean): Promise<Scheduler> {
    return this.h.requireBound(windowId).schedulers.update(id, USER, { enabled })
  }

  async runSchedulerNow(windowId: WindowId, id: string): Promise<{ taskId?: string; skipped?: string }> {
    const r = await this.h.requireBound(windowId).schedulers.runNow(id, USER)
    if (r.task) void this.h.checkDispatch()
    return { taskId: r.task?.id, skipped: r.skipped }
  }

  /** 改名（TK-149）：校验格式 / 唯一 / 不与会话、Monitor 重名，由 SchedulerService 负责。 */
  renameScheduler(windowId: WindowId, id: string, name: string): Promise<Scheduler> {
    return this.h.requireBound(windowId).schedulers.update(id, USER, { name })
  }

  /** 修改触发规则 / 任务模板（TK-282，D-52 q3）：cron 校验与重算下次触发由 SchedulerService 负责。 */
  updateScheduler(windowId: WindowId, id: string, patch: SchedulerUpdateInput): Promise<Scheduler> {
    return this.h.requireBound(windowId).schedulers.update(id, USER, patch)
  }

  archiveScheduler(windowId: WindowId, id: string): Promise<Scheduler> {
    return this.h.requireBound(windowId).schedulers.archive(id, USER)
  }
}
