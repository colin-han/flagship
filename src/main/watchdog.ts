import type { Discussion, SessionRuntime, Task, WatchdogThresholds } from '../shared/types'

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
  taskClaimedMin: 3,
  taskOwnerOfflineMin: 10,
  taskMultiInProgress: 2,
  taskReviewStaleMin: 30,
  discussionAnsweredMin: 30
}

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
}

export interface WatchdogDeps {
  thresholds: WatchdogThresholds
  now?: () => number
  projects: () => WatchdogProject[]
  /** PTY 最近一次输出的时间（毫秒）；未挂载 / 从未输出返回 undefined */
  lastOutputAt: (sessionName: string) => number | undefined
  /** 本地 MCP 服务自检：服务在响应返回 true */
  probeMcp: () => Promise<boolean>
  /** reviewer 的集成目录是否有未提交改动（git status --porcelain 非空） */
  gitDirty: (cwd: string) => Promise<boolean>
  /** 项目的全部任务（任务状态一致性巡检；缺省则不巡检任务） */
  tasks?: (slug: string) => Promise<Task[]>
  /** 以 actor 身份修改任务状态并追加进展记录（自动修正用） */
  updateTask?: (slug: string, id: string, patch: { status: 'in_progress'; note: string }, actor: string) => Promise<void>
  /** 在任务上追加一条备注（告警留痕） */
  noteTask?: (slug: string, id: string, note: string, actor: string) => Promise<void>
  /** 分支是否已是项目主工作分支的祖先（已合入）；分支不存在 / 无法判断返回 undefined */
  branchMerged?: (slug: string, branch: string) => Promise<boolean | undefined>
  /** 项目的全部讨论（"已回答"超时提醒；缺省则不检查） */
  discussions?: (slug: string) => Promise<Discussion[]>
  /** 提醒订阅者处理已回答的讨论（经 SessionBridge；不改状态） */
  remindAnswered?: (slug: string, d: Discussion, minutes: number) => void
  /** 写 error 事件（已去重） */
  report: (r: WatchdogReport) => void
  /** 在对应会话上显示 / 清除异常原因（左栏） */
  setAlert: (slug: string, session: string, text: string | undefined) => void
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
}

const MIN = 60_000

/**
 * 会话异常巡检：
 * 卡住（busy 很久且 PTY 长时间无输出）、意外离线 / 失败、MCP 服务无响应、reviewer 集成目录长时间不干净 —— 只告警。
 * 任务状态一致性（TK-49）：只有一种确定无误的情况会自动修正（claimed 超时且负责人 busy → in_progress），其余只告警、不改状态。
 */
export class Watchdog {
  private readonly busySince = new Map<string, number>()
  private readonly offlineSince = new Map<string, number>()
  private readonly dirtySince = new Map<string, number>()
  private readonly lastReported = new Map<string, number>()
  /** 当前已显示异常原因的会话（slug:会话名），问题消失时清除 */
  private readonly alerted = new Set<string>()
  private readonly ownerDownSince = new Map<string, number>()
  /** 已经在任务上追加过备注的任务告警（问题消失后清除，再次出现才会再追加） */
  private readonly noted = new Set<string>()
  /** 已确认合入主工作分支的 merged 任务（slug:id），不再重复检查 */
  private readonly mergedVerified = new Set<string>()
  /** 已提醒过的"已回答"讨论（slug:id）；离开 answered 状态后清除 */
  private readonly answeredReminded = new Set<string>()
  private mcpFailures = 0

