import { findCrash, findRetire, type DaemonCrash, type DaemonRetire } from './daemonLog'
import type { EventAction, FailureKind } from '../../shared/eventAction'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolveSessionRuntime, type ModelDefaults, type ModelProfiles } from '../../shared/modelProfiles'
import { effectiveContextLimit, type EffectiveContextLimit } from '../../shared/contextLimit'
import { DEFAULT_CONTEXT_WINDOWS, resolveContextLimit, type ContextWindows } from './contextUsage'
import type { AgentListEntry, CwdKind, LongRunningCmd, MergingInfo, SessionActivity, ProjectConfig, SessionConfig, SessionRuntime, SessionStatus } from '../../shared/types'
import { ensureWorktree as realEnsureWorktree, resolveSessionCwd as realResolveSessionCwd } from '../git/gitService'
import { setupEventText, type SetupResult, type WorktreeSetupService } from '../git/worktreeSetup'
import type { AppPaths } from '../paths'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { EventLog } from '../store/eventLog'
import type { ClaudeCli } from './claudeCli'
import { profileSpec, resolveProfile, type StartSpec } from './modelProvider'
import { removeSettingsFile, sessionSettingsDir, sessionSettingsPath } from './settingsFile'
import { matchByName, toStrayInfo } from './strays'
import type { AgentsFeed, AgentsResult } from './agentsPoller'
import { applySessionPatch, type SessionPatch } from '../project/workers'
import { ensureTrusted as realEnsureTrusted } from './trust'
import type { StartupMarks } from '../startupLog'
import { isMonitor, isWorker } from '../../shared/roles'

export interface SessionRecord {
  sessionId?: string
  bgId?: string
  cwd: string
  token: string
  /** 该会话启动时所用提示词的版本（内容哈希）；没有记录说明它启动于版本检测出现之前 */
  promptVersion?: string
  /** 历次 sessionId 及其起止时间（TK-72 成本统计用：同一角色可能因重启 / 重建对应多个 transcript） */
  history?: SessionHistoryEntry[]
  /** 模型 / Model Provider 被修改后置位（TK-218）：下一次启动（任何方式）以新会话启动、丢弃旧上下文，成功启动后清除；名下有进行中任务时保持 --resume 并保留标记 */
  freshOnNextStart?: boolean
  /** 会话的“静止原因”（TK-227）：dormant = 空闲休眠 / 被守护进程回收；stopped = 用户手动停止 / 被禁用下线。app 重启对账时据此保持原状、不拉起；成功启动或关联存活会话后清除 */
  restState?: 'dormant' | 'stopped'
  /** 上次启动时做过自检的模型 / Model Provider（`<model>|<provider>`，D-82 q1）：Monitor 只在它变化后的第一次启动才要求自检 */
  selfCheckKey?: string
}

export interface SessionHistoryEntry {
  sessionId: string
  /** 开始记录的时间（ISO）；该 sessionId 在历史记录出现之前就存在时没有 */
  from?: string
  /** 被新的 sessionId 取代的时间（ISO）；当前使用中的没有 */
  to?: string
}

/** 在 sessionId 变化时维护历史：关闭旧条目（to），为新 sessionId 开一条（from）。 */
export function withSessionHistory(prev: SessionRecord | undefined, next: SessionRecord, now: string): SessionRecord {
  const history = [...(prev?.history ?? next.history ?? [])]
  if (prev?.sessionId && !history.some((h) => h.sessionId === prev.sessionId)) history.push({ sessionId: prev.sessionId })
  if (next.sessionId && next.sessionId !== prev?.sessionId) {
    for (const h of history) if (h.sessionId === prev?.sessionId && h.to === undefined) h.to = now
    if (!history.some((h) => h.sessionId === next.sessionId)) history.push({ sessionId: next.sessionId, from: now })
  }
  return history.length > 0 ? { ...next, history } : next
}

export interface SessionManagerDeps {
  /** 空闲多久后消失算被守护进程回收（默认 50 分钟；测试用） */
  dormantIdleMs?: number
  /** 读取守护进程日志（daemon.log）末尾，用于识别会话被守护进程回收（TK-165）；缺省不读（测试不碰真实日志），main 注入真实读取 */
  readDaemonLog?: () => Promise<string | undefined>
  cli: ClaudeCli
  events: EventLog
  paths: AppPaths
  project: ProjectConfig
  writeMcpConfig: (sessionName: string, token: string) => Promise<string>
  promptFileFor: (role: string) => string
  /** 当前提示词文件的版本（内容哈希）；缺省时不做提示词版本检测 */
  promptVersionFor?: (role: string) => Promise<string | undefined>
  /** resumed：带 --resume 启动时用恢复提示，不重发初始任务 */
  initialPromptFor: (role: string, opts: { resumed: boolean; selfCheck?: boolean; monitor?: boolean }) => string
  pollMs?: number
  /** 从 since（墙钟毫秒）到现在实际清醒的时长（扣掉系统休眠，TK-579）；缺省按墙钟 */
  awake?: (since: number) => number
  /** 等待用（验证启动结果）；缺省 setTimeout。测试可注入 */
  sleep?: (ms: number) => Promise<void>
  /** app 级共享的会话列表轮询（TK-81）；提供时不再自己定时执行 `claude agents --json`，改为订阅共享结果 */
  feed?: AgentsFeed
  git?: {
    resolveSessionCwd: typeof realResolveSessionCwd
    ensureWorktree: typeof realEnsureWorktree
  }
  ensureTrusted?: (dir: string) => Promise<void>
  /** worktree 创建后的钩子脚本；缺省时不执行 */
  setup?: WorktreeSetupService
  /** 启动会话时新建了 worktree（初始化脚本已结束） */
  onWorktreeCreated?: () => void
  /** 注入每个会话 `--settings` env 的固定条目（PATH/LANG/代理）；不参与 hello 自检。 */
  sessionEnv?: Record<string, string>
  /** 后台会话是否跟随用户配置的状态栏（settings.backgroundStatusLine，默认否；每次启动时读取）。 */
  followUserStatusLine?: () => boolean
  /** 启动耗时记录（TK-227）：对账后台拉起每个会话的耗时写入 startup 日志；缺省不记录 */
  startup?: StartupMarks
  /** worker 名下是否有占用中的任务（in_progress / rejected）；有则 freshOnNextStart 暂不消费，保留上下文（TK-218）。缺省视为没有 */
  hasActiveTasks?: (sessionName: string) => Promise<boolean>
  /** 会话中禁用的插件全名（settings.disabledSessionPlugins，每次启动时读取；TK-143） */
  disabledPlugins?: () => readonly string[]
  /** 全局模型 Profile（TK-278，settings.modelProfiles，每次启动时读取）；缺省不解析（按配置原样） */
  modelProfiles?: () => ModelProfiles | undefined
  /** 槽位引用的 modelProvider 是否存在（TK-278）；缺省视为存在 */
  modelProviderExists?: (name: string) => boolean
  /** 默认 Model Provider / 默认 Profile（TK-332，settings.defaultModelProvider / defaultModelProfile，每次读取）：解析 @default 用；缺省视为未设置 */
  modelDefaults?: () => ModelDefaults
  /** app 默认模型（settings.defaultModel，缺省 sonnet）：Profile 无法解析时绑定槽位的会话回退到它 + claude-official */
  defaultModel?: () => string
  /** context 窗口（settings.contextWindow，已与默认值合并，每次启动时读取）；缺省用默认值。槽位 context 上限与模型窗口取小用（TK-59） */
  contextWindow?: () => ContextWindows
}

export type EnvReport = { model: string; env: Record<string, 'set' | 'empty' | 'unset'> }
/** 自检结果：mismatches 值不对；missing 漏报；expected 应上报的完整变量名单（只有名字）。 */
export type HelloResult = { ok: boolean; mismatches: string[]; missing: string[]; expected: string[] }

const failed = (what: FailureKind): EventAction => ({ type: 'failure', what })
const ACTOR = 'flagship'
/** start() 之后会话出现在 listAlive 之前允许停留在 starting 的最长时间。 */
/** `claude stop` 找不到后台会话时的输出（会话本就不存在）。 */
const NO_SUCH_JOB = /No job matching/i
const START_GRACE_MS = 30_000
/** 刚停止的会话 id 记录的最长保留时间 */
const STOPPED_ID_TTL_MS = 2 * 60_000
/** 重启 / 拉起后核实会话起来的宽限期与轮询间隔 */
export const VERIFY_GRACE_MS = 30_000
const VERIFY_POLL_MS = 1000
/** 守护进程按空闲回收 bg 会话（约 60 分钟）：会话在空闲 ≥ 此时长后从列表里消失，判为休眠而非离线 */
const DORMANT_IDLE_MS = 50 * 60_000
/** 同一会话「自动唤醒」时间线事件的最短间隔（TK-516）：启动被挡时反复唤醒不刷屏 */
const WAKE_LOG_THROTTLE_MS = 60_000
const QUIET: ReadonlySet<SessionStatus> = new Set(['busy', 'idle'])
const ACTIVE: ReadonlySet<SessionStatus> = new Set(['busy', 'idle', 'waiting'])

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function realpathOr(p: string): Promise<string> {
  try {
    return await realpath(p)
  } catch {
    return p
  }
}

function mapStatus(raw: string | undefined): SessionStatus {
  if (raw === 'busy' || raw === 'idle' || raw === 'waiting') return raw
  return 'starting'
}

