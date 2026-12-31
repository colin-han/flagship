import { isTaskClosed } from '@flagship/board-core'
import { IPC_PUSH } from '../../shared/ipc'
import { activeSessionNames, ROLE_SWITCH_KEYS, ROLE_SWITCHES, retiredRoles, switchedOnText, switchOn, visibleRuntimes, type RoleSwitchKey } from '../../shared/roleSwitches'
import type { SessionConfig, SessionStatus } from '../../shared/types'
import { labelOfSessionName } from '../../shared/workerIdentity'
import type { AppController } from '../appController'
import { taskOfReviewBranch } from '../git/reviewLanding'
import { mergeRequestMessage } from '../project/mergeNotice'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'

/** RoleSwitchService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type RoleSwitchServiceHost = Pick<AppController, 'contexts' | 'injectorFor' | 'overview' | 'pushProject' | 'userInput' | 'wakeSession' | 'checkDispatch'>

/** 会话空闲满这么久才算手上没活（SendMessage 送达、回合之间有短暂空闲）。 */
export const RETIRE_IDLE_MS = 30_000
/** 收尾最多等这么久：会话卡住时不能让切换永远完不成；停止后仍没处理的输入由 app 直接送达。 */
export const RETIRE_MAX_WAIT_MS = 10 * 60_000

const ALIVE: ReadonlySet<SessionStatus> = new Set<SessionStatus>(['idle', 'busy', 'waiting', 'starting'])

/** 某个开关的专属步骤；通用的停止 / 恢复 / 隐藏由 RoleSwitchService 处理。 */
export interface RoleSwitchHooks {
  /** 打开前的检查，不满足时抛错（设置不会保存） */
  check?: (ctx: ProjectContext) => void
  /** 关闭前的检查，不满足时抛错（设置不会保存） */
  checkOff?: (ctx: ProjectContext) => Promise<void>
  /** 刚打开（配置已保存） */
  onEnabled?: (ctx: ProjectContext) => Promise<void>
  /** 刚关闭（配置已保存，会话即将拉起） */
  onDisabled?: (ctx: ProjectContext) => Promise<void>
  /** 收尾：把该角色还没开始处理的东西交出去；返回手上是否已经没有没做完的 */
  drained: (ctx: ProjectContext, role: string) => Promise<boolean>
  /** 会话已停止：接手它没做完的（正常收尾时没有） */
  takeOver?: (ctx: ProjectContext, role: string) => Promise<void>
  /** 关闭后、重新启动会话前要等的事（在后台等，不挡设置保存） */
  beforeRestore?: (ctx: ProjectContext) => Promise<void>
  /** 收尾最多等多久；缺省 {@link RETIRE_MAX_WAIT_MS} */
  maxWaitMs?: number
  /** 手上还有没做完的、但会话一直空闲：满这么久就不再等；缺省 2 × {@link RETIRE_IDLE_MS} */
  stalledMs?: number
}

/**
 * 停用角色的项目开关（lead-slot.md §3）：打开 → 先按原方式做完手上的事，再停止会话；关闭 → 重新启动。
 * 会话配置与 memory 不动。没停完时退出 app，重新打开后继续收尾。
 */
export class RoleSwitchService {
  private readonly settling = new Map<string, Promise<void>>()
  /** `slug:role` → 连续空闲的起点 / 开始收尾的时间 */
  private readonly idleSince = new Map<string, number>()
  private readonly since = new Map<string, number>()
  /** 已经收尾完、停下的角色：不再重复检查（会话又活了会重新收尾） */
  private readonly done = new Set<string>()

  constructor(
    private readonly h: RoleSwitchServiceHost,
    private readonly hooks: Record<RoleSwitchKey, RoleSwitchHooks>
  ) {}

  /** 保存设置前调用：不能打开 / 关闭时抛错。 */
  async check(ctx: ProjectContext, key: RoleSwitchKey, on: boolean): Promise<void> {
    if (on) this.hooks[key].check?.(ctx)
    else await this.hooks[key].checkOff?.(ctx)
  }

