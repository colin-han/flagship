import { SleepLedger } from './proc/awakeClock'
import type { Discussion, LongRunningCmd, MergingInfo, SessionRuntime, SystemLoadInfo, Task, WatchdogThresholds } from '../shared/types'
import { resolve } from 'node:path'
import { INTEGRATION_DIRTY_LABEL } from '../shared/integrationDirty'
import type { AppMergeCurrent, AppMergeView } from '../shared/appMerge'
import { reviewBranchStartedAt, taskOfReviewBranch } from './git/reviewLanding'
import type { ArchitectWaits } from './project/architectWait'
import { DEFAULT_LONGRUN_EXCLUDE, longRunning, topCpu, type ProcInfo } from './procScan'
import { escalateMessage, IDLE_ESCALATE_MS, IDLE_NUDGE_MS, nudgeMessage } from './project/idleOwner'
import { needsConfirm } from '@flagship/board-core'
import { findZombieSuspects, MULTI_REPORT_INTERVAL_MS, ZOMBIE_NOTIFY_INTERVAL_MS, zombieMessage } from './project/zombieTasks'

/** 巡检告警事件（error 事件）的文本前缀：`巡检：<标签>：<详情>`，notifier 据此发系统通知。 */
export const WATCHDOG_PREFIX = '巡检：'

export type { WatchdogThresholds }

export const DEFAULT_WATCHDOG: WatchdogThresholds = {
  enabled: true,
  intervalSec: 60,
  stuckBusyMin: 20,
  stuckSilentMin: 10,
  offlineMin: 2,
  dirtyMin: 10,
  dedupeMin: 30,
  mcpFailures: 2,
  taskOwnerOfflineMin: 10,
  taskMultiInProgress: 2,
  taskReviewStaleMin: 30,
  taskReviewMergedMin: 15,
  discussionAnsweredMin: 30,
  discussionNeedsUserMin: 7 * 24 * 60,
  mergeStaleMin: 30,
  longRunMin: 15,
  overloadFactor: 2,
  overloadMin: 10
}

/** 长时间运行的命令要「持续占用 CPU」才提醒（TK-635）：整棵进程树连续这么多次巡检都不低于该占用。 */
export const LONGRUN_BUSY_CPU = 5
export const LONGRUN_BUSY_SAMPLES = 3

/** 忙碌且无输出超过这么久：通知 task-manager 一次；超过下一级再通知用户一次（TK-537 / D-116）。时长扣除系统休眠。 */
export const STUCK_NOTIFY_MS = 60 * 60_000
export const STUCK_USER_MS = 3 * 60 * 60_000
/** 通知用户那一级的告警标签（与时间线上的「可能卡住」区分，通知去重键不冲突）。 */
export const STUCK_USER_LABEL = '长时间卡住'

/** 自动修正任务状态时记录的操作者。 */
export const WATCHDOG_ACTOR = 'flagship-watchdog'

/** 一个被巡检的项目（已加载并有窗口使用）。 */
export interface WatchdogProject {
  slug: string
  sessions: readonly SessionRuntime[]
  /** 用户在界面手动停止的会话名：离线不算异常 */
  manuallyStopped: ReadonlySet<string>
  /** 项目里 triage 的会话名（项目级问题如 MCP 异常挂在它名下通知） */
  anchor: string
  /** 收「可能卡住」提醒的角色；缺省 task-manager，打开「消息直达 Architect」后为 architect（TK-555） */
  stuckRole?: string
  /** 主工作目录（检出主工作分支的目录，TK-514）：与 reviewer 的工作目录不同时，「主工作目录不干净」按它判定；缺省 = reviewer 的工作目录（旧项目） */
  integrationDir?: string
  /** 打开「app 自动合并」（TK-557）时 app 的合并状态：没有 reviewer 会话，合并进度以它为准 */
  appMerge?: AppMergeView
}

/** 待合并很久的任务为什么没合并（app 自动合并）。 */
const appMergeNote = (v: AppMergeView, taskId: string): string => {
  const held = v.held.find((h) => h.taskId === taskId)
  if (held) return `（合并停下：${held.reason}；可以在左栏「合并」里重试）`
  return v.waiting ? `（${v.waiting}）` : '（在合并队列中）'
}

export interface WatchdogReport {
  slug: string
  /** 去重键 */
  key: string
  /** 问题所属会话（项目级问题为 anchor） */
  session: string
  /** 标签，如"可能卡住" */
  label: string
  /** 详情 */
  detail: string
  /** 显式级别：需要用户亲自处理的标 error；缺省按告警类别定级 */
  level?: 'error' | 'warn' | 'info'
  /** 已在跟踪该问题的任务 / 讨论；传空数组 = 即使详情里带任务号也不降级 */
  trackedBy?: string[]
}