export class SessionManager extends EventEmitter {
  private deps: SessionManagerDeps
  private readonly sessions = new Map<string, SessionRuntime>() // key: role
  private records: Record<string, SessionRecord> = {}
  private recordsLoaded = false
  private readonly startedAt = new Map<string, number>()
  /** 会话进入 idle 的时刻（role → ms）；用于区分守护进程的空闲回收与崩溃 */
  private readonly idleSince = new Map<string, number>()
  /** 正在被主动休眠的会话（停止到标记 dormant 之间，轮询不得把它判为离线，TK-133） */
  private readonly hibernating = new Set<string>()
  /** 刚被我们停止的后台会话 id → 停止时间：守护进程的列表可能还短暂列着它，不能当作存活会话关联 / 采纳（TK-193） */
  private readonly stoppedIds = new Map<string, number>()
  /** 各角色最近一次 session_started 的时间（验证重启是否真的起来了） */
  private readonly lastStarted = new Map<string, number>()
  /** 用户选了「忽略」的游离会话 id（本次运行不再弹框） */
  private readonly strayIgnored = new Set<string>()
  /** 已写过事件的游离会话 id（每个只记一次） */
  private readonly strayLogged = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private unsubscribe: (() => void) | undefined
  private polling = false
  /** 正在进行的 pollOnce（whenIdle 等它结束） */
  private pollFlight: Promise<void> | undefined
  /** 已发出、尚未完成的事件写入（whenIdle 等它们） */
  private readonly inflightWrites = new Set<Promise<unknown>>()
  private readonly chains = new Map<string, Promise<void>>()
  private readonly startFlight = new Map<string, Promise<void>>()
  /** 已因“恢复的会话不存在”回退过新会话的 sessionId（每个只回退一次，避免循环） */
  private readonly staleResumeTried = new Set<string>()
  private readonly inStart = new Set<string>()
  private reconcileFlight: Promise<{ starting: Promise<void> }> | undefined
  private warnedSharedIntegration = false
  /** 工作目录被迁移过的角色（TK-514）：对账时工作目录不一致按「需重启」处理 */
  private readonly relocated = new Set<string>()
  private lastPollError: string | undefined
  private lastWriteError: string | undefined
  private readonly sessionsFile: string
  private readonly lockFile: string

  constructor(deps: SessionManagerDeps) {
    super()
    this.deps = deps
    const dir = deps.paths.projectDir(deps.project.slug)
    this.sessionsFile = join(dir, 'sessions.json')
    this.lockFile = join(dir, 'sessions.lock')
    for (const s of deps.project.sessions) {
      this.sessions.set(s.role, {
        name: this.nameOf(s.role),
        role: s.role,
        model: this.effectiveModel(s),
        cwd: '',
        status: 'offline'
      })
    }
  }

  private nameOf(role: string): string {
    return this.deps.paths.sessionName(this.deps.project.slug, role)
  }

  private resolveCwd(cfg: SessionConfig): ReturnType<typeof realResolveSessionCwd> {
    const git = this.deps.git ?? { resolveSessionCwd: realResolveSessionCwd, ensureWorktree: realEnsureWorktree }
    const { project, paths } = this.deps
    return git.resolveSessionCwd(project, cfg, { worktreeBranch: (role) => paths.worktreeBranch(project.slug, role) })
  }

  /**
   * git 不允许同一分支检出在两个 worktree：dev 版发现主工作分支已检出在别处（正式版或用户的目录）时只能沿用它，
   * 写一条警告事件（每个实例一次）。
   */
  private async warnSharedIntegration(name: string, dir: string): Promise<void> {
    const { paths, project } = this.deps
    if (!paths.isDev || this.warnedSharedIntegration) return
    if (resolve(dir) === resolve(project.worktreeRoot, 'integration')) return
    this.warnedSharedIntegration = true
    await this.logEvent(
      'session_status',
      name,
      `注意：主工作分支 ${project.mainBranch} 已检出在 ${dir}，dev 版与正式版共用主工作目录（git 不允许同一分支检出两次），合并操作会互相影响`
    ).catch(() => undefined)
  }

  private configOf(role: string): SessionConfig {
    const cfg = this.deps.project.sessions.find((s) => s.role === role)
    if (!cfg) throw new Error(`未知的会话角色：${role}`)
    return cfg
  }

  private runtimeOf(role: string): SessionRuntime {
    const rt = this.sessions.get(role)
    if (!rt) throw new Error(`未知的会话角色：${role}`)
    return rt
  }

  /** 当前项目配置（会话增删改后是新对象）。 */
  get project(): ProjectConfig {
    return this.deps.project
  }

  /** 项目的非会话设置（名称、目标、worktree 初始化命令）变化后同步到会话管理器。 */
  setProjectSettings(cfg: ProjectConfig): void {
    this.deps = { ...this.deps, project: { ...cfg, sessions: this.deps.project.sessions } }
  }

