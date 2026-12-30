/**
 * 跨项目总览（TK-211）：主进程汇总各项目的看板与会话状态（只读），界面按项目分块显示，点击条目跳到对应项目的详情。
 * 这里是主进程与界面共用的类型和纯函数（便于单测）。
 */
import type { Discussion, Phase, PhaseStatus, Scheduler, SessionRuntime, Task, TaskStatus } from './types'
import { isDiscussionUnread, phaseProgress, sortPhases, type DiscussionReads } from '@flagship/board-core'
import type { QuotaUsage } from './quotaUsage'
import type { ResourceSnapshot } from './resources'
import { queueTextOf, waitLookup, type DispatchWait } from './taskWait'
import type { MonitorView } from './monitor'
import { isProjectHibernated } from './hibernate'

/**
 * 项目状态：运行中（有窗口打开、会话未全部休眠）/ 后台运行（已启动但没有窗口，D-57）/ 休眠 / 已关闭（本次运行没有打开或已关闭）。
 */
export type OverviewProjectState = 'running' | 'background' | 'hibernated' | 'closed'

/** 后台运行的项目里还在跑的东西（D-57）：总览据此提示，并提供「打开」与「停止项目」。 */
export interface OverviewBackgroundRun {
  /** 运行中的会话（不含休眠 / 离线）：worker 带 W-n 标签，其余为角色名 */
  sessions: Array<{ name: string; label: string; status: SessionRuntime['status'] }>
  /** 运行中的 Monitor（脚本在跑：starting / running / backoff） */
  monitors: Array<{ name: string; label: string; state: MonitorView['status']['state'] }>
  /** 启用的 scheduler（附下次触发时间） */
  schedulers: Array<{ id: string; name: string; title: string; nextRunAt?: string }>
  /** 执行中（in_progress / review / rejected）的任务数 */
  activeTasks: number
  /** 等你回答且未读的讨论数（needs-user 且 isDiscussionUnread，TK-395） */
  unreadQuestions: number
}

/** 项目卡片里「Monitor 与计划任务」分组的数据（TK-395）：运行中的 Monitor 与启用中的 scheduler，口径同后台摘要。 */
export interface OverviewJobs {
  monitors: OverviewBackgroundRun['monitors']
  schedulers: OverviewBackgroundRun['schedulers']
}

export interface OverviewDiscussion {
  id: string
  title: string
  /** 进入等待的时间（取 updatedAt，ISO） */
  since: string
  /** 用户未读（isDiscussionUnread，与主窗口右栏未读标记同一份数据，TK-395） */
  unread: boolean
}

export interface OverviewTask {
  id: string
  title: string
  status: TaskStatus
  assignee?: string
  updatedAt: string
}

export interface OverviewPending {
  id: string
  title: string
  /** 开始等待派单的时间（ISO） */
  since: string
  /** 在排什么队（D-32）；项目未运行时为"项目未运行，不派单" */
  reason?: string
}

/** 等待中的任务：还有条件没满足 */
export interface OverviewWaiting {
  id: string
  title: string
  /** 在等什么（最关键的一件） */
  text: string
  needsUser: boolean
}

export interface OverviewSession {
  name: string
  role: string
  status: SessionRuntime['status']
  /** 异常说明：离线 / 失败 / 环境自检不一致 / 巡检告警原文 */
  problem: string
}

export interface OverviewMonitor {
  name: string
  problem: string
}

/** 总览里的 Roadmap 阶段节点（TK-258）：由 phaseProgress 计算；已收尾 = merged / released / done / cancelled。 */
export interface OverviewRoadmapPhase {
  id: string
  title: string
  status: PhaseStatus
  /** 已收尾的任务数 */
  finished: number
  /** 明确属于该阶段的任务数 */
  total: number
}

export interface OverviewProject {
  slug: string
  name: string
  state: OverviewProjectState
  /** 等你回答：needs-user 的讨论 */
  needsUser: OverviewDiscussion[]
  /** 执行中：in_progress / review / rejected 的任务 */
  active: OverviewTask[]
  /** 待派单：随时可以开始的任务（最久的在前） */
  pending: OverviewPending[]
  /** 等待中：还有条件没满足的任务（要用户处理的在前） */
  waiting: OverviewWaiting[]
  /** 异常会话 */
  sessions: OverviewSession[]
  /** 未批准或出错的 Monitor */
  monitors: OverviewMonitor[]
  /** 会话名 → 对外标签 `W-n（显示名）`（只含带编号的会话，D-56）；界面按它显示负责人 / 会话 */
  labels?: Record<string, string>
  /** Roadmap 阶段（按 sortPhases 排序，不含 archived）；没有阶段为空数组 */
  roadmap: OverviewRoadmapPhase[]
  /** 后台运行时（state = background）还在跑的东西 */
  backgroundRun?: OverviewBackgroundRun
  /** 运行中 / 后台运行时：在跑的 Monitor 与启用的 scheduler（卡片分组用）；其他状态不带 */
  jobs?: OverviewJobs
}