  /** 开关变化（配置已保存）后调用。 */
  async changed(ctx: ProjectContext, key: RoleSwitchKey, actor: string): Promise<void> {
    const on = switchOn(ctx.cfg, key)
    const { label, roles } = ROLE_SWITCHES[key]
    const names = roles.filter((r) => ctx.sessionNames[r] !== undefined)
    this.pushSessions(ctx)
    await ctx.events
      .append({ actor, kind: 'session_status', text: names.length === 0 ? (on ? switchedOnText(key) : `已关闭「${label}」`) : on ? `${switchedOnText(key)}：${names.join('、')} 处理完手上的消息后停止，配置与 memory 保留` : `已关闭「${label}」：${names.join('、')} 恢复运行` })
      .catch((e: unknown) => console.error('[开关] 写入事件失败：', errMsg(e)))
    if (on) {
      await this.hooks[key].onEnabled?.(ctx)
      void this.settle(ctx)
      return
    }
    await this.settling.get(ctx.cfg.slug)
    await this.hooks[key].onDisabled?.(ctx)
    const back = names.filter((r) => !retiredRoles(ctx.cfg).has(r))
    for (const role of back) {
      this.forget(ctx, role)
      ctx.manuallyStopped.delete(ctx.sessionNames[role])
    }
    if (!ctx.activated) return
    const { beforeRestore } = this.hooks[key]
    if (beforeRestore) {
      void beforeRestore(ctx)
        .then(() => {
          if (ctx.activated && !switchOn(ctx.cfg, key)) this.restore(ctx, back)
        })
        .catch((e: unknown) => console.error('[开关] 恢复前的收尾失败：', errMsg(e)))
    } else this.restore(ctx, back)
  }

  private restore(ctx: ProjectContext, back: readonly string[]): void {
    // 启动要几十秒，不挡住设置保存；期间发来的消息照旧排队
    const alive = new Set(ctx.sessions.list().filter((r) => ALIVE.has(r.status)).map((r) => r.role)) // 还没停下就关掉了：继续用
    for (const role of back) if (!alive.has(role)) void ctx.sessions.start(role).catch((e: unknown) => console.error(`[开关] 恢复 ${role} 失败：`, errMsg(e)))
  }

  /** 推给界面的会话列表（不含被停用的角色）。 */
  private pushSessions(ctx: ProjectContext): void {
    this.h.pushProject(ctx.cfg.slug, IPC_PUSH.sessions, visibleRuntimes(ctx.cfg, ctx.sessions.list()))
    this.h.overview.changed()
  }

  private forget(ctx: ProjectContext, role: string): void {
    this.idleSince.delete(`${ctx.cfg.slug}:${role}`)
    this.since.delete(`${ctx.cfg.slug}:${role}`)
    this.done.delete(`${ctx.cfg.slug}:${role}`)
  }

  /** 推进收尾（会话状态变化与每次轮询时调用，幂等）：手上没活了就停止。没有开关打开时立即返回。 */
  settle(ctx: ProjectContext, now: number = Date.now()): Promise<void> {
    if (!ctx.activated || retiredRoles(ctx.cfg).size === 0) return Promise.resolve()
    const slug = ctx.cfg.slug
    const running = this.settling.get(slug)
    if (running) return running
    const p = this.run(ctx, now)
      .catch((e: unknown) => console.error(`[开关] 项目 ${slug} 收尾失败（稍后重试）：`, errMsg(e)))
      .finally(() => this.settling.delete(slug))
    this.settling.set(slug, p)
    return p
  }

  private async run(ctx: ProjectContext, now: number): Promise<void> {
    for (const key of ROLE_SWITCH_KEYS) {
      if (!switchOn(ctx.cfg, key)) continue
      // 依次停：前面的角色（triage）停下之前，仍可能把消息转给后面的（task-manager）
      for (const role of ROLE_SWITCHES[key].roles) if (!(await this.retire(ctx, key, role, now))) break
    }
  }