  /** 设置 / 清除 context 占用（左栏显示）；没有变化不触发 change。 */
  setContext(sessionName: string, info: { tokens: number; limit: number; limitSource?: SessionRuntime['contextLimitSource']; modelWindow?: number; limitSlot?: string; limitBeforeWindow?: number; at: string; model?: string } | undefined): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) return
    if (info === undefined) {
      if (rt.contextTokens === undefined) return
      delete rt.contextTokens
      delete rt.contextLimit
      delete rt.contextLimitSource
      delete rt.contextModelWindow
      delete rt.contextLimitSlot
      delete rt.contextLimitBeforeWindow
      delete rt.contextAt
      delete rt.actualModel
      delete rt.actualModelAt
    } else {
      if (rt.contextTokens === info.tokens && rt.contextLimit === info.limit && rt.contextLimitSource === info.limitSource && rt.contextModelWindow === info.modelWindow && rt.contextLimitSlot === info.limitSlot && rt.contextLimitBeforeWindow === info.limitBeforeWindow && rt.contextAt === info.at && rt.actualModel === info.model) return
      rt.contextTokens = info.tokens
      rt.contextLimit = info.limit
      if (info.limitSource) rt.contextLimitSource = info.limitSource
      if (info.modelWindow !== undefined) rt.contextModelWindow = info.modelWindow
      else delete rt.contextModelWindow
      if (info.limitSlot !== undefined) rt.contextLimitSlot = info.limitSlot
      else delete rt.contextLimitSlot
      if (info.limitBeforeWindow !== undefined) rt.contextLimitBeforeWindow = info.limitBeforeWindow
      else delete rt.contextLimitBeforeWindow
      rt.contextAt = info.at
      if (info.model) {
        rt.actualModel = info.model
        rt.actualModelAt = info.at
      }
    }
    this.emitChange()
  }

  /** 设置 / 清除会话所属账号的限额标记（TK-224）；有变化才触发 change。 */
  setQuota(sessionName: string, info: SessionRuntime['quota'] | undefined): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) return
    if (info === undefined) {
      if (rt.quota === undefined) return
      delete rt.quota
    } else {
      if (rt.quota && rt.quota.profile === info.profile && rt.quota.kind === info.kind && rt.quota.resetAt === info.resetAt && rt.quota.text === info.text) return
      rt.quota = info
    }
    this.emitChange()
  }

  /** 标记疑似卡住的会话（巡检判定）及其无输出分钟数；有变化才触发 change。 */
  setStuck(sessionName: string, minutes: number | undefined): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt || rt.stuckMinutes === minutes) return
    if (minutes === undefined) delete rt.stuckMinutes
    else rt.stuckMinutes = minutes
    this.emitChange()
  }

  /** 「正在做什么」（TK-540）；undefined 清除。有变化才触发 change。 */
  setActivity(sessionName: string, activity: SessionActivity | undefined): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) return
    if (rt.activity?.text === activity?.text && rt.activity?.at === activity?.at) return
    if (activity === undefined) delete rt.activity
    else rt.activity = activity
    this.emitChange()
  }

  /** 巡检结果：主工作目录合并进行中（中性信息）；有变化才触发 change。 */
  setMerging(sessionName: string, info: MergingInfo | undefined): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) return
    if (JSON.stringify(rt.merging) === JSON.stringify(info)) return
    if (info === undefined) delete rt.merging
    else rt.merging = info
    this.emitChange()
  }

  /** 巡检结果：会话下长时间运行的命令；有变化才触发 change。 */
  setLongRunning(sessionName: string, cmds: LongRunningCmd[] | undefined): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) return
    const next = cmds && cmds.length > 0 ? cmds : undefined
    if (JSON.stringify(rt.longRunning) === JSON.stringify(next)) return
    if (next === undefined) delete rt.longRunning
    else rt.longRunning = next
    this.emitChange()
  }

  /** 标记需要重新登录的会话（登录流程维护；传入的是当前全部需要登录的会话名）。有变化才触发 change。 */
  setAuthRequired(names: ReadonlySet<string>): void {
    let changed = false
    for (const rt of this.sessions.values()) {
      const need = names.has(rt.name)
      if (need === (rt.authRequired === true)) continue
      if (need) rt.authRequired = true
      else delete rt.authRequired
      changed = true
    }
    if (changed) this.emitChange()
  }

  /** 设置 / 清除巡检发现的异常原因（左栏显示）；kind=task 为任务一致性提示（TK-100，不算会话异常）。没有变化不触发 change。 */
  setAlert(sessionName: string, text: string | undefined, kind: 'session' | 'task' = 'session'): void {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    const field = kind === 'task' ? 'taskAlert' : 'alert'
    if (!rt || rt[field] === text) return
    if (text === undefined) delete rt[field]
    else rt[field] = text
    this.emitChange()
  }

  /** 新增会话配置（调用方已把配置写入磁盘）；会话初始为 offline，随后用 start 启动。 */
  addSession(cfg: SessionConfig): void {
    if (this.sessions.has(cfg.role)) throw new Error(`会话角色 ${cfg.role} 已存在`)
    this.deps = { ...this.deps, project: { ...this.deps.project, sessions: [...this.deps.project.sessions, cfg] } }
    this.sessions.set(cfg.role, { name: this.nameOf(cfg.role), role: cfg.role, model: this.effectiveModel(cfg), cwd: '', status: 'offline' })
    this.emitChange()
  }

  /**
   * 会话的工作目录被迁移（TK-514：reviewer 从主工作目录迁到自己的 worktree）：下次以新会话启动；
   * 已存活的会话对账时不报「工作目录不一致」，而是标记需重启（空闲 / 任务边界自动重启到新目录）。
   */
  async relocate(role: string, cwd: CwdKind): Promise<void> {
    const cur = this.configOf(role)
    if (cur.cwd !== cwd) {
      this.deps = { ...this.deps, project: { ...this.deps.project, sessions: this.deps.project.sessions.map((s) => (s.role === role ? { ...s, cwd } : s)) } }
    }
    this.relocated.add(role)
    await this.markFreshOnNextStart(role)
  }

  /** 修改会话的模型 / Model Provider 配置；运行中的会话保持原样，重启后生效。 */
  updateSessionConfig(role: string, patch: SessionPatch): void {
    const next = applySessionPatch(this.configOf(role), patch)
    this.deps = {
      ...this.deps,
      project: { ...this.deps.project, sessions: this.deps.project.sessions.map((s) => (s.role === role ? next : s)) }
    }
    this.runtimeOf(role).model = this.effectiveModel(next)
    this.emitChange()
  }

  /** 会话的有效模型（TK-278）：绑定槽位时按项目引用的 Profile 解析；未启用解析（缺 deps）时按配置原样。 */
  private effectiveModel(cfg: SessionConfig): string {
    if (!this.deps.modelProfiles) return cfg.model
    return this.resolveRuntime(cfg).model
  }

  /** 某角色的有效 modelProvider（TK-325）：绑定槽位的会话按 Profile 解析，其余用配置原值；角色不存在返回 undefined。 */
  effectiveProviderOf(role: string): string | undefined {
    const cfg = this.deps.project.sessions.find((s) => s.role === role)
    return cfg ? this.resolveRuntime(cfg).modelProvider : undefined
  }

  /** 按项目引用的 Profile 解析会话的有效模型 / modelProvider（TK-278 / TK-288）；智能 Profile 未确认时带 awaitingNetwork（TK-333）。 */
  private resolveRuntime(cfg: SessionConfig): { model: string; modelProvider: string; contextLimit?: number; fallback?: string; awaitingNetwork?: string } {
    if (!this.deps.modelProfiles) return { model: cfg.model, modelProvider: cfg.modelProvider }
    return resolveSessionRuntime(cfg, { profiles: this.deps.modelProfiles(), projectProfile: this.deps.project.modelProfile, modelProviderExists: this.deps.modelProviderExists ?? (() => true), defaultModel: this.deps.defaultModel?.() ?? 'sonnet', defaults: this.deps.modelDefaults?.() ?? {} })
  }

  /** 会话的 Model Provider 是否官方（没有指向第三方 base URL）；解析不了时按名字判断。 */
  private isOfficialProvider(provider: string): boolean {
    try {
      const p = resolveProfile(provider)
      if (p) return p.set['ANTHROPIC_BASE_URL'] === undefined
    } catch {
      // 缺少 secret 等：退回按名字判断
    }
    return provider === 'claude-official'
  }

  /**
   * 会话的有效 context 上限（TK-59 / D-9）：绑定槽位的会话，会话显式设置优先，否则用槽位的（缺省 400k，0 = 不限）；
   * 写死模型的会话没设 = 不限（同现状）。结果再与模型窗口取小（窗口按有效模型与 provider 推断）。
   * 未启用 Profile 解析（缺 deps）时槽位按不存在处理：只看会话自己的设置。
   */
  effectiveContextLimitOf(cfg: SessionConfig): EffectiveContextLimit {
    const eff = this.resolveRuntime(cfg)
    const windows = this.deps.contextWindow?.() ?? DEFAULT_CONTEXT_WINDOWS
    const window = resolveContextLimit({ configured: eff.model, officialProfile: this.isOfficialProvider(eff.modelProvider) }, windows).limit
    return effectiveContextLimit({
      slotBound: cfg.profileSlot !== undefined && eff.fallback === undefined,
      sessionLimit: cfg.contextLimit,
      ...(eff.contextLimit !== undefined ? { slotLimit: eff.contextLimit } : {}),
      modelWindow: window
    })
  }

  /** 某角色的有效 context 上限（TK-59，MCP 工具显示用）；角色不存在返回 undefined。 */
  effectiveContextLimitOfRole(role: string): EffectiveContextLimit | undefined {
    const cfg = this.deps.project.sessions.find((s) => s.role === role)
    return cfg ? this.effectiveContextLimitOf(cfg) : undefined
  }

  /** 模型 / Model Provider 改动后调用（TK-218）：置位 freshOnNextStart，并让运行中的会话显示"需重启"（走空闲 / 任务边界自动重启）。 */
  async markFreshOnNextStart(role: string): Promise<void> {
    const rt = this.runtimeOf(role)
    await this.loadRecords()
    await this.updateRecord(rt.name, (prev) => ({ ...(prev ?? { cwd: '', token: randomBytes(32).toString('hex') }), freshOnNextStart: true }))
    if (rt.status === 'busy' || rt.status === 'idle' || rt.status === 'waiting') rt.promptStale = true
    this.emitChange()
  }

  /** 停止并移除会话（含其 MCP 令牌记录）；停止失败则抛错且保持原样。 */
  async removeSession(role: string): Promise<void> {
    const rt = this.runtimeOf(role)
    const name = rt.name
    await this.stop(role)
    removeSettingsFile(sessionSettingsPath(sessionSettingsDir(this.deps.paths.dataDir), name))
    await this.loadRecords()
    await withLock(this.lockFile, async () => {
      const all = await this.readRecords()
      delete all[name]
      await writeFileAtomic(this.sessionsFile, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 })
      this.records = all
    })
    this.sessions.delete(role)
    this.startedAt.delete(role)
    this.deps = { ...this.deps, project: { ...this.deps.project, sessions: this.deps.project.sessions.filter((s) => s.role !== role) } }
    this.emitChange()
  }

  /** 记录 worktree 初始化结果：写事件（失败为 error，会通知），并在会话上标记 / 清除"初始化失败"。 */
  async reportSetup(role: string, r: SetupResult): Promise<void> {
    const rt = this.sessions.get(role)
    if (!rt) return
    rt.setupError = r.ok ? undefined : r.error
    this.emitChange()
    await this.logEvent(r.ok ? 'worktree_setup' : 'error', rt.name, setupEventText(role, r), undefined, r.ok ? undefined : failed('session_setup'))
  }

  /** 手动对已存在的 worktree 重新运行初始化（会话忙时也允许，由脚本保证幂等）；返回结果。 */
  async rerunSetup(role: string): Promise<SetupResult> {
    const cfg = this.configOf(role)
    if (cfg.cwd === 'repo') throw new Error(`${role} 直接使用仓库目录，没有 worktree 可初始化`)
    if (!this.deps.setup) throw new Error('worktree 初始化不可用')
    if (!this.deps.project.worktreeSetup) throw new Error('项目未配置 worktree 初始化命令')
    const resolved = await this.resolveCwd(cfg)
    const r = cfg.cwd === 'integration' ? await this.deps.setup.integration.run(this.deps.project, resolved.dir, role) : await this.deps.setup.run(this.deps.project, cfg, resolved.dir)
    if (!r) throw new Error('项目未配置 worktree 初始化命令')
    await this.reportSetup(role, r)
    return r
  }

  list(): SessionRuntime[] {
    return [...this.sessions.values()].map((s) => {
      // 绑定槽位但 Profile 无法解析（TK-288）：左栏显示 ⚠，说明回退结果
      const cfg = this.deps.project.sessions.find((c) => c.role === s.role)
      if (!cfg?.profileSlot) return { ...s }
      const eff = this.resolveRuntime(cfg)
      // 显示的模型跟随实时解析（TK-352）：app 重启时智能 Profile 的已确认网络还没就绪，构造时解析出的是占位的默认模型，
      // 接管仍在运行的会话时又不会重新赋值，不跟随的话会一直显示（并拿去做模型一致性检测）占位值。等待网络确认时保持原值。
      const model = eff.awaitingNetwork === undefined ? eff.model : s.model
      return eff.fallback ? { ...s, model, profileFallback: eff.fallback } : { ...s, model }
    })
  }

  /**
   * 某角色**配置期望**的模型，供“实际模型与配置是否一致”检测（TK-352）：按当前 Profile 实时解析；
   * 智能 Profile 还在等待网络确认时没有可比的期望值，返回 undefined（调用方跳过，不报警）。角色不存在也返回 undefined。
   */
  configuredModelOf(role: string): string | undefined {
    const cfg = this.deps.project.sessions.find((c) => c.role === role)
    if (!cfg) return undefined
    const eff = this.resolveRuntime(cfg)
    return eff.awaitingNetwork === undefined ? eff.model : undefined
  }

  tokenFor(name: string): string | undefined {
    return this.records[name]?.token
  }

  private emitChange(): void {
    // 离开忙碌状态就清掉「正在做什么」（TK-540）：不能等调度器下一次 tick，短暂空闲又变忙时旧总结会残留
    for (const s of this.sessions.values()) if (s.status !== 'busy') delete s.activity
    this.emit('change', this.list())
  }

  private logEvent(kind: 'session_started' | 'session_status' | 'session_env_mismatch' | 'worktree_setup' | 'error', name: string, text: string, routine?: boolean, action?: EventAction): Promise<unknown> {
    const p = this.deps.events.append({ actor: ACTOR, kind, ref: name, text, ...(routine === undefined ? {} : { routine }), ...(action ? { action } : {}) })
    this.inflightWrites.add(p)
    const done = (): void => void this.inflightWrites.delete(p)
    p.then(done, done)
    return p
  }

  /**
   * 等已发出的后台写入落盘：正在进行的轮询处理（读写 sessions.json）与未被 await 的事件写入（fire-and-forget）。
   * 只供测试 / 收尾使用（TK-205）：清理临时目录前先调用，避免与异步写竞争（ENOTEMPTY）。不改变对外行为。
   */
  async whenIdle(): Promise<void> {
    for (;;) {
      const pending = [...this.inflightWrites, ...(this.pollFlight ? [this.pollFlight] : [])]
      if (pending.length === 0) return
      await Promise.allSettled(pending)
    }
  }

  // ---- sessions.json ----

  private async readRecords(): Promise<Record<string, SessionRecord>> {
    let text: string
    try {
      text = await readFile(this.sessionsFile, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw e
    }
    try {
      return JSON.parse(text) as Record<string, SessionRecord>
    } catch (e) {
      throw new Error(`解析 ${this.sessionsFile} 失败（JSON 损坏）：${errMsg(e)}`, { cause: e })
    }
  }

  /** 某会话最近一次运行的 transcript 位置（cwd + sessionId）；从未启动过返回 undefined。 */
  async transcriptOf(name: string): Promise<{ cwd: string; sessionId: string } | undefined> {
    await this.loadRecords()
    const r = this.records[name]
    return r?.sessionId && r.cwd ? { cwd: r.cwd, sessionId: r.sessionId } : undefined
  }

  /** 各会话在 since 之后用过的会话记录（正在用的，以及之后才被取代的）。 */
  async transcriptsSince(since: string): Promise<Array<{ session: string; cwd: string; sessionId: string }>> {
    await this.loadRecords()
    return Object.entries(this.records).flatMap(([session, r]) => {
      const ids = new Set((r.history ?? []).filter((h) => h.to === undefined || h.to >= since).map((h) => h.sessionId))
      if (r.sessionId) ids.add(r.sessionId)
      return [...ids].map((sessionId) => ({ session, cwd: r.cwd, sessionId }))
    })
  }

  /** 首次调用时读入 sessions.json（之后沿用内存副本）；MCP 鉴权用它取得令牌，不要求已开始轮询。 */
  async loadRecords(): Promise<void> {
    if (this.recordsLoaded) return
    this.records = await this.readRecords()
    this.recordsLoaded = true
  }

  /** 在锁内读-改-写 sessions.json 的单条记录。 */
  private async updateRecord(name: string, fn: (prev: SessionRecord | undefined) => SessionRecord): Promise<SessionRecord> {
    return withLock(this.lockFile, async () => {
      const all = await this.readRecords()
      const prev = all[name]
      const next = withSessionHistory(prev, fn(prev), new Date().toISOString())
      all[name] = next
      // 含 MCP 令牌：仅本人可读写。
      await writeFileAtomic(this.sessionsFile, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 })
      this.records = all
      this.recordsLoaded = true
      return next
    })
  }

  // ---- lifecycle ----

  /** 按角色串行：同一角色的 start/stop/restart 依次执行，绝不并发。 */
  private serial<T>(role: string, fn: () => Promise<T>): Promise<T> {
    this.deps.feed?.poke() // 启停 / 重启：轮询临时加快（TK-81）
    const prev = this.chains.get(role) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.chains.set(role, tail)
    void tail.then(() => {
      if (this.chains.get(role) === tail) this.chains.delete(role)
    })
    return run
  }

  /** reconcile 单飞：并发调用共享同一次执行；返回时需要拉起的会话也已启动完。 */
  async reconcile(): Promise<void> {
    await (await this.reconcileStaged()).starting
  }

  /**
   * 分阶段对账（TK-227）：先确认在线会话（关联存活的、保持休眠 / 手动停止的原状），返回时就可以进入 ready；
   * 需要拉起的会话在 starting 里后台逐个启动（失败照常 failed → offlineRecover）。
   */
  reconcileStaged(): Promise<{ starting: Promise<void> }> {
    if (!this.reconcileFlight) {
      this.reconcileFlight = this.doReconcile().finally(() => {
        this.reconcileFlight = undefined
      })
    }
    return this.reconcileFlight
  }

  /** 对账后被保持“手动停止”的会话名（调用方据此恢复 manuallyStopped，巡检不当作意外离线）。 */
  keptStopped(): string[] {
    return [...this.keptStoppedNames]
  }

  private readonly keptStoppedNames = new Set<string>()

  private async doReconcile(): Promise<{ starting: Promise<void> }> {
    try {
      await this.loadRecords()
    } catch (e) {
      await this.logEvent('error', 'sessions', `读取 sessions.json 失败：${errMsg(e)}`, undefined, failed('sessions_file')).catch(() => undefined)
      throw e
    }
    try {
      await this.deps.cli.listAlive()
    } catch (e) {
      // 无法确认哪些会话存活时不能盲目启动（会产生重复会话），响亮失败。
      await this.logEvent('error', 'sessions', `对账失败，无法读取会话列表：${errMsg(e)}`, undefined, failed('reconcile')).catch(() => undefined)
      throw e
    }
    // listAlive 仅作为"能否确认存活状态"的闸门；每个角色在自己的串行链内由 doStart 重新核对并关联/启动，
    // 避免与并发的 stop/restart 互相覆盖。
    const alive = this.excludeStopped(await this.deps.cli.listAlive().catch(() => []))
    const toStart: string[] = []
    this.keptStoppedNames.clear()
    for (const cfg of this.deps.project.sessions) {
      const rt = this.runtimeOf(cfg.role)
      const rec = this.records[rt.name]
      const live = matchByName(alive, rt.name, [rt.bgId, rec?.bgId]).managed
      if (live) {
        await this.serial(cfg.role, () => this.doStart(cfg.role, false)) // 关联存活会话（很快）
      } else if (rec?.restState === 'stopped') {
        rt.status = 'offline' // 用户手动停止 / 被禁用下线：保持停止
        this.keptStoppedNames.add(rt.name)
      } else if ((rec?.restState === 'dormant' || isWorker(cfg)) && !(await this.deps.hasActiveTasks?.(rt.name).catch(() => false))) {
        // 休眠会话启动时不恢复；worker 一律按需拉起（D-40，TK-245）：没有进行中任务就置为 dormant，派单 / 留言时由唤醒机制 --resume 或新建。
        // 名下有进行中任务的照常拉起，继续手上的活。
        rt.status = 'dormant'
      } else {
        toStart.push(cfg.role)
      }
    }
    this.emitChange()
    const starting = (async () => {
      for (const role of toStart) {
        const t = Date.now()
        await this.serial(role, () => this.doStart(role, false))
        this.deps.startup?.span(`会话 ${this.runtimeOf(role).name} 后台启动（状态 ${this.runtimeOf(role).status}）`, Date.now() - t)
      }
    })()
    return { starting }
  }

  /** 关联已存活的会话（不启动）。checkCwd 时核对 cwd 是否与配置一致（R16）。 */
  private async adopt(cfg: SessionConfig, entry: AgentListEntry, checkCwd: boolean): Promise<void> {
    const rt = this.runtimeOf(cfg.role)
    const name = rt.name
    rt.bgId = entry.id
    rt.sessionId = entry.sessionId
    rt.cwd = entry.cwd
    rt.pid = entry.pid
    rt.status = mapStatus(entry.status)
    rt.error = undefined
    this.startedAt.delete(cfg.role)
    const problems: string[] = []
    let recordProblem: string | undefined
    if (checkCwd) {
      try {
        const expected = (await this.resolveCwd(cfg)).dir
        const [a, b] = await Promise.all([realpathOr(expected), realpathOr(entry.cwd)])
        if (a !== b && this.relocated.has(cfg.role)) {
          rt.promptStale = true
          await this.logEvent('session_status', name, `会话 ${name} 的工作目录已迁移到 ${expected}，仍在旧目录 ${entry.cwd} 运行：空闲时自动重启到新目录`).catch(() => undefined)
        } else if (a !== b) problems.push(`已存活会话 ${name} 的工作目录（${entry.cwd}）与配置目录（${expected}）不一致，已保留该会话未做处理，请手动检查或停止后重启`)
      } catch (e) {
        problems.push(`无法核对会话 ${name} 的工作目录：${errMsg(e)}`)
      }
    }
    const prev = this.records[name]
    if (!prev?.token) problems.push(`会话 ${name} 已在运行但缺少 MCP 令牌记录，请重启该会话`)
    if (prev && (prev.bgId !== entry.id || prev.sessionId !== entry.sessionId || prev.restState !== undefined)) {
      try {
        await this.updateRecord(name, (p) => {
          const next = { ...(p as SessionRecord), bgId: entry.id, sessionId: entry.sessionId }
          delete next.restState // 会话在线：不再是休眠 / 手动停止状态
          return next
        })
      } catch (e) {
        recordProblem = `写入 sessions.json 失败：${errMsg(e)}`
        problems.push(recordProblem)
      }
    }
    if (problems.length > 0) {
      rt.error = problems.join('；')
      for (const p of problems) await this.logEvent('error', name, p, undefined, p === recordProblem ? failed('sessions_file') : undefined).catch(() => undefined)
    }
    this.emitChange()
  }

  /** 滤掉刚被停止的会话 id；列表里已不见的 id 顺便从记录里清除（过期 2 分钟也清除）。 */
  private excludeStopped(alive: AgentListEntry[]): AgentListEntry[] {
    if (this.stoppedIds.size === 0) return alive
    const now = Date.now()
    const present = new Set(alive.map((e) => e.id))
    for (const [id, at] of this.stoppedIds) if (!present.has(id) || now - at > STOPPED_ID_TTL_MS) this.stoppedIds.delete(id)
    return alive.filter((e) => !this.stoppedIds.has(e.id))
  }

  /** 此刻是否有启停 / 休眠操作在途（自动拉起据此避开正在进行的操作）。 */
  hasPendingOp(role: string): boolean {
    return this.chains.has(role) || this.inStart.has(role) || this.hibernating.has(role)
  }

  /**
   * 重启 / 拉起之后核实会话真的起来了（TK-193）：since 之后必须出现过 session_started（没有说明只是采纳了旧会话或根本没启动），
   * 然后在 graceMs 内状态不得变成 failed / offline / dormant；进入 idle / busy / waiting 即确认；宽限期内一直 starting 视为通过（慢启动由启动宽限另行判定）。
   */
  async verifyStarted(role: string, since: number, graceMs = VERIFY_GRACE_MS): Promise<{ ok: true } | { ok: false; reason: string }> {
    const rt = this.runtimeOf(role)
    if ((this.lastStarted.get(role) ?? 0) < since) return { ok: false, reason: `没有出现 session_started（会话 ${rt.name} 没有被启动，当前状态 ${rt.status}${rt.error ? `：${rt.error}` : ''}）` }
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const deadline = Date.now() + graceMs
    for (;;) {
      const st = rt.status
      if (st === 'failed' || st === 'offline' || st === 'dormant') return { ok: false, reason: rt.error ?? `启动后会话进入 ${st} 状态` }
      if (ACTIVE.has(st)) return { ok: true }
      if (Date.now() >= deadline) return { ok: true }
      await sleep(VERIFY_POLL_MS)
    }
  }

  /** 自动拉起放弃：标记 failed 并记错误原因（左栏显示错误状态，不再自动重试）。 */
  async markUnrecoverable(role: string, reason: string): Promise<void> {
    const rt = this.runtimeOf(role)
    rt.status = 'failed'
    rt.error = reason
    // 不填 action：reason 里带的是最后一次失败的原始说明（claude / git 的报错等），只有它本身是启动或初始化失败时才归类、通知，
    // 而这类信息只在文字里（进程重启抛出的错误没有类型），所以交给 eventAction 的兜底识别
    await this.logEvent('error', rt.name, reason).catch(() => undefined)
    this.emitChange()
  }

  start(role: string): Promise<void> {
    this.runtimeOf(role)
    const pending = this.startFlight.get(role)
    if (pending) return pending
    const p = this.serial(role, () => this.doStart(role, false)).finally(() => {
      this.startFlight.delete(role)
    })
    this.startFlight.set(role, p)
    return p
  }

  /**
   * fresh=true：以新会话启动（不带 --resume，丢弃对话历史）。triage 无需保留历史（历史里的旧规则示范会让模型沿用旧习惯，TK-129），
   * 其任何启动（重启 / 唤醒 / 空闲重启）一律是新会话；其他角色只在显式要求时才 fresh，默认仍恢复。
   */
  private async doStart(role: string, force: boolean, fresh = false): Promise<void> {
    const cfg = this.configOf(role)
    // triage 与 Monitor 的任何启动都是新会话（D-82 q2：Monitor 每批开新会话，跨批状态只靠 memory）
    // triage 与 Monitor 的任何启动都是新会话（D-82 q2：Monitor 每批开新会话，跨批状态只靠 memory）；
    // reviewer 同样如此（TK-46，本机看板）：它不认领任务，工作靠看板（task_list(status="review")）就够，
    // 带着旧对话历史（尤其是迁移到独立 worktree、提示词升级后的旧流程记忆）只会照旧流程办事。worker / architect 仍按 freshOnNextStart 规则。
    let startFresh = fresh || cfg.role === 'triage' || cfg.role === 'reviewer' || isMonitor(cfg)
    const rt = this.runtimeOf(role)
    const name = rt.name
    if (!force && (rt.status === 'busy' || rt.status === 'idle' || rt.status === 'waiting' || rt.status === 'starting')) return
    this.inStart.add(role)
    this.startedAt.set(role, Date.now())
    try {
      await this.loadRecords()
      const existing = matchByName(this.excludeStopped(await this.deps.cli.listAlive()), name, [rt.bgId, this.records[name]?.bgId]).managed
      if (existing) {
        await this.adopt(cfg, existing, true)
        return
      }
      rt.status = 'starting'
      rt.error = undefined
      this.emitChange()
      await this.loadRecords()
      // 模型 / Model Provider 改过（TK-218）：本次启动改为新会话；名下有进行中任务时仍 --resume 保留上下文，标记留到任务结束后的那次启动
      const flagged = this.records[name]?.freshOnNextStart === true
      let freshForConfig = false
      if (flagged && !startFresh && !(await this.deps.hasActiveTasks?.(name).catch(() => false))) {
        startFresh = true
        freshForConfig = true
      }
      // 模型 Profile（TK-278）：绑定槽位的会话按项目引用的 Profile 解析出实际模型与 modelProvider；回退时写时间线说明
      const eff = this.resolveRuntime(cfg)
      // 智能 Profile 还没确认当前网络（TK-333）：不启动，保持 dormant 并标记等待；确认后由 releaseNetworkHold 拉起
      if (eff.awaitingNetwork !== undefined) {
        this.holdResume.add(role)
        const first = rt.networkHold === undefined
        rt.networkHold = eff.awaitingNetwork
        rt.status = 'dormant'
        this.startedAt.delete(role)
        if (first) await this.logEvent('session_status', name, `会话 ${name} 等待网络确认（智能 Profile ${eff.awaitingNetwork}），确认后再启动`).catch(() => undefined)
        this.emitChange()
        return
      }
      const profile = resolveProfile(eff.modelProvider)
      if (!profile) throw new Error(`未知的 Model Provider：${eff.modelProvider}（会话 ${name}）`)
      if (eff.fallback) await this.logEvent('session_status', name, `会话 ${name}：${eff.fallback}`).catch(() => undefined)
      rt.model = eff.model // 显示跟随有效模型（Profile 切换后不用等配置变更）

      const git = this.deps.git ?? { resolveSessionCwd: realResolveSessionCwd, ensureWorktree: realEnsureWorktree }
      const ensureTrusted = this.deps.ensureTrusted ?? ((d: string) => realEnsureTrusted(d))
      const resolved = await this.resolveCwd(cfg)
      if (cfg.cwd === 'integration') await this.warnSharedIntegration(name, resolved.dir)
      if (cfg.cwd === 'repo') {
        await ensureTrusted(this.deps.project.repoPath)
      } else {
        if (this.deps.setup) {
          // setup.ensure 内部按 cfg.cwd 放宽 requireBranch（agent worktree 可在任意分支）。
          const r = await this.deps.setup.ensure(git, this.deps.project, cfg, resolved)
          if (r.created) this.deps.onWorktreeCreated?.()
          if (r.setup) {
            await this.reportSetup(role, r.setup)
            // 初始化可能耗时很久：启动宽限从初始化结束后重新计时。
            this.startedAt.set(role, Date.now())
          }
        } else {
          await git.ensureWorktree(this.deps.project.repoPath, resolved.dir, {
            branch: resolved.branch ?? this.deps.project.mainBranch,
            createFrom: resolved.createFrom,
            // agent 自己的 worktree 可能已切到任务分支；主工作目录必须仍在主工作分支上。
            requireBranch: cfg.cwd !== 'worktree'
          })
        }
        await ensureTrusted(resolved.dir)
      }
      rt.cwd = resolved.dir

      const selfCheckKey = `${eff.model}|${eff.modelProvider}`
      const token = this.records[name]?.token ?? randomBytes(32).toString('hex')
      const rec = await this.updateRecord(name, (prev) => {
        const next = { ...prev, cwd: resolved.dir, token: prev?.token ?? token }
        if (startFresh) delete next.sessionId // 新会话：不沿用旧 sessionId（history 保留，成本统计仍能归集旧 transcript）
        return next
      })
      const mcpConfigPath = await this.deps.writeMcpConfig(name, rec.token)
      // 有效 context 上限（TK-59）：会话设置 > 槽位（缺省 400k）→ 与模型窗口取小；不限（undefined）时不注入，同现状
      const effLimit = this.effectiveContextLimitOf(cfg)
      const spec: StartSpec = {
        name,
        model: eff.model,
        cwd: resolved.dir,
        mcpConfigPath,
        promptFile: this.deps.promptFileFor(role),
        profile,
        initialPrompt: this.deps.initialPromptFor(role, { resumed: rec.sessionId !== undefined, selfCheck: rec.selfCheckKey !== selfCheckKey, monitor: isMonitor(cfg) }),
        ...(rec.sessionId !== undefined ? { resumeSessionId: rec.sessionId } : {}),
        sessionEnv: this.deps.sessionEnv,
        followUserStatusLine: this.deps.followUserStatusLine?.() === true,
        ...(this.deps.disabledPlugins ? { disabledPlugins: this.deps.disabledPlugins() } : {}),
        ...(effLimit.limit !== undefined ? { contextLimit: effLimit.limit } : {})
      }
      const promptVersion = await this.deps.promptVersionFor?.(role).catch(() => undefined)
      // 预防游离会话：旧的 bgId 还没确认停止（如上次启动超时判为失败但进程其实还在）时，先停掉它再启动新的，避免同名双开。
      if (rt.bgId) await this.stopQuietly(rt.bgId)
      const { bgId } = await this.deps.cli.start(spec)
      // 启动命令本身可能耗时很久（机器忙）：宽限只用于等守护进程登记 pid，从 cli.start 返回后重新计时。
      this.startedAt.set(role, Date.now())
      rt.bgId = bgId
      rt.promptStale = undefined
      await this.updateRecord(name, (prev) => {
        const next = { ...(prev as SessionRecord), bgId, selfCheckKey, ...(promptVersion ? { promptVersion } : {}) }
        if (startFresh) delete next.freshOnNextStart // 已以新会话启动：标记完成使命（TK-218）
        delete next.restState // 已启动：不再是休眠 / 手动停止状态（TK-227）
        return next
      })
      this.lastStarted.set(role, Date.now())
      const moved = startFresh && this.relocated.delete(role)
      await this.logEvent(
        'session_started',
        name,
        `会话 ${name} 已启动${rec.sessionId ? '（恢复）' : moved ? `（新会话：工作目录已迁移到 ${resolved.dir}，丢弃旧上下文）` : freshForConfig ? `（新会话：模型 / Model Provider 已改为 ${eff.model} / ${eff.modelProvider}，丢弃旧上下文）` : ''}`
      )
    } catch (e) {
      this.startedAt.delete(role)
      rt.status = 'failed'
      rt.error = errMsg(e)
      await this.logEvent('error', name, `会话 ${name} 启动失败：${errMsg(e)}`, undefined, failed('session_start')).catch(() => undefined)
    } finally {
      this.inStart.delete(role)
    }
    this.emitChange()
  }

  /** persistStopped：用户手动停止 / 被禁用下线时传入，记住“停止”状态，app 重启后不自动拉起（TK-227）；关闭项目 / 退出时的停止不记。 */
  stop(role: string, opts: { persistStopped?: boolean } = {}): Promise<void> {
    this.runtimeOf(role)
    return this.serial(role, async () => {
      await this.doStop(role)
      if (opts.persistStopped) await this.setRestState(role, 'stopped')
    })
  }

  /** 记录会话的静止原因（尽力而为：写失败只记日志，不影响停止 / 休眠本身）。 */
  private async setRestState(role: string, state: 'dormant' | 'stopped'): Promise<void> {
    const name = this.runtimeOf(role).name
    try {
      await this.loadRecords()
      if (this.records[name] === undefined) return // 从未启动过的会话没有记录，也就没有“拉起”的问题
      await this.updateRecord(name, (p) => ({ ...(p as SessionRecord), restState: state }))
    } catch (e) {
      await this.logEvent('error', name, `记录会话 ${name} 的${state === 'dormant' ? '休眠' : '停止'}状态失败：${errMsg(e)}`).catch(() => undefined)
    }
  }

  /** 会话未存活时为 no-op（使 restart 可用于 failed/offline 会话）。 */
  private async doStop(role: string): Promise<void> {
    const rt = this.runtimeOf(role)
    let alreadyGone = false
    try {
      const live = matchByName(await this.deps.cli.listAlive(), rt.name, [rt.bgId, this.records[rt.name]?.bgId]).managed
      if (live) {
        // 只按 id 停止：探针只验证了按 id 停止，按名称停止未验证。
        await this.deps.cli.stop(live.id)
        this.stoppedIds.set(live.id, Date.now())
      } else if (rt.status === 'starting' && rt.bgId) {
        // 刚启动、尚无 pid（listAlive 看不到）：按 bgId 停止，保证随后的重启不会重复启动同名会话。
        await this.deps.cli.stop(rt.bgId)
        this.stoppedIds.set(rt.bgId, Date.now())
      } else {
        return
      }
    } catch (e) {
      if (NO_SUCH_JOB.test(errMsg(e))) {
        // claude 说没有这个后台会话：它本来就不在了，目标状态（已停止）已经达成，不是错误。
        alreadyGone = true
      } else {
        rt.error = errMsg(e)
        await this.logEvent('error', rt.name, `停止会话 ${rt.name} 失败：${errMsg(e)}`, undefined, failed('session_stop')).catch(() => undefined)
        this.emitChange()
        throw e
      }
    }
    this.startedAt.delete(role)
    rt.status = 'offline'
    rt.bgId = undefined
    rt.error = undefined
    await this.logEvent('session_status', rt.name, alreadyGone ? `会话 ${rt.name} 已停止（后台会话已不存在，无需停止）` : `会话 ${rt.name} 已停止（offline）`)
    this.emitChange()
  }

  /**
   * 主动休眠（项目空闲，TK-133）：停止空闲会话并标记 dormant（不是异常），之后有活时由 wake 以 --resume 唤醒。
   * 只处理 idle 的会话（opts.force 时也处理 busy / waiting）；停止失败返回 false（会话保持原状态，错误记入事件）。
   */
  hibernate(role: string, reason: string, opts: { force?: boolean } = {}): Promise<boolean> {
    this.runtimeOf(role)
    return this.serial(role, async () => {
      const rt = this.runtimeOf(role)
      // force（token 限额，TK-224）：忙碌 / 等待中的会话也休眠——它们正在对着限额报错空转
      if (rt.status !== 'idle' && !(opts.force && (rt.status === 'busy' || rt.status === 'waiting'))) return false
      this.hibernating.add(role)
      try {
        const live = matchByName(await this.deps.cli.listAlive(), rt.name, [rt.bgId, this.records[rt.name]?.bgId]).managed
        if (live) {
          try {
            await this.deps.cli.stop(live.id)
            this.stoppedIds.set(live.id, Date.now())
          } catch (e) {
            if (!NO_SUCH_JOB.test(errMsg(e))) {
              await this.logEvent('error', rt.name, `休眠会话 ${rt.name} 失败（停止出错）：${errMsg(e)}`).catch(() => undefined)
              return false
            }
          }
        }
        this.idleSince.delete(role)
        this.startedAt.delete(role)
        rt.status = 'dormant'
        rt.bgId = undefined
        delete rt.pid
        delete rt.longRunning
        await this.setRestState(role, 'dormant')
        // 限额导致的强制休眠需要用户知道：不算例行事件，主时间线照常显示（TK-635）
        await this.logEvent('session_status', rt.name, `会话 ${rt.name} 休眠：${reason}`, opts.force !== true).catch(() => undefined)
        this.emitChange()
        return true
      } finally {
        this.hibernating.delete(role)
      }
    })
  }

  /** 因等待网络确认而被挡住 / 暂停、确认后需要拉起的会话（TK-333）：启动被挡下，或暂停时正在运行 */
  private readonly holdResume = new Set<string>()
  /** 各角色最近一次写入「自动唤醒」事件的时间（TK-516 节流） */
  private readonly wakeLoggedAt = new Map<string, number>()

  /**
   * 网络变化，暂停使用智能 Profile 的会话（TK-333）：停止方式同休眠（保留会话记录，之后 --resume 恢复），标记 networkHold。
   * 运行中的（含启动中）确认后自动拉起；本来就休眠 / 离线的只做标记，确认后保持原状。返回是否停止了一个运行中的会话。
   */
  holdForNetwork(role: string, smartProfile: string, reason: string): Promise<boolean> {
    this.runtimeOf(role)
    return this.serial(role, async () => {
      const rt = this.runtimeOf(role)
      rt.networkHold = smartProfile
      if (!ACTIVE.has(rt.status) && rt.status !== 'starting') {
        this.emitChange()
        return false
      }
      const live = matchByName(await this.deps.cli.listAlive(), rt.name, [rt.bgId, this.records[rt.name]?.bgId]).managed
      const id = live?.id ?? (rt.status === 'starting' ? rt.bgId : undefined)
      if (id) {
        try {
          await this.deps.cli.stop(id)
          this.stoppedIds.set(id, Date.now())
        } catch (e) {
          if (!NO_SUCH_JOB.test(errMsg(e))) await this.logEvent('error', rt.name, `暂停会话 ${rt.name} 失败（停止出错）：${errMsg(e)}`).catch(() => undefined)
        }
      }
      this.holdResume.add(role)
      this.idleSince.delete(role)
      this.startedAt.delete(role)
      rt.status = 'dormant'
      rt.bgId = undefined
      delete rt.pid
      delete rt.longRunning
      // 不记 restState=dormant：app 重启后它仍应在对账时尝试拉起，再被「等待网络确认」挡下，确认后恢复
      await this.logEvent('session_status', rt.name, `会话 ${rt.name} 已暂停：${reason}`).catch(() => undefined)
      this.emitChange()
      return true
    })
  }

  /** 网络已确认（TK-333）：解除等待；被挡下 / 被暂停的会话以 --resume 拉起（配置变了时按 freshOnNextStart 规则），其余保持原状。返回是否拉起。 */
  releaseNetworkHold(role: string): Promise<boolean> {
    this.runtimeOf(role)
    return this.serial(role, async () => {
      const rt = this.runtimeOf(role)
      if (rt.networkHold === undefined) return false
      delete rt.networkHold
      const resume = this.holdResume.delete(role)
      this.emitChange()
      if (!resume || rt.status !== 'dormant') return false
      await this.logEvent('session_status', rt.name, `会话 ${rt.name} 网络已确认，恢复运行`).catch(() => undefined)
      await this.doStart(role, false)
      return true
    })
  }

  /** 唤醒休眠会话（--resume 恢复上下文）；非休眠状态为 no-op。失败体现为 failed（由 watchdog 告警）。 */
  wake(role: string): Promise<void> {
    this.runtimeOf(role)
    return this.serial(role, async () => {
      const rt = this.runtimeOf(role)
      if (rt.status !== 'dormant') return
      // 等待网络确认（TK-516）：启动必然被挡，不写唤醒事件、不尝试启动；确认后 releaseNetworkHold 拉起，排队的消息随之送达
      if (rt.networkHold !== undefined) return
      // 同一会话的自动唤醒事件节流（TK-516）：启动仍被挡时，60 秒内不重复写
      const now = Date.now()
      const last = this.wakeLoggedAt.get(role)
      if (last === undefined || now - last >= WAKE_LOG_THROTTLE_MS) {
        this.wakeLoggedAt.set(role, now)
        await this.logEvent('session_status', rt.name, `会话 ${rt.name} 有工作要处理，自动唤醒（休眠 → 恢复）`, true).catch(() => undefined)
      }
      await this.doStart(role, false)
    })
  }

  /** 重启；fresh=true 以新会话重启（不恢复对话历史，TK-129）。triage 总是新会话。 */
  restart(role: string, opts: { fresh?: boolean } = {}): Promise<void> {
    this.runtimeOf(role)
    return this.serial(role, async () => {
      await this.doStop(role)
      await this.doStart(role, true, opts.fresh === true)
    })
  }

  // ---- polling ----

  /** 此刻是否处于过渡态（有会话在启动 / 有启停操作在途）：共享轮询据此临时加快。 */
  isTransient(): boolean {
    if (this.inStart.size > 0 || this.chains.size > 0) return true
    for (const rt of this.sessions.values()) if (rt.status === 'starting') return true
    return false
  }

  startPolling(): void {
    if (this.timer || this.unsubscribe) return
    if (this.deps.feed) {
      this.unsubscribe = this.deps.feed.subscribe((r) => this.pollOnce(r))
      return
    }
    const ms = this.deps.pollMs ?? 2000
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, ms)
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  /** 处理一次会话列表：result 来自共享轮询；缺省时自己执行一次 listAlive。 */
  private pollOnce(result?: AgentsResult): Promise<void> {
    if (this.polling) return Promise.resolve()
    this.polling = true
    const p = this.pollBody(result)
    this.pollFlight = p
    const clear = (): void => {
      if (this.pollFlight === p) this.pollFlight = undefined
    }
    p.then(clear, clear)
    return p
  }

  private async pollBody(result?: AgentsResult): Promise<void> {
    try {
      await this.loadRecords()
      let alive: AgentListEntry[]
      try {
        if (result) {
          if (!result.ok) throw new Error(result.error)
          alive = result.entries
        } else {
          alive = await this.deps.cli.listAlive()
        }
        alive = this.excludeStopped(alive)
      } catch (e) {
        await this.logPollError(`轮询会话状态失败：${errMsg(e)}`, errMsg(e))
        return
      }
      this.lastPollError = undefined
      let changed = false
      for (const [role, rt] of this.sessions) {
        if (this.inStart.has(role) || this.hibernating.has(role)) continue // start / 休眠进行中，状态由它们负责
        const { managed: entry, strays } = matchByName(alive, rt.name, [rt.bgId, this.records[rt.name]?.bgId])
        if (await this.syncStrays(rt, strays)) changed = true
        const before = rt.status
        let next: SessionStatus
        if (entry) {
          next = mapStatus(entry.status)
          if (rt.bgId !== entry.id || rt.sessionId !== entry.sessionId) {
            try {
              // 无记录（缺令牌）时不凭空创建残缺记录，仅更新内存。
              if (this.records[rt.name]) {
                await this.updateRecord(rt.name, (p) => ({ ...(p as SessionRecord), bgId: entry.id, sessionId: entry.sessionId }))
              }
              rt.bgId = entry.id
              rt.sessionId = entry.sessionId
              this.lastWriteError = undefined
              changed = true
            } catch (e) {
              // 写失败：不更新内存 id，下个 tick 重试；不影响其余角色。
              if (errMsg(e) !== this.lastWriteError) {
                this.lastWriteError = errMsg(e)
                await this.logEvent('error', 'sessions', `刷新 sessions.json 失败：${errMsg(e)}`, undefined, failed('sessions_file')).catch(() => undefined)
              }
            }
          }
          if (rt.cwd === '') rt.cwd = entry.cwd
          if (rt.pid !== entry.pid) {
            rt.pid = entry.pid
            changed = true
          }
          if (next !== 'starting') this.startedAt.delete(role)
        } else if (before === 'failed' || before === 'dormant') {
          continue
        } else if (before === 'starting') {
          const since = this.startedAt.get(role) ?? 0
          if ((this.deps.awake?.(since) ?? Date.now() - since) < START_GRACE_MS) continue
          this.startedAt.delete(role)
          const crash = await this.crashedByDaemon(rt)
          rt.status = 'failed'
          rt.error = `会话 ${rt.name} 启动后 ${START_GRACE_MS / 1000} 秒仍未出现（无 pid），判定启动失败${crash ? `：守护进程报告 ${crash.reason}` : ''}`
          changed = true
          await this.logEvent('error', rt.name, rt.error, undefined, failed('session_start'))
          if (crash?.staleResume) this.fallbackToFreshStart(role, rt)
          continue
        } else {
          // 守护进程回收（含内存不足时提前回收，TK-165）：日志里有该会话的 retire 行 → dormant；
          // 否则回退到空闲时长判断（空闲很久后消失 = 回收；用户手动停止走 doStop，崩溃通常发生在忙碌时）。
          const retire = !this.chains.has(role) && ACTIVE.has(before) ? await this.retiredByDaemon(rt) : undefined
          if (retire) {
            next = 'dormant'
            if (retire.lowMemory) await this.logEvent('session_status', rt.name, `会话 ${rt.name} 因内存不足被守护进程回收（${retire.reason}），有活时自动唤醒`, true)
          } else if (before === 'idle' && !this.chains.has(role) && Date.now() - (this.idleSince.get(role) ?? Date.now()) >= (this.deps.dormantIdleMs ?? DORMANT_IDLE_MS)) {
            next = 'dormant'
          } else {
            next = 'offline'
          }
        }
        if (next === 'idle') {
          if (before !== 'idle' || !this.idleSince.has(role)) this.idleSince.set(role, Date.now())
        } else this.idleSince.delete(role)
        if (next !== before) {
          rt.status = next
          if (next === 'offline' || next === 'dormant') {
            rt.bgId = undefined
            delete rt.pid
            delete rt.longRunning
          }
          if (next === 'dormant') await this.setRestState(role, 'dormant') // 守护进程回收 / 空闲消失：重启 app 后保持休眠（TK-227）
          changed = true
          if (!(QUIET.has(before) && QUIET.has(next))) {
            await this.logEvent('session_status', rt.name, `会话 ${rt.name} 状态：${before} → ${next}`, next !== 'offline' && next !== 'failed' && next !== 'waiting', { type: 'session_state', to: next })
          }
        }
      }
      if (await this.refreshPromptStale()) changed = true
      if (changed) this.emitChange()
    } catch (e) {
      await this.logPollError(`轮询处理失败：${errMsg(e)}`, errMsg(e)).catch(() => undefined)
    } finally {
      this.polling = false
      this.emit('polled')
    }
  }

  /** 启动失败时查守护进程日志：它为什么没能把会话拉起来（读取失败 / 没有匹配行返回 undefined）。 */
  private async crashedByDaemon(rt: SessionRuntime): Promise<DaemonCrash | undefined> {
    if (!this.deps.readDaemonLog) return undefined
    try {
      const log = await this.deps.readDaemonLog()
      return log === undefined ? undefined : findCrash(log, [rt.bgId ?? '', this.records[rt.name]?.bgId ?? ''], Date.now())
    } catch {
      return undefined
    }
  }

  /**
   * 恢复启动失败的回退：--resume 的 claude 会话已不存在（如上次启动不到半分钟就被停掉，没来得及写出对话），
   * 再 --resume 只会反复失败。清掉记录里的 sessionId（history 保留，成本统计不受影响），以新会话重启。
   * 每个 sessionId 只回退一次，新会话再失败不会循环。
   */
  private fallbackToFreshStart(role: string, rt: SessionRuntime): void {
    const staleId = rt.sessionId ?? this.records[rt.name]?.sessionId
    if (staleId === undefined || this.staleResumeTried.has(staleId)) return
    this.staleResumeTried.add(staleId)
    void (async () => {
      try {
        await this.logEvent('session_status', rt.name, `会话 ${rt.name} 要恢复的 claude 会话 ${staleId.slice(0, 8)} 已不存在，改为新会话重启（丢弃旧上下文）`)
        rt.sessionId = undefined
        await this.restart(role, { fresh: true })
      } catch (e) {
        await this.logEvent('error', rt.name, `会话 ${rt.name} 回退为新会话失败：${errMsg(e)}`).catch(() => undefined)
      }
    })()
  }

  /** 会话消失时查守护进程日志：它是否被守护进程回收（读取失败 / 没有匹配行返回 undefined）。 */
  private async retiredByDaemon(rt: SessionRuntime): Promise<DaemonRetire | undefined> {
    if (!this.deps.readDaemonLog) return undefined
    try {
      const log = await this.deps.readDaemonLog()
      return log === undefined ? undefined : findRetire(log, [rt.sessionId ?? '', rt.bgId ?? ''], Date.now())
    } catch {
      return undefined
    }
  }

  /**
   * 游离会话（TK-70）：同名但不受管的后台会话。更新 rt.strays（保留「忽略」标记），每个新发现的写一条事件；
   * 返回显示是否有变化。
   */
  private async syncStrays(rt: SessionRuntime, strays: AgentListEntry[]): Promise<boolean> {
    const next = strays.map((s) => ({ ...toStrayInfo(s), ...(this.strayIgnored.has(s.id) ? { ignored: true } : {}) }))
    for (const s of next) {
      if (this.strayLogged.has(s.id)) continue
      this.strayLogged.add(s.id)
      await this.logEvent('error', rt.name, `发现同名游离会话 ${s.id}（${rt.name}，工作目录 ${s.cwd}）：它不受 app 管理，与受管会话共用 worktree，消息投递不确定，请在左栏处理`).catch(() => undefined)
    }
    const same = JSON.stringify(rt.strays ?? []) === JSON.stringify(next)
    if (same) return false
    if (next.length === 0) delete rt.strays
    else rt.strays = next
    return true
  }

  /** 按 id 停止；claude 说没有这个后台会话（本来就不在了）视为已停止，其他错误只记事件、不阻断。 */
  private async stopQuietly(id: string): Promise<void> {
    try {
      await this.deps.cli.stop(id)
    } catch (e) {
      if (!NO_SUCH_JOB.test(errMsg(e))) await this.logEvent('error', 'sessions', `停止旧会话 ${id} 失败：${errMsg(e)}`).catch(() => undefined)
    }
  }

  /**
   * 处理游离会话：stop = 停掉全部游离会话；adopt = 改由 app 管理第一个游离会话并停止当前受管会话（其余游离会话一并停止）；
   * ignore = 本次运行不再弹框。结果写事件；停止失败的会抛出。
   */
  async handleStray(role: string, action: 'stop' | 'adopt' | 'ignore'): Promise<void> {
    this.runtimeOf(role)
    return this.serial(role, () => this.doHandleStray(role, action))
  }

  private async doHandleStray(role: string, action: 'stop' | 'adopt' | 'ignore'): Promise<void> {
    const rt = this.runtimeOf(role)
    const strays = rt.strays ?? []
    if (strays.length === 0) return
    if (action === 'ignore') {
      for (const s of strays) this.strayIgnored.add(s.id)
      rt.strays = strays.map((s) => ({ ...s, ignored: true }))
      await this.logEvent('session_status', rt.name, `已忽略 ${rt.name} 的同名游离会话：${strays.map((s) => s.id).join('、')}（本次运行不再提示）`).catch(() => undefined)
      this.emitChange()
      return
    }
    const failures: string[] = []
    const stopOne = async (id: string): Promise<void> => {
      try {
        await this.deps.cli.stop(id)
      } catch (e) {
        if (!NO_SUCH_JOB.test(errMsg(e))) failures.push(`${id}：${errMsg(e)}`)
      }
    }
    if (action === 'adopt') {
      const [chosen, ...rest] = strays
      const old = rt.bgId
      if (old) await stopOne(old)
      for (const s of rest) await stopOne(s.id)
      if (failures.length === 0) {
        rt.bgId = chosen.id
        try {
          await this.updateRecord(rt.name, (p) => ({ ...(p as SessionRecord), bgId: chosen.id }))
        } catch (e) {
          failures.push(`写入 sessions.json 失败：${errMsg(e)}`)
        }
      }
      await this.logEvent('session_status', rt.name, failures.length === 0 ? `已改为由 app 管理游离会话 ${chosen.id}，并停止原受管会话 ${old ?? '（无）'}` : `改由 app 管理游离会话失败：${failures.join('；')}`).catch(() => undefined)
    } else {
      for (const s of strays) await stopOne(s.id)
      await this.logEvent('session_status', rt.name, failures.length === 0 ? `已停止 ${rt.name} 的同名游离会话：${strays.map((s) => s.id).join('、')}` : `停止游离会话失败：${failures.join('；')}`).catch(() => undefined)
    }
    if (failures.length === 0) {
      for (const s of strays) this.strayLogged.delete(s.id)
      delete rt.strays
    }
    this.emitChange()
    if (failures.length > 0) throw new Error(`处理游离会话失败：${failures.join('；')}`)
  }

  /**
   * 存活会话运行的提示词版本落后于当前提示词文件时标记 promptStale（左栏提示"需重启"）。
   * 没有记录版本的会话（启动于版本检测出现之前）视为落后；启动中的会话跳过。返回是否有标记变化。
   */
  private async refreshPromptStale(): Promise<boolean> {
    if (!this.deps.promptVersionFor) return false
    let changed = false
    for (const rt of this.sessions.values()) {
      const alive = rt.status === 'busy' || rt.status === 'idle' || rt.status === 'waiting'
      const stale = alive && !this.inStart.has(rt.role) && (await this.isPromptStale(rt.role, rt.name))
      if (stale === (rt.promptStale === true)) continue
      if (stale) rt.promptStale = true
      else delete rt.promptStale
      changed = true
    }
    return changed
  }

  private async isPromptStale(role: string, name: string): Promise<boolean> {
    try {
      const current = await this.deps.promptVersionFor?.(role)
      if (this.records[name]?.freshOnNextStart === true) return true // 模型 / env 已改，等重启（TK-218）
      return current !== undefined && this.records[name]?.promptVersion !== current
    } catch {
      return false
    }
  }

  /** 同一错误只写一次事件，直到错误键变化或一次成功的 listAlive 重置。 */
  private async logPollError(text: string, key: string): Promise<void> {
    if (key === this.lastPollError) return
    this.lastPollError = key
    await this.logEvent('error', 'sessions', text, undefined, failed('poll'))
  }

  // ---- env self-check ----

  /**
   * 环境自检。区分两类问题：
   * - mismatches：上报了但值不对（清除名单里的键是 set，或 setKeys 里的键不是 set）→ 记事件、标 envOk=false；
   * - missing：根本没上报（恢复的会话沿用旧检查命令，名单后来变长了）→ 不记事件、不改 envOk，
   *   由调用方（session_hello）把缺的键名与完整名单返回给 agent 补报。
   * 只含键名，不含任何值。
   */
  recordHello(sessionName: string, report: EnvReport): HelloResult {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) throw new Error(`未知的会话：${sessionName}`)
    const cfg = this.configOf(rt.role)
    // 绑定了 Profile 槽位的会话以解析后的有效 Model Provider 为准（TK-325）：原始字段可能是建会话时留下的旧值
    const provider = this.resolveRuntime(cfg).modelProvider
    const spec = profileSpec(provider)
    if (!spec) throw new Error(`未知的 Model Provider：${provider}（会话 ${sessionName}）`)
    const mismatches: string[] = []
    const missing: string[] = []
    for (const k of spec.clear) {
      const v = report.env[k]
      if (v === undefined) missing.push(k)
      else if (v !== 'empty' && v !== 'unset') mismatches.push(k)
    }
    for (const k of spec.setKeys) {
      const v = report.env[k]
      if (v === undefined) missing.push(k)
      else if (v !== 'set') mismatches.push(k)
    }
    const ok = mismatches.length === 0 && missing.length === 0
    rt.reportedModel = report.model
    if (mismatches.length > 0) {
      rt.envOk = false
      // 只列键名，不含任何值。
      void this.logEvent('session_env_mismatch', sessionName, `会话 ${sessionName} 环境自检不一致：${mismatches.join(', ')}`).catch(
        (e: unknown) => console.error('[SessionManager] 写入 session_env_mismatch 事件失败：', errMsg(e))
      )
    } else if (missing.length === 0) {
      rt.envOk = true
    }
    this.emitChange()
    return { ok, mismatches, missing, expected: [...spec.clear, ...spec.setKeys] }
  }
}