/** 已归档的项目（TK-523）：只带轻量字段，不参与运行中 / 已关闭的统计。 */
export interface OverviewArchivedProject {
  slug: string
  name: string
  /** 归档时间（ISO，来自 archive.json；旧式归档没有） */
  archivedAt?: string
  /** 压缩包大小（字节；压缩包不存在 / 旧式归档没有） */
  archiveBytes?: number
}

export interface OverviewSnapshot {
  projects: OverviewProject[]
  /** 已归档的项目（按名称排序）；缺省视为没有 */
  archived?: OverviewArchivedProject[]
  /** Claude 5 小时 / 周额度（TK-266）；取不到数字时带说明（额度未接入 / 已触顶 / 失败原因） */
  quota: QuotaUsage
}

const ACTIVE: ReadonlySet<TaskStatus> = new Set(['in_progress', 'review', 'rejected'])

export const NOT_RUNNING_REASON = '项目未运行，不派单'

/** 会话的异常说明；正常返回 undefined。被手动停止 / 禁用的会话离线不算异常。 */
export function sessionProblem(s: Pick<SessionRuntime, 'status' | 'envOk' | 'alert'>, expectedOffline: boolean): string | undefined {
  if (s.alert) return s.alert
  if (s.status === 'failed') return '启动失败'
  if (s.envOk === false) return '环境自检不一致'
  if (s.status === 'offline' && !expectedOffline) return '离线'
  return undefined
}

/** Monitor 的问题说明：未批准 / 出错；已归档、已停用的不计。 */
export function monitorProblem(w: Pick<MonitorView, 'config' | 'status'>): string | undefined {
  if (w.config.archived || !w.config.enabled) return undefined
  if (!w.config.approved) return '未批准，脚本未启动'
  if (w.status.state === 'failed' || w.status.state === 'backoff') return `出错${w.status.lastError ? `：${w.status.lastError}` : ''}`
  return undefined
}

export interface OverviewInput {
  slug: string
  name: string
  /** 有项目上下文（本次运行打开过且未关闭） */
  loaded: boolean
  /** 已启动但没有窗口：后台运行中（D-57） */
  background?: boolean
  /** 计划任务（含停用 / 归档，这里过滤）；缺省视为没有 */
  schedulers?: readonly Scheduler[]
  discussions: readonly Discussion[]
  tasks: readonly Task[]
  sessions: readonly SessionRuntime[]
  /** 会话名 → 对外标签（见 OverviewProject.labels） */
  labels?: Readonly<Record<string, string>>
  /** 预期离线的会话名（手动停止 / 已禁用） */
  expectedOffline: ReadonlySet<string>
  monitors: readonly MonitorView[]
  /** 路线图阶段（含 archived，这里过滤）；缺省视为没有 */
  phases?: readonly Phase[]
  /** 讨论已读状态（TK-306）：用于统计等你回答且未读的讨论；缺省视为都没读过 */
  discussionReads?: Readonly<DiscussionReads>
  /** 派单引擎的原因：任务号 → 原因 */
  waits: Readonly<Record<string, DispatchWait>>
  /** 资源全貌，判断任务在等什么 */
  resources: ResourceSnapshot | null
  now: number
}

/** 阶段节点：按 sortPhases 排序、排除 archived，进度取 phaseProgress（已收尾 / 总数）。 */
export function buildRoadmap(phases: readonly Phase[], tasks: readonly Task[]): OverviewRoadmapPhase[] {
  return sortPhases(phases.filter((p) => p.status !== 'archived')).map((p) => {
    const { finished, total } = phaseProgress(p.id, tasks)
    return { id: p.id, title: p.title, status: p.status, finished, total }
  })
}

/** 进度条整体摘要，例如「P-4 进行中 · 0/2 · 共 5 阶段，已完成 3」；没有进行中的阶段时只写总数与已完成数。 */
export function roadmapSummary(roadmap: readonly OverviewRoadmapPhase[]): string {
  const done = roadmap.filter((p) => p.status === 'done').length
  const cur = roadmap.find((p) => p.status === 'active')
  const tail = `共 ${roadmap.length} 阶段，已完成 ${done}`
  return cur ? `${cur.id} 进行中 · ${cur.finished}/${cur.total} · ${tail}` : tail
}