  constructor(private readonly deps: WatchdogDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  async tick(): Promise<void> {
    const t = this.deps.thresholds
    if (!t.enabled) return
    const now = this.now()
    const projects = this.deps.projects()
    const mcpDown = await this.checkMcp(t)
    const activeAlerts = new Set<string>()
    for (const p of projects) {
      const problems: Problem[] = [...this.sessionProblems(p, now, t)]
      try {
        const dirty = await this.integrationProblem(p, now, t)
        if (dirty) problems.push(dirty)
      } catch (e) {
        this.deps.onError?.(`检查集成目录失败：${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        problems.push(...(await this.taskProblems(p, now, t)))
      } catch (e) {
        this.deps.onError?.(`检查任务状态失败：${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        await this.checkAnswered(p.slug, now, t)
      } catch (e) {
        this.deps.onError?.(`检查已回答讨论失败：${e instanceof Error ? e.message : String(e)}`)
      }
      if (mcpDown) {
        problems.push({ key: 'mcp', session: p.anchor, label: 'MCP 服务异常', detail: `本地 MCP 服务连续 ${this.mcpFailures} 次自检无响应，agent 的看板工具可能不可用` })
      }
      for (const pr of problems) {
        activeAlerts.add(`${p.slug}:${pr.session}`)
        this.deps.setAlert(p.slug, pr.session, `${pr.label}：${pr.detail}`)
        this.maybeReport(p.slug, pr, now, t)
        this.noteOnce(p.slug, pr)
      }
      this.clearResolvedNotes(p.slug, problems)
    }
    // 问题已消失的会话：清除左栏的异常原因。
    for (const key of [...this.alerted]) {
      if (activeAlerts.has(key)) continue
      this.alerted.delete(key)
      const i = key.indexOf(':')
      this.deps.setAlert(key.slice(0, i), key.slice(i + 1), undefined)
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
      const age = now - Date.parse(d.updatedAt)
      if (!Number.isFinite(age) || age < t.discussionAnsweredMin * MIN) continue
      this.answeredReminded.add(key)
      this.deps.remindAnswered(slug, d, Math.floor(age / MIN))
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
   * - 自动修正（唯一）：claimed 超过 taskClaimedMin，且负责人会话 busy → in_progress（actor 为 flagship-watchdog）；
   * - 只告警：负责人离线、同一负责人多个 in_progress、review 已合入 / 久未合并、merged 但分支不在主工作分支。
   */
  private async taskProblems(p: WatchdogProject, now: number, t: WatchdogThresholds): Promise<Problem[]> {
    if (!this.deps.tasks) return []
    const tasks = await this.deps.tasks(p.slug)
    const status = new Map(p.sessions.map((s) => [s.name, s.status]))
    const problems: Problem[] = []

    // 1. 确定性自动修正
    for (const task of tasks) {
      if (task.status !== 'claimed' || !task.assignee || status.get(task.assignee) !== 'busy') continue
      const age = now - Date.parse(task.updatedAt)
      if (!Number.isFinite(age) || age < t.taskClaimedMin * MIN) continue
      try {
        await this.deps.updateTask?.(p.slug, task.id, { status: 'in_progress', note: 'watchdog：负责人已在工作，自动标为执行中' }, WATCHDOG_ACTOR)
      } catch (e) {
        // 与负责人自己的更新撞车（状态已变）等：下一轮会看到最新状态，不算错误。
        this.deps.onError?.(`自动修正 ${task.id} 失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // 2. 负责人离线（in_progress / rejected）：记录会话离线起点（含用户手动停止的）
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
      if (now - since < t.taskOwnerOfflineMin * MIN) continue
      const ids = tasks.filter((x) => (x.status === 'in_progress' || x.status === 'rejected') && x.assignee === owner).map((x) => x.id)
      problems.push({
        key: `task-owner-offline:${owner}`,
        session: owner,
        label: '任务负责人离线',
        detail: `${owner} 已离线超过 ${Math.floor((now - since) / MIN)} 分钟，名下进行中 / 被打回的任务无人处理：${ids.join('、')}`,
        taskIds: ids
      })
    }

    // 3. 同一负责人同时多个 in_progress
    const byOwner = new Map<string, string[]>()
    for (const x of tasks) if (x.status === 'in_progress' && x.assignee) byOwner.set(x.assignee, [...(byOwner.get(x.assignee) ?? []), x.id])
    for (const [owner, ids] of byOwner) {
      if (ids.length < t.taskMultiInProgress) continue
      problems.push({
        key: `task-multi:${owner}`,
        session: owner,
        label: '同时进行多个任务',
        detail: `${owner} 同时有 ${ids.length} 个进行中的任务：${ids.join('、')}（任务应一个一个做，可能有任务忘了改状态）`,
        taskIds: ids
      })
    }

    // 4. review：分支已合入主工作分支（reviewer 漏记 merge_result），或久未出合并结果
    for (const x of tasks) {
      if (x.status !== 'review') continue
      const merged = x.branch ? await this.deps.branchMerged?.(p.slug, x.branch) : undefined
      if (merged === true) {
        problems.push({
          key: `task-review-merged:${x.id}`,
          session: x.assignee ?? p.anchor,
          label: '任务已合入但仍在 review',
          detail: `${x.id} 的分支 ${x.branch} 已经合入主工作分支，但没有记录合并结果（reviewer 可能漏了 merge_result）`,
          taskIds: [x.id]
        })
        continue
      }
      const age = now - Date.parse(x.updatedAt)
      if (Number.isFinite(age) && age >= t.taskReviewStaleMin * MIN) {
        problems.push({
          key: `task-review-stale:${x.id}`,
          session: x.assignee ?? p.anchor,
          label: '任务久未合并',
          detail: `${x.id} 已在 review ${Math.floor(age / MIN)} 分钟没有合并结果（reviewer 可能没收到合并请求）`,
          taskIds: [x.id]
        })
      }
    }

    // 5. merged 但分支不在主工作分支（已确认合入的不再重复检查）
    for (const x of tasks) {
      const vk = `${p.slug}:${x.id}`
      if (x.status !== 'merged' || !x.branch || this.mergedVerified.has(vk)) continue
      const merged = await this.deps.branchMerged?.(p.slug, x.branch)
      if (merged === true) this.mergedVerified.add(vk)
      else if (merged === false) {
        problems.push({
          key: `task-merged-missing:${x.id}`,
          session: x.assignee ?? p.anchor,
          label: '已合并的任务不在主工作分支',
          detail: `${x.id} 标记为已合并，但分支 ${x.branch} 不在主工作分支中（合并可能没有真正完成）`,
          taskIds: [x.id]
        })
      }
    }
    return problems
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

      const busyFor = this.busySince.has(s.name) ? now - (this.busySince.get(s.name) as number) : 0
      const last = this.deps.lastOutputAt(s.name)
      const stuck = s.status === 'busy' && busyFor >= t.stuckBusyMin * MIN && last !== undefined && now - last >= t.stuckSilentMin * MIN
      this.deps.setStuck?.(p.slug, s.name, stuck && last !== undefined ? Math.floor((now - last) / MIN) : undefined)
      if (stuck && last !== undefined) {
        yield {
          key: `stuck:${s.name}`,
          session: s.name,
          label: '可能卡住',
          detail: `已忙碌 ${Math.floor(busyFor / MIN)} 分钟，且 ${Math.floor((now - last) / MIN)} 分钟没有任何输出`
        }
      }
      const downFor = this.offlineSince.has(s.name) ? now - (this.offlineSince.get(s.name) as number) : 0
      if (down && downFor >= t.offlineMin * MIN) {
        yield {
          key: `offline:${s.name}`,
          session: s.name,
          label: s.status === 'failed' ? '会话失败' : '意外离线',
          detail: `会话${s.status === 'failed' ? '处于失败状态' : '已离线'}超过 ${Math.floor(downFor / MIN)} 分钟，不是在界面手动停止的${s.error ? `（${s.error}）` : ''}`
        }
      }
    }
    // 已不在列表里的会话（如被删除的 worker）：清理状态
    for (const m of [this.busySince, this.offlineSince]) for (const name of [...m.keys()]) if (!seen.has(name) && name.startsWith(`${p.slug}-`)) m.delete(name)
  }

  private async integrationProblem(p: WatchdogProject, now: number, t: WatchdogThresholds): Promise<Problem | undefined> {
    const reviewer = p.sessions.find((s) => s.role === 'reviewer')
    const key = `dirty:${p.slug}`
    if (!reviewer || !reviewer.cwd || reviewer.status === 'offline' || reviewer.status === 'failed') {
      this.dirtySince.delete(key)
      return undefined
    }
    if (!(await this.deps.gitDirty(reviewer.cwd))) {
      this.dirtySince.delete(key)
      return undefined
    }
    const since = this.dirtySince.get(key) ?? now
    this.dirtySince.set(key, since)
    if (now - since < t.dirtyMin * MIN) return undefined
    return {
      key,
      session: reviewer.name,
      label: '集成目录不干净',
      detail: `${reviewer.cwd} 有未提交的改动已超过 ${Math.floor((now - since) / MIN)} 分钟（合并会被"暂缓"，需要用户清理）`
    }
  }

  private maybeReport(slug: string, pr: Problem, now: number, t: WatchdogThresholds): void {
    const key = `${slug}:${pr.key}`
    const last = this.lastReported.get(key)
    if (last !== undefined && now - last < t.dedupeMin * MIN) return
    this.lastReported.set(key, now)
    this.deps.report({ slug, key: pr.key, session: pr.session, label: pr.label, detail: pr.detail })
  }
}