  /** 返回该角色是否已经停下。 */
  private async retire(ctx: ProjectContext, key: RoleSwitchKey, role: string, now: number): Promise<boolean> {
    const name = ctx.sessionNames[role]
    if (name === undefined) return true
    const id = `${ctx.cfg.slug}:${role}`
    const status = (): SessionStatus | undefined => ctx.sessions.list().find((r) => r.role === role)?.status
    const hooks = this.hooks[key]
    const before = status()
    if (this.done.has(id) && (before === undefined || !ALIVE.has(before))) return true
    const drained = await hooks.drained(ctx, role)
    const st = status()
    if (st === undefined || !ALIVE.has(st)) {
      ctx.manuallyStopped.add(name) // 巡检不当作意外离线，也不自动拉起
      await hooks.takeOver?.(ctx, role)
      this.forget(ctx, role)
      this.done.add(id)
      return true
    }
    if (!this.since.has(id)) this.since.set(id, now)
    if (st === 'idle') this.idleSince.set(id, this.idleSince.get(id) ?? now)
    else this.idleSince.delete(id)
    const idleFor = now - (this.idleSince.get(id) ?? now)
    const maxWait = hooks.maxWaitMs ?? RETIRE_MAX_WAIT_MS
    const overdue = now - (this.since.get(id) ?? now) >= maxWait
    // 空闲够久而输入仍没转发：它不会再处理了，停下后由 takeOver 接手
    const finished = st === 'idle' && idleFor >= (drained ? RETIRE_IDLE_MS : (hooks.stalledMs ?? 2 * RETIRE_IDLE_MS))
    if (!finished && !overdue) return false
    if (!switchOn(ctx.cfg, key)) return false // 等待期间又关掉了
    ctx.manuallyStopped.add(name)
    await ctx.sessions.stop(role, { persistStopped: true })
    await hooks.takeOver?.(ctx, role)
    this.forget(ctx, role)
    this.done.add(id)
    await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', ref: name, text: `${role} 已停止（「${ROLE_SWITCHES[key].label}」已打开${finished ? '' : `，等待收尾超过 ${maxWait / 60_000} 分钟`}）` })
    return true
  }
}

/** 「调研交给只读临时 agent」的专属步骤：不停用角色。 */
export function researchHooks(): RoleSwitchHooks {
  return {
    drained: async () => true,
    // 已在跑的跑完；等着随下一条消息送达的报告改为空闲时写出
    onDisabled: async (ctx) => {
      ctx.injectors.get(ctx.sessionNames['architect'])?.unpark()
    }
  }
}

/** 单个角色的 memory 超过这么长就只给文件路径，不整段贴进终端。 */
const INLINE_MEMORY_MAX = 4000

/** 打开「消息直达 Architect」时给 architect 的通知：新的分工 + 两个角色的 memory（由它挑选并入）。 */
export function directModeNotice(memories: ReadonlyArray<{ role: string; content: string; file: string }>): string {
  const kept = memories.filter((m) => m.content.trim() !== '')
  const lines = [
    '[flagship-event] 用户打开了「消息直达 Architect」：triage 与 task-manager 停用，用户消息由 app 直接送给你（首行 [input #n]，回应时传 inputSeq=n）。',
    '看板操作、重启会话、指令明确的小任务与计划任务、任务状态的查询改由你处理，做法见 guide(board)；疑似僵尸任务、会话可能卡住、依赖问题由 app 直接通知你。',
    '你的提示词会在空闲时自动重启后更新，在那之前以本条为准。'
  ]
  if (kept.length === 0) return `${lines.join('\n')}\n两个角色的 memory 都是空的，不需要并入。`
  lines.push('下面是它们的 memory。请挑出仍然有用的用户规则，用 memory_append 并入你自己的；只与分诊、走查有关的不用并入。原文件不会删。')
  for (const m of kept) lines.push(`\n===== ${m.role} 的 memory${m.content.length > INLINE_MEMORY_MAX ? `较长，请读取文件：${m.file}` : ` =====\n${m.content.trimEnd()}`}`)
  return lines.join('\n')
}

/** 「消息直达 Architect」的专属步骤（TK-555）。 */
export function directToArchitectHooks(h: () => RoleSwitchServiceHost): RoleSwitchHooks {
  return {
    check: (ctx) => {
      if (ctx.sessionNames['architect'] === undefined) throw new Error('项目里没有 architect 会话，不能打开「消息直达 Architect」')
    },
    onEnabled: async (ctx) => {
      const architect = ctx.sessionNames['architect']
      const memories = await Promise.all(ROLE_SWITCHES.directToArchitect.roles.map(async (role) => ({ role, content: (await ctx.memory.read(role)).content, file: ctx.memory.pathOf(role) })))
      h().wakeSession(ctx, architect)
      h().injectorFor(ctx, architect).enqueueOnce(`direct-on:${Date.now()}`, directModeNotice(memories), { durable: true })
    },
    drained: async (ctx, role) => {
      if (role === 'triage') return h().userInput.drainTriage(ctx)
      redirectQueue(h(), ctx, role)
      return true
    },
    takeOver: async (ctx, role) => {
      if (role === 'triage') await h().userInput.takeOverTriage(ctx)
      else redirectQueue(h(), ctx, role)
    }
  }
}