/** 进度条上一个阶段分段的填充比例（0~1）：done 满格；active 按 finished/total（没有任务为 0）；planned 为 0。 */
export function phaseFill(p: Pick<OverviewRoadmapPhase, 'status' | 'finished' | 'total'>): number {
  if (p.status === 'done') return 1
  if (p.status !== 'active' || p.total === 0) return 0
  return Math.min(1, p.finished / p.total)
}

const MONITOR_LIVE: ReadonlySet<MonitorView['status']['state']> = new Set(['starting', 'running', 'backoff'])

/** 脚本在跑的 Monitor（starting / running / backoff；已归档、已停用的不计）。 */
export function liveMonitorsOf(monitors: readonly MonitorView[]): OverviewBackgroundRun['monitors'] {
  return monitors.filter((m) => !m.config.archived && m.config.enabled && MONITOR_LIVE.has(m.status.state)).map((m) => ({ name: m.name, label: m.label, state: m.status.state }))
}

/** 启用中的 scheduler（已归档、已停用的不计），附下次触发时间。 */
export function enabledSchedulersOf(schedulers: readonly Scheduler[]): OverviewBackgroundRun['schedulers'] {
  return schedulers.filter((x) => x.enabled && !x.archived).map((x) => ({ id: x.id, name: x.name, title: x.title, ...(x.nextRunAt ? { nextRunAt: x.nextRunAt } : {}) }))
}

/** 后台运行的项目里还在跑的东西：运行中的会话（不含休眠 / 离线）、脚本在跑的 Monitor、启用的 scheduler、执行中的任务数。 */
export function buildBackgroundRun(i: Pick<OverviewInput, 'sessions' | 'labels' | 'monitors' | 'schedulers' | 'tasks' | 'discussions' | 'discussionReads'>): OverviewBackgroundRun {
  return {
    sessions: i.sessions.filter((s) => s.status !== 'offline' && s.status !== 'dormant').map((s) => ({ name: s.name, label: i.labels?.[s.name] ?? s.role, status: s.status })),
    monitors: liveMonitorsOf(i.monitors),
    schedulers: enabledSchedulersOf(i.schedulers ?? []),
    activeTasks: i.tasks.filter((t) => ACTIVE.has(t.status)).length,
    unreadQuestions: i.discussions.filter((d) => d.status === 'needs-user' && isDiscussionUnread(d, i.discussionReads ?? {})).length
  }
}

/** 后台运行摘要的一项计数：缩写（TK / W / M / S / D）、数量与悬停全称（如「13 tasks」）。 */
export interface BackgroundCount {
  abbr: string
  count: number
  full: string
}