export interface WatchdogDeps {
  thresholds: WatchdogThresholds
  now?: () => number
  /** 休眠账本：所有“已持续多久”的判断都从中扣除，休眠不算时长（TK-256 / TK-579）。缺省自建（只扣 noteSleep 记下的）。 */
  sleeps?: SleepLedger
  projects: () => WatchdogProject[]
  /** PTY 最近一次输出的时间（毫秒）；未挂载 / 从未输出返回 undefined */
  lastOutputAt: (sessionName: string) => number | undefined
  /** 本地 MCP 服务自检：服务在响应返回 true */
  probeMcp: () => Promise<boolean>
  /** reviewer 的主工作目录是否有未提交改动（git status --porcelain 非空） */
  gitDirty: (cwd: string) => Promise<boolean>
  /** 主工作目录不干净的明细文字（TK-487：最多 20 项）；缺省只说「有未提交的改动」 */
  dirtyDetail?: (slug: string, cwd: string) => Promise<string | undefined>
  /** 项目的全部任务（任务状态一致性巡检；缺省则不巡检任务） */
  tasks?: (slug: string) => Promise<Task[]>
  /** 以 actor 身份修改任务状态并追加进展记录（自动修正用） */
  /** 在任务上追加一条备注（告警留痕） */
  noteTask?: (slug: string, id: string, note: string, actor: string) => Promise<void>
  /** 任务分支上、主工作分支没有的最新提交时间（毫秒）；没有自己的提交 / 分支不存在返回 undefined（疑似僵尸任务判定用，TK-146） */
  branchCommitAt?: (slug: string, branch: string) => Promise<number | undefined>
  /** 向项目的 task-manager 注入一条事件（疑似僵尸任务提示）；没有 task-manager 时忽略 */
  notifyTaskManager?: (slug: string, key: string, text: string) => void
  /** 向某会话注入一条事件并在它休眠时唤醒（TK-308 闲置负责人催办）；没有则不催办 */
  nudgeSession?: (slug: string, sessionName: string, key: string, text: string) => void
  /** 挂起等 architect 的任务跟踪（TK-563）；缺省则不提醒 */
  architectWaits?: (slug: string) => Pick<ArchitectWaits, 'advance'> | undefined
  /** 向项目的 architect 注入一条事件（TK-308 停摆升级） */
  notifyArchitect?: (slug: string, key: string, text: string) => void
  /** 会话名 → 对用户显示的名字（TK-537）；缺省用会话名 */
  sessionLabel?: (slug: string, sessionName: string) => string
  /** 会话名 → 对用户告警正文用的名字，只写显示名（没有显示名时用角色名，不带 W-n；TK-538）；缺省用会话名 */
  userLabel?: (slug: string, sessionName: string) => string
  /** 该会话排队中、还没写出的注入数（TK-308：有待投递的消息说明它马上有活，不催办） */
  pendingInjections?: (slug: string, sessionName: string) => number
  /** 写时间线事件（TK-308：task_nudged / task_stall_escalated） */
  recordEvent?: (slug: string, e: { kind: 'task_nudged' | 'task_stall_escalated'; actor: string; text: string; ref: string }) => void
  /** 唤醒会话（TK-275）：经 app 的统一唤醒入口——所属账号限额期间会被跳过，并登记为重置后唤醒；返回是否触发了唤醒 */
  wakeSession?: (slug: string, sessionName: string) => boolean
  /** 会话所属账号当前限额的提示（如「限额中，15:30 重置」）；没有限额返回 undefined */
  quotaWait?: (slug: string, sessionName: string) => string | undefined
  /** 向项目的 reviewer 注入一条事件（补送合并请求）；key 用于去重 */
  notifyReviewer?: (slug: string, key: string, text: string) => void
  /** 分支是否已是项目主工作分支的祖先（已合入）；分支不存在 / 无法判断返回 undefined */
  branchMerged?: (slug: string, branch: string) => Promise<boolean | undefined>
  /** 合并提交是否已在主工作分支里（TK-202：分支 ref 被移走 / 删除后仍能确认合并完成） */
  commitMerged?: (slug: string, commit: string) => Promise<boolean | undefined>
  /** 项目的全部讨论（"已回答"超时提醒；缺省则不检查） */
  discussions?: (slug: string) => Promise<Discussion[]>
  /** 提醒订阅者处理已回答的讨论（经 SessionBridge；不改状态） */
  remindAnswered?: (slug: string, d: Discussion, minutes: number) => void
  /** 讨论停在 needs-user 超时：提醒 architect（天数，TK-469） */
  remindNeedsUser?: (slug: string, d: Discussion, days: number) => void
  /** 正在跑的压力段（D-89 / TK-438）：覆盖的任务与开始时间（毫秒）；没有返回 undefined */
  activeStress?: (slug: string) => Promise<{ taskIds: string[]; startedAt: number } | undefined>
  /** 主工作目录是否正在合并：存在 MERGE_HEAD 时返回它的修改时间（毫秒，近似合并开始时间），否则 undefined */
  mergeStartedAt?: (cwd: string) => Promise<number | undefined>
  /** MERGE_HEAD 与给定分支的 tip 比对，返回与之相同的分支名（TK-434：多个 review 任务时确定正在合并的是哪一个）；不匹配 / 无 MERGE_HEAD 返回 undefined */
  mergeHeadBranch?: (cwd: string, branches: string[]) => Promise<string | undefined>
  /** 工作目录当前检出的分支（detached / 不是 git 目录返回 undefined）：reviewer 停在临时分支上 = 正在合并该任务（TK-543） */
  currentBranch?: (cwd: string) => Promise<string | undefined>
  /** 任务的快进是否已暂缓（reviewer 已交付 merge_result，不再算正在合并） */
  mergeDeferred?: (slug: string, taskId: string) => boolean
  /** 进程快照（`ps`）：长时间运行的命令与系统过载提示用；缺省则不巡检这两项 */
  processes?: () => Promise<ProcInfo[]>
  /** 命令排除列表（常驻子进程：MCP server、语言服务等） */
  longRunExclude?: () => readonly string[]
  /** 1 分钟 load average 与 CPU 核数 */
  loadAvg?: () => { load1: number; cores: number }
  /** 会话的合并进行中状态（中性信息）：左栏显示 */
  setMerging?: (slug: string, session: string, info: MergingInfo | undefined) => void
  /** 会话下长时间运行的命令：左栏显示 ⏱ */
  setLongRunning?: (slug: string, session: string, cmds: LongRunningCmd[] | undefined) => void
  /** 系统过载（undefined = 恢复正常）：界面顶部提示 */
  setOverload?: (info: SystemLoadInfo | undefined) => void
  /** 写 error 事件（已去重） */
  report: (r: WatchdogReport) => void
  /** 在对应会话上显示 / 清除异常原因（左栏）；kind=task 为任务一致性提示（不是会话异常，不改变状态） */
  setAlert: (slug: string, session: string, text: string | undefined, kind: 'session' | 'task') => void
  /** 会话是否疑似卡住（值为已无输出的分钟数，没有则 undefined）：左栏显示为错误状态 */
  setStuck?: (slug: string, session: string, minutes: number | undefined) => void
  onError?: (message: string) => void
}

interface Problem {
  key: string
  session: string
  label: string
  detail: string
  /** 与任务相关的告警：首次出现时在这些任务上追加备注 */
  taskIds?: string[]
  /** 状态不变只报一次（问题消失后再出现才重新报告）；用于离线 / 失败这类不会自行变化的状态 */
  once?: boolean
  /** 覆盖默认的 error 事件去重间隔（毫秒）：长期存在、不会自行消失的问题用更长的节流（如同时多个任务，TK-146） */
  reportIntervalMs?: number
  /** 显式级别（本机看板 TK-27）：需要用户亲自处理的（如要重新登录）标 error；缺省由统一出口按提示类定级 */
  level?: 'error' | 'warn' | 'info'
}

/** 任务一致性类告警（TK-49，key 以 task- 开头）只是提示；其余是会话 / 环境异常。 */
export const alertKind = (p: { key: string }): 'session' | 'task' => (p.key.startsWith('task-') ? 'task' : 'session')

const MIN = 60_000

/**
 * 会话异常巡检：
 * 卡住（busy 很久且 PTY 长时间无输出）、意外离线 / 失败、MCP 服务无响应、reviewer 主工作目录长时间不干净 —— 只告警。
 * 任务状态一致性（TK-49）：只告警、不改状态（D-32 起 claimed 已废弃，原自动修正已移除）。
 */

export class Watchdog {
  private readonly busySince = new Map<string, number>()

  /** 已忙碌达到"可能卡住"门槛的会话：判断卡住靠终端输出，这些会话需要保持终端挂载（TK-116）。 */
  longBusy(now: number = Date.now()): Set<string> {
    const min = this.deps.thresholds.stuckBusyMin * MIN
    return new Set([...this.busySince].filter(([, since]) => this.awake(since, now) >= min).map(([name]) => name))
  }
  private readonly offlineSince = new Map<string, number>()
  private readonly dirtySince = new Map<string, number>()
  /** 本轮 integrationProblem 判定“reviewer 正在合并”的项目（TK-273）：这些项目的 review 任务不报 task-review-stale，合并时长由 merge-stale 负责 */
  private readonly mergingProjects = new Set<string>()
  private readonly lastReported = new Map<string, number>()
  /** 长时间运行的命令连续几次巡检在占用 CPU（`slug:longcmd:会话名:pid`） */
  private readonly busyCmdSamples = new Map<string, number>()
  /** 当前已显示异常原因的会话（slug:会话名），问题消失时清除 */
  private readonly alerted = new Set<string>()
  private readonly ownerDownSince = new Map<string, number>()
  /** review 且分支已合入的起点（`slug:任务号`）：持续够久才算 reviewer 漏记 merge_result（TK-153） */
  private readonly reviewMergedSince = new Map<string, number>()
  /** 已经在任务上追加过备注的任务告警（问题消失后清除，再次出现才会再追加） */
  private readonly noted = new Set<string>()
  /** 已确认合入主工作分支的 merged 任务（slug:id），不再重复检查 */
  private readonly mergedVerified = new Set<string>()
  /** 已报告过「不在主工作分支」的 merged 任务（slug:id），每个任务只报一次（本机看板 TK-27） */
  private readonly mergedMissingReported = new Set<string>()
  /** 已提醒过的"已回答"讨论（slug:id）；离开 answered 状态后清除 */
  private readonly answeredReminded = new Set<string>()
  /** needs-user 超时已提醒的讨论：key = slug:id，值 = 提醒时的 updatedAt（用户回复后 updatedAt 变了，计时重置、可再提醒） */
  private readonly needsUserReminded = new Map<string, string>()
  /** 已向 task-manager 提示过的疑似僵尸任务（slug:id → 时间）：6 小时内不重复；不再疑似后清除 */
  private readonly zombieNotified = new Map<string, number>()
  /** 会话开始闲置 / 休眠的时间（slug:会话名）：忙碌时清除（TK-308） */
  private readonly idleSince = new Map<string, number>()
  /** 各项目上次推进「挂起等 architect」计时的时间（TK-563） */
  private readonly waitCheckedAt = new Map<string, number>()
  /** 已催办过的任务（slug:任务号）：催办时间、当时任务的 updatedAt（变了 = 任务有更新，清零）、是否已升级（TK-308） */
  private readonly idleNudged = new Map<string, { at: number; taskUpdatedAt: string; escalated: boolean }>()
  private readonly sleeps: SleepLedger
  private mcpFailures = 0
  /** 本轮卡住已经发过的级别（slug:会话名）：since = 静默起点，输出恢复 / 不再忙碌后清零（TK-537） */
  private readonly stuckEscalation = new Map<string, { since: number; manager: boolean; user: boolean }>()
  /** 限额中 / 等待网络确认期间不计静默时长（slug:会话名 → 最近一次处于该状态的时间） */
  private readonly stuckFloor = new Map<string, number>()
  private overloadSince: number | undefined
  /** 本轮各会话的长时间运行命令（合并长时间未完成的提示里要带上） */
  private longByName = new Map<string, LongRunningCmd[]>()