/** 把排给某个停用角色、还没写出的 app 事件改投 architect；例行走查作废。 */
function redirectQueue(h: RoleSwitchServiceHost, ctx: ProjectContext, role: string): void {
  const architect = activeSessionNames(ctx.cfg, ctx.sessionNames)['architect']
  const inj = ctx.injectors.get(ctx.sessionNames[role])
  if (!inj || architect === undefined) return
  for (const key of inj.keys()) {
    const q = inj.cancel(key)
    if (!q || key === 'task-review' || key === 'memory-updated') continue
    h.wakeSession(ctx, architect)
    h.injectorFor(ctx, architect).enqueueOnce(q.key, q.text, { durable: true })
  }
}

/** reviewer 会话的目录；没有 reviewer 会话的项目用同样的位置。app 自动合并时搬成合并目录（review/mergeDir.ts），搬不了就接着用它。 */
export function mergeSessionConfig(ctx: Pick<ProjectContext, 'cfg'>): Pick<SessionConfig, 'role' | 'cwd'> {
  const own = ctx.cfg.sessions.find((s) => s.role === 'reviewer')
  // reviewer 没有自己的 worktree 的旧项目，有子仓库时也由 app 合并：不能用它在的仓库目录
  return own === undefined || (own.cwd !== 'worktree' && switchOn(ctx.cfg, 'appMerge')) ? { role: 'reviewer', cwd: 'worktree' } : own
}

/** reviewer 会话还在运行：app 要等它停下才能用它的目录。 */
export const reviewerAlive = (ctx: Pick<ProjectContext, 'sessions'>): boolean => ctx.sessions.list().some((r) => r.role === 'reviewer' && ALIVE.has(r.status))

export const APP_MERGE_ON_NOTICE =
  '[flagship-event] 这个项目改为「app 自动合并」：以后由 app 自己合并，你将停用。手上正在做的这一个按原来的方式做完并记录结果，然后停下；其余待合并的任务不用处理，由 app 接手。'

/** 「app 自动合并」的专属步骤（TK-557）。 */
export function appMergeHooks(h: () => RoleSwitchServiceHost): RoleSwitchHooks {
  /** 还没开始的合并请求不再交给它，由 app 接手 */
  const cancelQueued = (ctx: ProjectContext): void => {
    const inj = ctx.injectors.get(ctx.sessionNames['reviewer'])
    for (const key of inj?.keys() ?? []) if (/^(merge-request|merge-resume|review-wake):/.test(key)) inj?.cancel(key)
  }
  return {
    // 一次合并含全部检查，可能要一两个小时；它等后台命令时也会显示空闲
    maxWaitMs: 2 * 60 * 60_000,
    stalledMs: 20 * 60_000,
    check: (ctx) => {
      if (mergeSessionConfig(ctx).cwd !== 'worktree') throw new Error('reviewer 没有使用独立的 worktree，不能打开「app 自动合并」')
    },
    checkOff: async (ctx) => {
      const open = (await ctx.board.listTasks()).filter((t) => t.main && !isTaskClosed(t))
      if (open.length > 0) throw new Error(`还有没做完的父任务 ${open.map((t) => t.id).join('、')}：子任务只能由 app 合并，做完或取消后才能关闭「app 自动合并」`)
    },
    onEnabled: async (ctx) => {
      cancelQueued(ctx)
      if (reviewerAlive(ctx)) h().injectorFor(ctx, ctx.sessionNames['reviewer']).enqueueOnce(`app-merge-on:${Date.now()}`, APP_MERGE_ON_NOTICE)
      ctx.appMerge.kick()
    },
    drained: async (ctx) => {
      cancelQueued(ctx)
      const branch = await ctx.mergeWorktreeBranch()
      const taskId = branch === undefined ? undefined : taskOfReviewBranch(branch)
      if (taskId === undefined || ctx.mergeDefer.landings.includes(taskId)) return true
      return (await ctx.board.getTask(taskId).catch(() => undefined))?.status !== 'review'
    },
    takeOver: async (ctx) => {
      ctx.appMerge.kick()
      // 停下之前子任务因为分支没法同步而派不出去：现在可以了，不等下一轮定时检查
      void h().checkDispatch()
    },
    beforeRestore: async (ctx) => {
      await ctx.appMerge.stopped()
      const reviewer = ctx.sessionNames['reviewer']
      if (reviewer === undefined || switchOn(ctx.cfg, 'appMerge')) return
      for (const t of await ctx.board.listTasks('review')) h().injectorFor(ctx, reviewer).enqueueOnce(`merge-request:${t.id}`, mergeRequestMessage(t, t.assignee ? labelOfSessionName(t.assignee, ctx.cfg.sessions, ctx.sessionNames) : '（无）'))
    }
  }
}