/** 后台运行摘要（TK-395）：一行显示用的 text（如「My Demo: 13 TK, 4 W, 1 S」）与悬停用的 full（如「13 tasks, 4 workers, 1 scheduler」）。 */
export interface BackgroundSummary {
  /** 项目名 + 非零计数；全部为 0 时只有项目名 */
  text: string
  /** 非零计数的英文全称，逗号分隔；全部为 0 时为空串 */
  full: string
  /** 非零计数（按 TK / W / M / S / D 顺序） */
  counts: BackgroundCount[]
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/**
 * 后台运行项目的一行摘要：TK 执行中任务、W 运行中的 worker 会话（含 architect，即带 W-n 编号的会话）、M 在跑的 Monitor、
 * S 启用的 scheduler、D 等你回答且未读的讨论（needs-user 且未读）；计数为 0 的项省略。
 */
export function backgroundSummary(p: Pick<OverviewProject, 'name' | 'backgroundRun'>): BackgroundSummary {
  const run = p.backgroundRun
  const all: Array<{ abbr: string; count: number; full: (n: number) => string }> = [
    { abbr: 'TK', count: run?.activeTasks ?? 0, full: (n) => plural(n, 'task', 'tasks') },
    { abbr: 'W', count: run ? run.sessions.filter((s) => s.label.startsWith('W-')).length : 0, full: (n) => plural(n, 'worker', 'workers') },
    { abbr: 'M', count: run?.monitors.length ?? 0, full: (n) => plural(n, 'monitor', 'monitors') },
    { abbr: 'S', count: run?.schedulers.length ?? 0, full: (n) => plural(n, 'scheduler', 'schedulers') },
    { abbr: 'D', count: run?.unreadQuestions ?? 0, full: (n) => plural(n, 'unread question', 'unread questions') }
  ]
  const counts: BackgroundCount[] = all.filter((c) => c.count > 0).map((c) => ({ abbr: c.abbr, count: c.count, full: c.full(c.count) }))
  const parts = counts.map((c) => `${c.count} ${c.abbr}`).join(', ')
  return {
    text: parts ? `${p.name}: ${parts}` : p.name,
    full: counts.map((c) => c.full).join(', '),
    counts
  }
}

/** 由一个项目的看板与会话状态生成总览块。 */
export function buildOverviewProject(i: OverviewInput): OverviewProject {
  const state: OverviewProjectState = !i.loaded ? 'closed' : i.background ? 'background' : isProjectHibernated(i.sessions) ? 'hibernated' : i.sessions.every((s) => s.status === 'offline') ? 'closed' : 'running'
  const needsUser = i.discussions
    .filter((d) => d.status === 'needs-user')
    .map((d) => ({ id: d.id, title: d.title, since: d.updatedAt, unread: isDiscussionUnread(d, i.discussionReads ?? {}) }))
    .sort((a, b) => a.since.localeCompare(b.since))
  const active = i.tasks
    .filter((t) => ACTIVE.has(t.status))
    .map((t) => ({ id: t.id, title: t.title, status: t.status, ...(t.assignee ? { assignee: t.assignee } : {}), updatedAt: t.updatedAt }))
  const waitOf = waitLookup({ now: i.now, project: i.slug, tasks: i.tasks, discussions: i.discussions, phases: i.phases ?? [], resources: i.resources, dispatches: i.waits })
  const waiting = i.tasks
    .flatMap((t): OverviewWaiting[] => {
      const wait = waitOf(t)
      return wait ? [{ id: t.id, title: t.title, text: wait.text, needsUser: wait.needsUser }] : []
    })
    .sort((a, b) => Number(b.needsUser) - Number(a.needsUser))
  const waitingIds = new Set(waiting.map((t) => t.id))
  const pending = i.tasks
    .filter((t) => t.status === 'todo' && !waitingIds.has(t.id))
    .map((t) => {
      const reason = state === 'closed' ? NOT_RUNNING_REASON : i.waits[t.id] && queueTextOf(t, i.waits[t.id])
      return { id: t.id, title: t.title, since: t.unassignedAt ?? t.createdAt, ...(reason ? { reason } : {}) }
    })
    .sort((a, b) => a.since.localeCompare(b.since))
  // 已关闭的项目不期望会话在线：不报会话异常
  const sessions =
    state === 'closed'
      ? []
      : i.sessions.flatMap((s) => {
          const problem = sessionProblem(s, i.expectedOffline.has(s.name))
          return problem ? [{ name: s.name, role: s.role, status: s.status, problem }] : []
        })
  const monitors = i.monitors.flatMap((w) => {
    const problem = monitorProblem(w)
    return problem ? [{ name: w.name, problem }] : []
  })
  const labels = i.labels && Object.keys(i.labels).length > 0 ? { labels: { ...i.labels } } : {}
  const backgroundRun = state === 'background' ? { backgroundRun: buildBackgroundRun(i) } : {}
  const jobs = state === 'running' || state === 'background' ? { jobs: { monitors: liveMonitorsOf(i.monitors), schedulers: enabledSchedulersOf(i.schedulers ?? []) } } : {}
  return { slug: i.slug, name: i.name, state, needsUser, active, pending, waiting, sessions, monitors, ...labels, roadmap: buildRoadmap(i.phases ?? [], i.tasks), ...backgroundRun, ...jobs }
}

/** 项目块里需要关注的条目数（等你回答 + 异常），用于排序与标记。 */
export function attentionCount(p: OverviewProject): number {
  return p.needsUser.length + p.sessions.length + p.monitors.length
}

/** 总览里项目的顺序：需要关注的在前，其次运行中（含后台运行）/ 休眠 / 已关闭，同级按名称。 */
export function sortOverview(projects: readonly OverviewProject[]): OverviewProject[] {
  const rank: Record<OverviewProjectState, number> = { running: 0, background: 0, hibernated: 1, closed: 2 }
  return [...projects].sort((a, b) => Number(attentionCount(b) > 0) - Number(attentionCount(a) > 0) || rank[a.state] - rank[b.state] || a.name.localeCompare(b.name))
}

/**
 * 总览分两段（TK-437）：未关闭的项目按 sortOverview 排在前面（保留详情）；已关闭的项目按名称排在末尾，只显示一行，不带详情。
 */
export function splitOverview(projects: readonly OverviewProject[]): { open: OverviewProject[]; closed: OverviewProject[] } {
  const sorted = sortOverview(projects)
  return {
    open: sorted.filter((p) => p.state !== 'closed'),
    closed: sorted.filter((p) => p.state === 'closed').sort((a, b) => a.name.localeCompare(b.name))
  }
}

/** 等待 / 停滞时长的简短中文：不足 1 小时按分钟，不足 1 天按小时，否则按天。 */
export function formatWait(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`
}