  constructor(private readonly deps: WatchdogDeps) {
    this.sleeps = deps.sleeps ?? new SleepLedger(deps.now)
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** 记一段系统休眠（如 powerMonitor resume 报告的休眠时长）：此后的时长判断扣除它。 */
  noteSleep(sleptMs: number): void {
    this.sleeps.noteSleep(sleptMs)
  }

  private awake(since: number, now: number): number {
    return this.sleeps.awake(since, now)
  }

  async tick(): Promise<void> {
    const t = this.deps.thresholds
    if (!t.enabled) return
    const now = this.now()
    const projects = this.deps.projects()
    const mcpDown = await this.checkMcp(t)
    const activeAlerts = new Set<string>()
    const rawProcs = await this.snapshotProcesses()
    // ps 的 etime 是墙钟时间：扣掉休眠，免得休眠期间的短命辅助进程被当成“长时间运行”
    const procs = rawProcs?.map((x) => ({ ...x, elapsedMs: this.awake(now - x.elapsedMs, now) }))
    this.checkOverload(procs, now, t)
    for (const p of projects) {
      const problems: Problem[] = [...this.sessionProblems(p, now, t)]
      this.checkLongRunning(p, procs, now, t)
      try {
        const dirty = await this.integrationProblem(p, now, t)
        if (dirty) problems.push(dirty)
      } catch (e) {
        this.deps.onError?.(`检查主工作目录失败：${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        problems.push(...(await this.taskProblems(p, now, t)))
      } catch (e) {
        this.deps.onError?.(`检查任务状态失败：${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        await this.escalateStuck(p, now)
      } catch (e) {
        this.deps.onError?.(`长时间卡住升级失败：${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        await this.checkNeedsUserStale(p.slug, now, t)
      } catch (e) {
        this.deps.onError?.(`检查等待回答讨论失败：${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        await this.checkAnswered(p.slug, now, t)
      } catch (e) {
        this.deps.onError?.(`检查已回答讨论失败：${e instanceof Error ? e.message : String(e)}`)
      }
      if (mcpDown) {
        problems.push({ key: 'mcp', session: p.anchor, label: 'MCP 服务异常', detail: `本地 MCP 服务连续 ${this.mcpFailures} 次自检无响应，agent 的看板工具可能不可用` })
      }
      // 同一会话同一类的多条告警合并成一条（不再互相覆盖）；任务类只是提示，会话类才是异常。
      const texts = new Map<string, string[]>()
      for (const pr of problems) {
        const kind = alertKind(pr)
        const key = `${p.slug}\0${pr.session}\0${kind}`
        texts.set(key, [...(texts.get(key) ?? []), `${pr.label}：${pr.detail}`])
        this.maybeReport(p.slug, pr, now, t)
        this.noteOnce(p.slug, pr)
      }
      for (const [key, list] of texts) {
        activeAlerts.add(key)
        const [slug, session, kind] = key.split('\0')
        this.deps.setAlert(slug, session, list.join('\n'), kind as 'session' | 'task')
      }
      this.clearResolvedNotes(p.slug, problems)
      // 只报一次的告警：问题消失后清除记录，再次出现时重新报告
      const onceActive = new Set(problems.filter((pr) => pr.once).map((pr) => `${p.slug}:${pr.key}`))
      for (const k of [...this.lastReported.keys()]) if (k.startsWith(`${p.slug}:offline:`) && !onceActive.has(k)) this.lastReported.delete(k)
      // 长节流的任务组告警：问题消失（任务组变了 / 都完成了）后清除记录，免得 map 随任务组无限增长
      const multiActive = new Set(problems.filter((pr) => pr.reportIntervalMs !== undefined).map((pr) => `${p.slug}:${pr.key}`))
      for (const k of [...this.lastReported.keys()]) if (k.startsWith(`${p.slug}:task-multi:`) && !multiActive.has(k)) this.lastReported.delete(k)
    }
    // 问题已消失的会话：清除左栏的异常原因。
    for (const key of [...this.alerted]) {
      if (activeAlerts.has(key)) continue
      this.alerted.delete(key)
      const [slug, session, kind] = key.split('\0')
      this.deps.setAlert(slug, session, undefined, kind as 'session' | 'task')
    }
    for (const key of activeAlerts) this.alerted.add(key)
  }

  /** 讨论停在 answered 超过阈值（以 updatedAt 为准，任何后续回复 / 状态更新都会刷新）→ 提醒订阅者一次，不改状态。 */
  private async checkAnswered(slug: string, now: number, t: WatchdogThresholds): Promise<void> {
    if (!this.deps.discussions || !this.deps.remindAnswered) return
    const answered = (await this.deps.discussions(slug)).filter((d) => d.status === 'answered')
    const live = new Set(answered.map((d) => `${slug}:${d.id}`))
    for (const key of [...this.answeredReminded]) if (key.startsWith(`${slug}:`) && !live.has(key)) this.answeredReminded.delete(key)
    for (const d of answered) {
      const key = `${slug}:${d.id}`
      if (this.answeredReminded.has(key)) continue
      const age = this.awake(Date.parse(d.updatedAt), now)
      if (!Number.isFinite(age) || age < t.discussionAnsweredMin * MIN) continue
      this.answeredReminded.add(key)
      this.deps.remindAnswered(slug, d, Math.floor(age / MIN))
    }
  }

  /** 讨论停在 needs-user 超过阈值（默认 7 天，以 updatedAt 为准）→ 提醒 architect 一次；用户回复后 updatedAt 刷新，计时重置。 */
  private async checkNeedsUserStale(slug: string, now: number, t: WatchdogThresholds): Promise<void> {
    if (!this.deps.discussions || !this.deps.remindNeedsUser) return
    const waiting = (await this.deps.discussions(slug)).filter((d) => d.status === 'needs-user')
    const live = new Set(waiting.map((d) => `${slug}:${d.id}`))
    for (const key of [...this.needsUserReminded.keys()]) if (key.startsWith(`${slug}:`) && !live.has(key)) this.needsUserReminded.delete(key)
    for (const d of waiting) {
      const key = `${slug}:${d.id}`
      if (this.needsUserReminded.get(key) === d.updatedAt) continue
      const age = this.awake(Date.parse(d.updatedAt), now)
      if (!Number.isFinite(age) || age < t.discussionNeedsUserMin * MIN) continue
      this.needsUserReminded.set(key, d.updatedAt)
      this.deps.remindNeedsUser(slug, d, Math.max(1, Math.floor(age / (24 * 60 * MIN))))
    }
  }

  /** 任务告警首次出现时在相关任务上追加备注（持续存在的问题不重复追加）。 */
  private noteOnce(slug: string, pr: Problem): void {
    if (!pr.taskIds || !this.deps.noteTask) return
    for (const id of pr.taskIds) {
      const nk = `${slug}:${pr.key}:${id}`
      if (this.noted.has(nk)) continue
      this.noted.add(nk)
      this.deps.noteTask(slug, id, `watchdog：${pr.label}：${pr.detail}`, WATCHDOG_ACTOR).catch((e: unknown) => this.deps.onError?.(`追加任务备注失败：${e instanceof Error ? e.message : String(e)}`))
    }
  }

  private clearResolvedNotes(slug: string, problems: readonly Problem[]): void {
    const active = new Set(problems.flatMap((pr) => (pr.taskIds ?? []).map((id) => `${slug}:${pr.key}:${id}`)))
    for (const nk of [...this.noted]) if (nk.startsWith(`${slug}:`) && !active.has(nk)) this.noted.delete(nk)
  }

  /**
   * 任务状态一致性：
   * - 只告警：负责人离线、同一负责人多个 in_progress、review 已合入 / 久未合并、merged 但分支不在主工作分支。
   */
  private async taskProblems(p: WatchdogProject, now: number, t: WatchdogThresholds): Promise<Problem[]> {
    if (!this.deps.tasks) return []
    const tasks = await this.deps.tasks(p.slug)
    const status = new Map(p.sessions.map((s) => [s.name, s.status]))
    const problems: Problem[] = []

    // 1. 负责人离线（in_progress / rejected）：记录会话离线起点（含用户手动停止的）
    const owners = new Set(tasks.filter((x) => (x.status === 'in_progress' || x.status === 'rejected') && x.assignee).map((x) => x.assignee as string))
    for (const name of [...this.ownerDownSince.keys()]) {
      if (!name.startsWith(`${p.slug}:`)) continue
      const s = name.slice(p.slug.length + 1)
      const st = status.get(s)
      if (!owners.has(s) || (st !== 'offline' && st !== 'failed')) this.ownerDownSince.delete(name)
    }
    for (const owner of owners) {
      const st = status.get(owner)
      if (st !== 'offline' && st !== 'failed') continue
      const key = `${p.slug}:${owner}`
      const since = this.ownerDownSince.get(key) ?? now
      this.ownerDownSince.set(key, since)
      if (this.awake(since, now) < t.taskOwnerOfflineMin * MIN) continue
      const ids = tasks.filter((x) => (x.status === 'in_progress' || x.status === 'rejected') && x.assignee === owner).map((x) => x.id)
      problems.push({
        key: `task-owner-offline:${owner}`,
        session: owner,
        label: '任务负责人离线',
        detail: `${owner} 已离线超过 ${Math.floor(this.awake(since, now) / MIN)} 分钟，名下进行中 / 被打回的任务无人处理：${ids.join('、')}`,
        taskIds: ids
      })
    }

    // 3. 同一负责人同时多个 in_progress
    const byOwner = new Map<string, string[]>()
    for (const x of tasks) if (x.status === 'in_progress' && x.assignee) byOwner.set(x.assignee, [...(byOwner.get(x.assignee) ?? []), x.id])
    for (const [owner, ids] of byOwner) {
      if (ids.length < t.taskMultiInProgress) continue
      problems.push({
        // key 含任务组：同一组任务 6 小时内只记一次 error 事件（左栏提示仍每轮显示）；组变化才是新问题
        key: `task-multi:${owner}:${ids.join(',')}`,
        reportIntervalMs: MULTI_REPORT_INTERVAL_MS,
        session: owner,
        label: '同时进行多个任务',
        detail: `${owner} 同时有 ${ids.length} 个进行中的任务：${ids.join('、')}（任务应一个一个做，可能有任务忘了改状态）`,
        taskIds: ids
      })
    }

    // 3b. 疑似僵尸任务（TK-146）：只通知 task-manager，不改状态
    await this.checkZombies(p, tasks, status, now)

    // 3c. 执行中任务的负责人闲置 / 休眠：催办，仍无进展再通知 architect（TK-308）
    this.checkIdleOwners(p, tasks, now)

    // 3d. 挂起等 architect 的任务：超时再提醒，仍没处理通知用户（TK-563）
    await this.checkArchitectWaits(p, tasks, now)

    // 4. review：分支已合入主工作分支（reviewer 漏记 merge_result），或久未出合并结果
    const mergedInReview = new Set<string>()
    for (const x of tasks) {
      if (x.status !== 'review') continue
      if (needsConfirm(x)) continue // 等用户确认，没答复就一直等
      // 子任务合入的是父任务分支，不能拿主工作分支判断
      const merged = x.branch && x.parentId === undefined ? await this.deps.branchMerged?.(p.slug, x.branch) : undefined
      const mk = `${p.slug}:${x.id}`
      if (merged === true) {
        const since = this.reviewMergedSince.get(mk) ?? now
        this.reviewMergedSince.set(mk, since)
        mergedInReview.add(mk)
        if (this.awake(since, now) < t.taskReviewMergedMin * MIN) continue // 宽限期：reviewer 正常合并与记录 merge_result 之间
        problems.push({
          key: `task-review-merged:${x.id}`,
          session: x.assignee ?? p.anchor,
          label: '任务已合入但仍在 review',
          detail: `${x.id} 的分支 ${x.branch} 已经合入主工作分支，但没有记录合并结果${p.appMerge ? '' : '（reviewer 可能漏了 merge_result）'}`,
          taskIds: [x.id]
        })
        continue
      }
      // reviewer 正在合并（主工作目录有 MERGE_HEAD）：请求显然已收到，不报“久未合并”。当前合并的是哪个任务无法确定
      // （只知道有 review 任务），所以压掉该项目全部 review 任务；合并时长超限由 merge-stale 报告。合并结束后照常判定。
      if (this.mergingProjects.has(p.slug)) continue
      // reviewer 休眠（TK-275）：worker 发给休眠会话的消息会丢，合并请求的唤醒又可能因额度被跳过。
      // 这里兜底：直接走统一唤醒入口（额度期间会登记为重置后唤醒）并补送合并请求；告警文案按实际原因区分
      const reviewer = p.sessions.find((s) => s.role === 'reviewer')
      let reviewerNote = p.appMerge ? appMergeNote(p.appMerge, x.id) : '（reviewer 可能没收到合并请求）'
      if (reviewer?.status === 'dormant') {
        const quotaWait = this.deps.quotaWait?.(p.slug, reviewer.name)
        if (quotaWait) reviewerNote = `（reviewer 所在账号额度用完，${quotaWait.replace(/^限额中，/, '')}，恢复后自动唤醒）`
        else reviewerNote = '（reviewer 休眠，已唤醒）'
        this.deps.wakeSession?.(p.slug, reviewer.name)
        this.deps.notifyReviewer?.(p.slug, `review-wake:${x.id}:${x.updatedAt}`, `[flagship-event] ${x.id} 在 review，请合并${x.branch ? `，分支 ${x.branch}` : ''}（你休眠期间的合并请求没有送达）`)
      }
      const age = this.awake(Date.parse(x.updatedAt), now)
      if (Number.isFinite(age) && age >= t.taskReviewStaleMin * MIN) {
        problems.push({
          key: `task-review-stale:${x.id}`,
          session: x.assignee ?? p.anchor,
          label: '任务久未合并',
          detail: `${x.id} 已在 review ${Math.floor(age / MIN)} 分钟没有合并结果${reviewerNote}`,
          taskIds: [x.id]
        })
      }
    }

    // 状态已变（merged / 被打回等）或分支不再判定为已合入：清除宽限期起点
    for (const k of [...this.reviewMergedSince.keys()]) if (k.startsWith(`${p.slug}:`) && !mergedInReview.has(k)) this.reviewMergedSince.delete(k)

    // 5. merged 但分支不在主工作分支（已确认合入的不再重复检查；已报告过的也不再报——本机看板 TK-27）
    for (const x of tasks) {
      const vk = `${p.slug}:${x.id}`
      if (x.status !== 'merged' || !x.branch || this.mergedVerified.has(vk)) continue
      const parent = x.parentId === undefined ? undefined : tasks.find((p) => p.id === x.parentId)?.status
      if (x.parentId !== undefined && parent !== 'merged' && parent !== 'released') continue // 还在父任务分支上
      // 有 mergeCommit 时以它为准：分支被删除或被别的项目的同名分支覆盖（TK-202）时，分支 ref 不再可靠
      const viaCommit = x.mergeCommit ? await this.deps.commitMerged?.(p.slug, x.mergeCommit) : undefined
      const merged = viaCommit === true ? true : await this.deps.branchMerged?.(p.slug, x.branch)
      if (merged === true) this.mergedVerified.add(vk)
      else if (merged === false && !this.mergedMissingReported.has(vk)) {
        // 文本带任务号：统一出口查看板可知该任务已 merged，自动标注「已由 TK-n 跟踪」降为提示
        problems.push({
          key: `task-merged-missing:${x.id}`,
          session: x.assignee ?? p.anchor,
          label: '已合并的任务不在主工作分支',
          detail: `${x.id} 标记为已合并，但分支 ${x.branch} 不在主工作分支中（合并可能没有真正完成）`,
          taskIds: [x.id],
          once: true
        })
        this.mergedMissingReported.add(vk)
      }
    }
    return problems
  }

  /**
   * 同一负责人多个 in_progress 里"长时间没有活动"的任务（TK-110 那种暂停了却挂着）：向 task-manager 注入一次提示，
   * 同一任务 6 小时内只发一次。不自动改状态——是否真的暂停由 task-manager 按暂停流程（status=todo + notBefore）确认。
   */
  private async checkZombies(p: WatchdogProject, tasks: readonly Task[], status: ReadonlyMap<string, string>, now: number): Promise<void> {
    if (!this.deps.notifyTaskManager) return
    const commitAt = new Map<string, number | undefined>()
    const inProgress = tasks.filter((x) => x.status === 'in_progress' && x.assignee)
    const counts = new Map<string, number>()
    for (const x of inProgress) counts.set(x.assignee as string, (counts.get(x.assignee as string) ?? 0) + 1)
    for (const x of inProgress) {
      if ((counts.get(x.assignee as string) ?? 0) < 2 || !x.branch) continue
      try {
        commitAt.set(x.id, await this.deps.branchCommitAt?.(p.slug, x.branch))
      } catch {
        commitAt.set(x.id, undefined)
      }
    }
    const suspects = findZombieSuspects({ tasks, now, sessionStatus: (n) => status.get(n), branchCommitAt: (x) => commitAt.get(x.id) })
    const live = new Set(suspects.map((s) => `${p.slug}:${s.task.id}`))
    for (const k of [...this.zombieNotified.keys()]) if (k.startsWith(`${p.slug}:`) && !live.has(k)) this.zombieNotified.delete(k)
    for (const s of suspects) {
      const key = `${p.slug}:${s.task.id}`
      const last = this.zombieNotified.get(key)
      if (last !== undefined && now - last < ZOMBIE_NOTIFY_INTERVAL_MS) continue
      this.zombieNotified.set(key, now)
      this.deps.notifyTaskManager(p.slug, `zombie:${s.task.id}:${now}`, zombieMessage(s))
    }
  }

  /**
   * 执行中（in_progress / rejected）任务的负责人闲置或休眠 ≥ 15 分钟、任务这段时间没有更新、也没有待投递给它的注入：
   * 第一次唤醒并注入催办；催办后再过 30 分钟没有变化，通知 architect 并写一条事件（同一轮停摆只升级一次）。
   * 负责人忙碌、任务有更新、任务不再执行中都会清零；所属账号限额期间不触发。时长扣除系统休眠。
   */
  private checkIdleOwners(p: WatchdogProject, tasks: readonly Task[], now: number): void {
    const d = this.deps
    if (!d.nudgeSession) return
    const statusOf = new Map(p.sessions.map((s) => [s.name, s.status]))
    // 等待网络确认而暂停的会话（TK-333）：不算闲置、不催办，确认后重新计时
    const held = new Set(p.sessions.filter((s) => s.networkHold !== undefined).map((s) => s.name))
    for (const s of p.sessions) {
      const k = `${p.slug}:${s.name}`
      if (held.has(s.name)) this.idleSince.delete(k)
      else if (s.status === 'idle' || s.status === 'dormant') {
        if (!this.idleSince.has(k)) this.idleSince.set(k, now)
      } else if (s.status === 'busy' || s.status === 'waiting') this.idleSince.delete(k)
    }
    const live = new Set<string>()
    for (const x of tasks) {
      if ((x.status !== 'in_progress' && x.status !== 'rejected') || !x.assignee) continue
      const key = `${p.slug}:${x.id}`
      const st = statusOf.get(x.assignee)
      if (st === 'busy' || st === 'waiting' || held.has(x.assignee)) continue // 负责人在干活 / 等待网络确认：清零（不加入 live）
      if (st !== 'idle' && st !== 'dormant') {
        if (this.idleNudged.has(key)) live.add(key) // starting 等过渡状态：保留已催办的记录
        continue
      }
      live.add(key)
      if (d.quotaWait?.(p.slug, x.assignee)) continue
      if ((d.pendingInjections?.(p.slug, x.assignee) ?? 0) > 0) continue
      const nudged = this.idleNudged.get(key)
      if (nudged && nudged.taskUpdatedAt !== x.updatedAt) {
        this.idleNudged.delete(key) // 任务有更新：清零，重新计时
        live.delete(key)
        continue
      }
      if (!nudged) {
        const updated = Date.parse(x.updatedAt)
        const since = Math.max(this.idleSince.get(`${p.slug}:${x.assignee}`) ?? now, Number.isFinite(updated) ? updated : 0)
        const idleMs = this.awake(since, now)
        if (idleMs < IDLE_NUDGE_MS) continue
        const minutes = Math.floor(idleMs / MIN)
        this.idleNudged.set(key, { at: now, taskUpdatedAt: x.updatedAt, escalated: false })
        d.nudgeSession(p.slug, x.assignee, `idle-nudge:${x.id}:${now}`, nudgeMessage(x, minutes))
        d.recordEvent?.(p.slug, { kind: 'task_nudged', actor: WATCHDOG_ACTOR, ref: x.id, text: `${x.id} 的负责人 ${x.assignee} 已闲置 ${minutes} 分钟，已催办` })
      } else if (!nudged.escalated && this.awake(nudged.at, now) >= IDLE_ESCALATE_MS) {
        nudged.escalated = true
        const minutes = Math.floor((IDLE_NUDGE_MS + this.awake(nudged.at, now)) / MIN)
        d.notifyArchitect?.(p.slug, `idle-escalate:${x.id}:${now}`, escalateMessage(x, x.assignee, minutes))
        d.recordEvent?.(p.slug, { kind: 'task_stall_escalated', actor: WATCHDOG_ACTOR, ref: x.id, text: `${x.id} 停摆：负责人 ${x.assignee} 催办后仍无进展，已通知 architect` })
      }
    }
    for (const k of [...this.idleNudged.keys()]) if (k.startsWith(`${p.slug}:`) && !live.has(k)) this.idleNudged.delete(k)
  }

  /** 只把 architect 不忙、额度未用完、机器醒着的时间计入等待时长。 */
  private async checkArchitectWaits(p: WatchdogProject, tasks: readonly Task[], now: number): Promise<void> {
    const waits = this.deps.architectWaits?.(p.slug)
    if (!waits) return
    const architect = p.sessions.find((s) => s.role === 'architect')
    const since = this.waitCheckedAt.get(p.slug) ?? now
    this.waitCheckedAt.set(p.slug, now)
    const blocked = !architect || architect.status === 'busy' || architect.status === 'waiting' || architect.status === 'starting' || this.deps.quotaWait?.(p.slug, architect.name) !== undefined
    const { escalate } = await waits.advance(tasks, blocked ? 0 : this.awake(since, now))
    for (const e of escalate) {
      this.deps.report({
        slug: p.slug,
        key: `architect-wait:${e.task}`,
        session: architect?.name ?? p.anchor,
        label: '挂起任务没人处理',
        detail: `${e.task}《${e.title}》挂起等 Architect 处理，提醒后仍没有更新。原因：${e.reason}`,
        level: 'warn'
      })
    }
  }

  private async checkMcp(t: WatchdogThresholds): Promise<boolean> {
    let ok: boolean
    try {
      ok = await this.deps.probeMcp()
    } catch {
      ok = false
    }
    this.mcpFailures = ok ? 0 : this.mcpFailures + 1
    return this.mcpFailures >= t.mcpFailures
  }

  private *sessionProblems(p: WatchdogProject, now: number, t: WatchdogThresholds): Generator<Problem> {
    const seen = new Set<string>()
    for (const s of p.sessions) {
      seen.add(s.name)
      // busy 起点
      if (s.status === 'busy') {
        if (!this.busySince.has(s.name)) this.busySince.set(s.name, now)
      } else this.busySince.delete(s.name)
      // 离线 / 失败起点（手动停止不算）
      const down = (s.status === 'offline' || s.status === 'failed') && !p.manuallyStopped.has(s.name)
      if (down) {
        if (!this.offlineSince.has(s.name)) this.offlineSince.set(s.name, now)
      } else this.offlineSince.delete(s.name)

      const busyFor = this.busySince.has(s.name) ? this.awake(this.busySince.get(s.name) as number, now) : 0
      const last = this.deps.lastOutputAt(s.name)
      const stuck = s.status === 'busy' && busyFor >= t.stuckBusyMin * MIN && last !== undefined && this.awake(last, now) >= t.stuckSilentMin * MIN
      this.deps.setStuck?.(p.slug, s.name, stuck && last !== undefined ? Math.floor(this.awake(last, now) / MIN) : undefined)
      if (stuck && last !== undefined) {
        yield {
          key: `stuck:${s.name}`,
          session: s.name,
          label: '可能卡住',
          detail: `已忙碌 ${Math.floor(busyFor / MIN)} 分钟，且 ${Math.floor(this.awake(last, now) / MIN)} 分钟没有任何输出`
        }
      }
      const downFor = this.offlineSince.has(s.name) ? this.awake(this.offlineSince.get(s.name) as number, now) : 0
      if (down && downFor >= t.offlineMin * MIN) {
        // 自动恢复进行中（非手动停止都会被自动拉起）→ 提示「自动拉起中」（本机看板 TK-27）；
        // 需要重新登录的没人能自动处理（用户亲自处理）→ error
        const needLogin = s.authRequired === true
        yield {
          key: `offline:${s.name}`,
          session: s.name,
          once: true,
          label: s.status === 'failed' ? '会话失败' : '意外离线',
          detail: `会话${s.status === 'failed' ? '处于失败状态' : '已离线'}超过 ${Math.floor(downFor / MIN)} 分钟，不是在界面手动停止的${s.error ? `（${s.error}）` : ''}${needLogin ? '（需要重新登录）' : '（自动拉起中，重试用尽会另行通知）'}`,
          ...(needLogin ? { level: 'error' as const } : {})
        }
      }
    }
    // 已不在列表里的会话（如被删除的 worker）：清理状态
    for (const m of [this.busySince, this.offlineSince]) for (const name of [...m.keys()]) if (!seen.has(name) && name.startsWith(`${p.slug}-`)) m.delete(name)
  }

  /**
   * 会话忙碌且无输出超过 60 分钟通知 task-manager（休眠则唤醒），超过 3 小时仍未恢复再通知用户，每轮卡住每级只发一次；
   * 有新输出或不再忙碌即清零。账号限额期间、等待网络确认的会话不触发，这段时间也不计入静默时长。只提醒，不结束任何进程。
   */
  private async escalateStuck(p: WatchdogProject, now: number): Promise<void> {
    const d = this.deps
    for (const s of p.sessions) {
      const k = `${p.slug}:${s.name}`
      const busy = this.busySince.get(s.name)
      if (s.status !== 'busy' || busy === undefined) {
        this.stuckEscalation.delete(k)
        this.stuckFloor.delete(k)
        continue
      }
      if (s.networkHold !== undefined || d.quotaWait?.(p.slug, s.name) !== undefined) {
        this.stuckFloor.set(k, now)
        continue
      }
      const last = d.lastOutputAt(s.name)
      if (last === undefined) continue
      const since = Math.max(last, busy, this.stuckFloor.get(k) ?? 0)
      let sent = this.stuckEscalation.get(k)
      if (sent && sent.since !== since) {
        this.stuckEscalation.delete(k)
        sent = undefined
      }
      const silent = this.awake(since, now)
      if (silent < STUCK_NOTIFY_MS) continue
      const state = sent ?? { since, manager: false, user: false }
      this.stuckEscalation.set(k, state)
      const manager = !state.manager
      const user = !state.user && silent >= STUCK_USER_MS
      if (!manager && !user) continue
      // 先记下再 await：下一轮巡检与本轮重叠时不重复发
      state.manager = true
      if (user) state.user = true
      const tasks = ((await d.tasks?.(p.slug)) ?? []).filter((x) => x.assignee === s.name && (x.status === 'in_progress' || x.status === 'rejected'))
      const label = d.sessionLabel?.(p.slug, s.name) ?? s.name
      const userLabel = d.userLabel?.(p.slug, s.name) ?? s.name
      const minutes = Math.floor(silent / MIN)
      const cmds = (this.longByName.get(s.name) ?? []).map((c) => `${c.summary}（已运行 ${c.minutes} 分钟）`)
      const status = `${tasks.length > 0 ? `（任务 ${tasks.map((x) => x.id).join('、')}）` : ''}忙碌且已 ${minutes} 分钟没有任何输出${cmds.length > 0 ? `；长时间运行的命令：${cmds.slice(0, 3).join('、')}` : ''}`
      if (manager) {
        const tm = p.sessions.find((x) => x.role === (p.stuckRole ?? 'task-manager'))
        if (tm && tm.name !== s.name) {
          d.nudgeSession?.(p.slug, tm.name, `stuck-manager:${s.name}:${since}`, `[flagship-event] 可能卡住：${label}${status}。请查看并提醒该会话（合法的长任务确认后忽略即可）；不要结束它的子进程。`)
        }
      }
      if (user) {
        // 用户告警正文只写显示名（TK-538），不带 W-n
        d.report({ slug: p.slug, key: `stuck-user:${s.name}:${since}`, session: s.name, label: STUCK_USER_LABEL, detail: `${userLabel}${status}，请查看`, level: 'error', trackedBy: [] })
      }
    }
  }

  /** 进程快照（失败只记错误，本轮跳过长时间运行与过载检查）。 */
  private async snapshotProcesses(): Promise<ProcInfo[] | undefined> {
    if (!this.deps.processes) return undefined
    try {
      return await this.deps.processes()
    } catch (e) {
      this.deps.onError?.(`读取进程列表失败：${e instanceof Error ? e.message : String(e)}`)
      return undefined
    }
  }

  /** 会话下运行超过阈值的命令：更新左栏显示，并为每个命令写一条（去重的）事件。不会自动终止。 */
  private checkLongRunning(p: WatchdogProject, procs: ProcInfo[] | undefined, now: number, t: WatchdogThresholds): void {
    if (!procs || !this.deps.setLongRunning) return
    const exclude = this.deps.longRunExclude?.() ?? DEFAULT_LONGRUN_EXCLUDE
    const active = new Set<string>()
    for (const s of p.sessions) {
      const cmds = s.pid !== undefined && s.status !== 'offline' && s.status !== 'failed' ? longRunning(procs, s.pid, t.longRunMin * MIN, exclude, now) : []
      this.longByName.set(s.name, cmds)
      this.deps.setLongRunning(p.slug, s.name, cmds.length > 0 ? cmds : undefined)
      for (const c of cmds) {
        // 同一个 pid 只报一次（TK-195）：此前按 dedupeMin（30 分钟）去重，常驻进程会每 30 分钟重复报一次。
        // 取舍：不再有"仍在运行"的提醒——左栏仍显示这条长时间运行的命令，用户随时可见；进程结束后记录清除，新 pid 重新报。
        const key = `${p.slug}:longcmd:${s.name}:${c.pid}`
        // 一直接近 0% 的多半在等待（等网络、等后台结果），不提醒；单次采样不可靠，看连续几次（TK-635）
        const busy = c.cpu >= LONGRUN_BUSY_CPU ? (this.busyCmdSamples.get(key) ?? 0) + 1 : 0
        this.busyCmdSamples.set(key, busy)
        if (busy >= LONGRUN_BUSY_SAMPLES) this.maybeReport(p.slug, { key: `longcmd:${s.name}:${c.pid}`, session: s.name, label: '命令长时间运行', detail: `${s.name} 下的命令 ${c.summary} 已运行 ${c.minutes} 分钟且持续占用 CPU（含子进程 ${c.cpu}%），可在左栏确认后终止；不会自动终止`, once: true }, now, t)
        active.add(key)
      }
    }
    // 已结束的命令：清除"已报告"记录，免得 map 随进程无限增长（pid 复用时也能重新报）
    for (const map of [this.lastReported, this.busyCmdSamples]) for (const k of [...map.keys()]) if (k.startsWith(`${p.slug}:longcmd:`) && !active.has(k)) map.delete(k)
  }

  /** 1 分钟 load average 持续超过 核数 × 倍数 达到 overloadMin 分钟才提示（附 CPU 占用最高的 5 个进程）；恢复后清除。 */
  private checkOverload(procs: ProcInfo[] | undefined, now: number, t: WatchdogThresholds): void {
    if (!this.deps.loadAvg || !this.deps.setOverload) return
    const { load1, cores } = this.deps.loadAvg()
    if (!(load1 > cores * t.overloadFactor)) {
      this.overloadSince = undefined
      this.deps.setOverload(undefined)
      return
    }
    this.overloadSince ??= now
    const overFor = this.awake(this.overloadSince, now)
    const minutes = Math.floor(overFor / MIN)
    if (overFor < t.overloadMin * MIN) return
    this.deps.setOverload({ load: Math.round(load1 * 10) / 10, cores, minutes, top: procs ? topCpu(procs, 5) : [] })
  }

  /**
   * 正在合并的任务号（TK-434）：只有一个 review 任务时它就是正在合并的那个；有多个时只靠 MERGE_HEAD 与分支 tip 精确匹配，
   * 匹配不上就不标任务号，不按顺序猜。
   */
  private async mergingTaskId(cwd: string, reviewTasks: readonly Task[]): Promise<string | undefined> {
    if (reviewTasks.length === 1) return reviewTasks[0].id
    const branches = reviewTasks.map((x) => x.branch).filter((b): b is string => !!b)
    if (branches.length === 0 || !this.deps.mergeHeadBranch) return undefined
    const branch = await this.deps.mergeHeadBranch(cwd, branches)
    return reviewTasks.find((x) => x.branch === branch)?.id
  }

  /**
   * reviewer 在自己的 worktree 里合并（TK-514）时：合并 / 压力段进行中的状态看 reviewer 的工作目录，
   * 「主工作目录不干净」看真正的主工作目录（只有 app 的快进会动它）；两者是同一目录（旧项目）时按原逻辑一起判定。
   */
  private async integrationProblem(p: WatchdogProject, now: number, t: WatchdogThresholds): Promise<Problem | undefined> {
    const reviewer = p.sessions.find((s) => s.role === 'reviewer')
    const integ = p.integrationDir
    if (p.appMerge) {
      const busy = this.appMergeProblem(p, p.appMerge, now, t)
      if (busy || !integ) return busy
    } else if (!integ || !reviewer?.cwd || resolve(integ) === resolve(reviewer.cwd)) return this.reviewerProblem(p, now, t, true)
    const busy = p.appMerge ? undefined : await this.reviewerProblem(p, now, t, false)
    if (busy) return busy
    const key = `dirty:${p.slug}`
    if (!(await this.deps.gitDirty(integ))) {
      this.dirtySince.delete(key)
      return undefined
    }
    const since = this.dirtySince.get(key) ?? now
    this.dirtySince.set(key, since)
    if (this.awake(since, now) < t.dirtyMin * MIN) return undefined
    const files = await this.deps.dirtyDetail?.(p.slug, integ).catch(() => undefined)
    return {
      key,
      session: reviewer?.name ?? p.anchor,
      label: INTEGRATION_DIRTY_LABEL,
      detail: `${integ} 有未提交的改动已超过 ${Math.floor(this.awake(since, now) / MIN)} 分钟（主工作分支的快进会被暂缓，需要用户清理）${files ? `：\n${files}` : ''}`
    }
  }

  /** app 自动合并（TK-557）：正在合并时不报「久未合并」，超过 mergeStaleMin 才提示并写明停在哪一步。 */
  private appMergeProblem(p: WatchdogProject, view: AppMergeView, now: number, t: WatchdogThresholds): Problem | undefined {
    this.mergingProjects.delete(p.slug)
    const running = [view.current, view.stress].filter((c) => c !== undefined)
    if (running.length === 0) return undefined
    this.mergingProjects.add(p.slug)
    const minutesOf = (c: AppMergeCurrent): number => Math.floor(this.awake(c.startedAt, now) / MIN)
    const c = running.find((x) => minutesOf(x) >= t.mergeStaleMin)
    if (!c) return undefined
    const minutes = minutesOf(c)
    const what = c.kind === 'stress' ? `压力段（覆盖 ${(c.taskIds ?? []).join('、')}）` : c.kind === 'sync' ? `把主线同步到父任务 ${c.taskId}` : `${c.taskId} 的合并`
    return {
      key: `merge-stale:${p.slug}`,
      session: p.anchor,
      label: c.kind === 'stress' ? '压力段长时间未完成' : c.kind === 'sync' ? '同步主线长时间未完成' : '合并长时间未完成',
      detail: `${what}已进行 ${minutes} 分钟，当前步骤：${c.step}${c.command ? `（${c.command}）` : ''}`
    }
  }

  /** reviewer 工作目录的合并 / 压力段状态；dirtyAlert 时它不干净且不在合并中也报「主工作目录不干净」（reviewer 就在主工作目录合并的旧项目）。 */
  private async reviewerProblem(p: WatchdogProject, now: number, t: WatchdogThresholds, dirtyAlert: boolean): Promise<Problem | undefined> {
    const reviewer = p.sessions.find((s) => s.role === 'reviewer')
    // 分开判定时用另一个键，免得 reviewer 目录的状态清掉主工作目录的计时
    const key = dirtyAlert ? `dirty:${p.slug}` : `reviewer-dirty:${p.slug}`
    this.mergingProjects.delete(p.slug)
    if (!reviewer || !reviewer.cwd || reviewer.status === 'offline' || reviewer.status === 'failed') {
      this.dirtySince.delete(key)
      if (reviewer) this.deps.setMerging?.(p.slug, reviewer.name, undefined)
      return undefined
    }
    // 停在临时分支 review/TK-n-… 上且 TK-n 仍在 review（TK-543）：从切分支到 merge_result（含跑检查、合并提交之后）都算正在合并
    const reviewing = await this.reviewingTask(p, reviewer.cwd)
    if (reviewing) {
      this.dirtySince.delete(key)
      this.mergingProjects.add(p.slug)
      const minutes = reviewing.startedAt === undefined ? 0 : Math.floor(this.awake(reviewing.startedAt, now) / MIN)
      this.deps.setMerging?.(p.slug, reviewer.name, { taskId: reviewing.taskId, minutes })
      return this.mergeStaleProblem(p, reviewer.name, `${reviewing.taskId} 的合并`, minutes, t)
    }
    // 压力段进行中（TK-438）：reviewer 在主工作分支顶端补跑压力段（主工作目录干净），左栏显示「压力段：覆盖 TK-a +N」；
    // 中途有 MERGE_HEAD（先处理合并）时按合并显示
    const stress = await this.deps.activeStress?.(p.slug)
    const stressShown = stress !== undefined && (await this.deps.mergeStartedAt?.(reviewer.cwd)) === undefined
    const dirty = await this.deps.gitDirty(reviewer.cwd)
    if (stress && stressShown) {
      this.mergingProjects.add(p.slug)
      const minutes = Math.floor(this.awake(stress.startedAt, now) / MIN)
      this.deps.setMerging?.(p.slug, reviewer.name, { kind: 'stress', taskId: stress.taskIds[0], taskIds: stress.taskIds, minutes })
      if (!dirty) {
        this.dirtySince.delete(key)
        if (minutes < t.mergeStaleMin) return undefined
        const cmds = this.longByName.get(reviewer.name) ?? []
        return {
          key: `merge-stale:${p.slug}`,
          session: reviewer.name,
          label: '压力段长时间未完成',
          detail: `压力段（覆盖 ${stress.taskIds.join('、')}）已进行 ${minutes} 分钟${cmds.length > 0 ? `；它下面还在运行：${cmds.map((c) => `${c.summary}（${c.minutes} 分钟）`).join('、')}` : ''}`
        }
      }
    } else if (!dirty) {
      this.dirtySince.delete(key)
      this.deps.setMerging?.(p.slug, reviewer.name, undefined)
      return undefined
    }
    // 不干净但存在 MERGE_HEAD、reviewer 存活、且有任务在 review：是 reviewer 正在进行的合并，不是外来改动。
    // 中性信息（左栏显示"合并进行中"），只有超过 mergeStaleMin 才提示，并附上它下面长时间运行的命令。
    const mergeAt = await this.deps.mergeStartedAt?.(reviewer.cwd)
    if (mergeAt !== undefined) {
      const reviewTasks = this.deps.tasks ? (await this.deps.tasks(p.slug)).filter((x) => x.status === 'review') : []
      if (reviewTasks.length > 0) {
        this.dirtySince.delete(key)
        this.mergingProjects.add(p.slug)
        const minutes = Math.floor(this.awake(mergeAt, now) / MIN)
        const taskId = await this.mergingTaskId(reviewer.cwd, reviewTasks)
        this.deps.setMerging?.(p.slug, reviewer.name, taskId ? { taskId, minutes } : { minutes })
        return this.mergeStaleProblem(p, reviewer.name, taskId ? `${taskId} 的合并` : '主工作目录的合并', minutes, t)
      }
    }
    if (!stressShown) this.deps.setMerging?.(p.slug, reviewer.name, undefined)
    if (!dirtyAlert) return undefined
    const since = this.dirtySince.get(key) ?? now
    this.dirtySince.set(key, since)
    if (this.awake(since, now) < t.dirtyMin * MIN) return undefined
    const files = await this.deps.dirtyDetail?.(p.slug, reviewer.cwd).catch(() => undefined)
    return {
      key,
      session: reviewer.name,
      label: INTEGRATION_DIRTY_LABEL,
      detail: `${reviewer.cwd} 有未提交的改动已超过 ${Math.floor(this.awake(since, now) / MIN)} 分钟（合并会被"暂缓"，需要用户清理）${files ? `：\n${files}` : ''}`
    }
  }

  /** 合并超过 mergeStaleMin 的提示，附上 reviewer 下面长时间运行的命令。 */
  private mergeStaleProblem(p: WatchdogProject, session: string, what: string, minutes: number, t: WatchdogThresholds): Problem | undefined {
    if (minutes < t.mergeStaleMin) return undefined
    const cmds = this.longByName.get(session) ?? []
    return {
      key: `merge-stale:${p.slug}`,
      session,
      label: '合并长时间未完成',
      detail: `${what}已进行 ${minutes} 分钟${cmds.length > 0 ? `；它下面还在运行：${cmds.map((c) => `${c.summary}（${c.minutes} 分钟）`).join('、')}` : ''}`
    }
  }

  /** reviewer 目录停在某任务的临时分支上、该任务仍在 review 且快进没有暂缓；任务号以分支名为准。 */
  private async reviewingTask(p: WatchdogProject, cwd: string): Promise<{ taskId: string; startedAt?: number } | undefined> {
    const branch = await this.deps.currentBranch?.(cwd)
    const taskId = branch === undefined ? undefined : taskOfReviewBranch(branch)
    if (branch === undefined || taskId === undefined || !this.deps.tasks) return undefined
    if (this.deps.mergeDeferred?.(p.slug, taskId)) return undefined
    if (!(await this.deps.tasks(p.slug)).some((x) => x.id === taskId && x.status === 'review')) return undefined
    const startedAt = reviewBranchStartedAt(branch)
    return { taskId, ...(startedAt === undefined ? {} : { startedAt }) }
  }

  private maybeReport(slug: string, pr: Problem, now: number, t: WatchdogThresholds): void {
    const key = `${slug}:${pr.key}`
    const last = this.lastReported.get(key)
    if (last !== undefined && (pr.once || now - last < (pr.reportIntervalMs ?? t.dedupeMin * MIN))) return
    this.lastReported.set(key, now)
    this.deps.report({ slug, key: pr.key, session: pr.session, label: pr.label, detail: pr.detail })
  }
}
