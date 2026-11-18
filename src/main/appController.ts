import type { ProjectIcon } from '../shared/projectIcon'
import { request as httpRequest } from 'node:http'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { cpus, homedir, loadavg } from 'node:os'
import { stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { ALLOWED_IMAGE_MIME, extOfMime, MAX_ATTACHMENTS_PER_MESSAGE, mimeOfPath, validateAttachment } from '../shared/attachments'
import {
  IDLE_UPDATE,
  IPC_PUSH,
  type CreateProjectOptions,
  type CreateProjectResult,
  type InstallOutcome,
  type ClaudeMemoryView,
  type MemoryView,
  type ReleaseLevel,
  type ReleaseOutcome,
  type ReleaseState,
  type SaveMemoryResult,
  type SessionAction,
  type SettingsView,
  type TaskTimingPatch,
  type UpdateState
} from '../shared/ipc'
import { BUILD_COMMIT } from '../shared/version'
import {
  GitSetupError,
  ensureWorktree as realEnsureWorktree,
  resolveSessionCwd as realResolveSessionCwd
} from './git/gitService'
import type {
  AppLocationInfo,
  SleepGuardInfo,
  Attachment,
  Discussion,
  DiscussionStatus,
  EventKind,
  ExtraPrompts,
  FlagshipEvent,
  ReplyTo,
  ProjectConfig,
  SessionConfig,
  SessionRuntime,
  ExecStatsView,
  SystemLoadInfo,
  SettingsPatch,
  Task,
  Scheduler,
  WorktreeSetup
} from '../shared/types'
import { tokenMatches, writeMcpConfig, type ToolContext } from './mcp/mcpServer'
import type { AppPaths } from './paths'
import { parseMentionTargets, type MentionTargets } from '../shared/mentions'
import { isReplyable, mergeReplyMentions, replyRecipient, replyToOf, withReplyPrefix } from '../shared/reply'
import { PENDING_MAX_AGE_MS, PendingInjectionStore } from './project/pendingInjections'
import { normalizeKeywords, termsOfProject, type ProjectTerms } from '../shared/crossProject'
import { createProject, sessionNamesOf } from './project/createProject'
import { initialPromptFor, promptFilePath, promptVarsFor, readPromptVersion, renderPrompt, writePromptFiles, type PromptVars } from './project/prompts'
import { applySessionPatch, nextWorkerRole, unfinishedTasksOf, type SessionPatch } from './project/workers'
import { isWorker, roleGroup, validateWorkerName } from '../shared/roles'
import { TriageBridge } from './project/triageBridge'
import type { QuestionVersion } from '../shared/discussionLog'
import { createClaudeCli, resolveClaudeBinary, type ClaudeCli } from './session/claudeCli'
import { normalizeExtraPrompts } from '../shared/extraPrompts'
import { disabledSessionPlugins } from '../shared/sessionPlugins'
import { hibernateEnabled, hibernateIdleMin, isProjectHibernated, type AutoHibernate } from '../shared/hibernate'
import { hibernateBlockers } from './project/hibernate'
import { setupEnv, WorktreeSetupService } from './git/worktreeSetup'
import { cleanEnv, configureProfiles, customProfiles, isKnownProfile, parseEnvLocal, profileNames, resolveProfile, BUILTIN_PROFILES } from './session/envProfile'
import { ensureTrusted as realEnsureTrusted } from './session/trust'
import { buildSessionEnv } from './session/loginEnv'
import { PtyHub, type PtyProcess } from './session/ptyHub'
import { AttachPolicy, DEFAULT_ATTACH_POLICY, type PolicySession } from './session/attachPolicy'
import { SessionManager, type SessionManagerDeps } from './session/sessionManager'
import { classifyEvent, needsUserCandidate, Notifier } from './notifier'
import { canMoveInput, inputMovedNotice, movedInputs } from '../shared/moveInput'
import { buildRouting, findUndelivered, UNDELIVERED_MS } from '../shared/routing'
import { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, DEFAULT_TERMINAL, loadSettings, saveSettings, SETTING_EFFECTS, TERMINAL_LIMITS, type AppSettings } from './settings'
import { ContextMonitor, createContextReader, DEFAULT_CONTEXT_WINDOWS, resolveContextLimit, type TranscriptUsage } from './session/contextUsage'
import { contextLimitProblem } from '../shared/contextLimit'
import { DEFAULT_WATCHDOG, Watchdog, WATCHDOG_PREFIX } from './watchdog'
import { execSnapshot, formatExecStats, recordExec, resetExecStats, takeLogWindow } from './execStats'
import { currentToolsVersion } from './mcp/toolsVersion'
import { AgentsPoller, DEFAULT_AGENTS_POLL, type AgentsFeed } from './session/agentsPoller'

// 设置读写集中在 settings.ts；这里转出供 index.ts / 测试沿用旧的导入路径。
export { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, loadSettings, type AppSettings }
import { MemoryConflictError, MemoryStore } from './store/memoryStore'
import {
  countTaskChanges,
  countUnfinished,
  DEFAULT_TASK_REVIEW_INTERVAL_MIN,
  reviewMessage,
  SessionInjector,
  shouldReview
} from './project/taskReview'
import { formatWindow, inWindow } from '../shared/schedule'
import { dispatchMessage, scheduleEndMessage, dispatchSignature, OCCUPYING, idleWorkers, pendingTasks, shouldDispatch } from './project/dispatch'
import { connectedCount, type LoadingState } from '../shared/loading'
import { checkReleases, commitOf } from './project/releaseTracking'
import { effectiveReleaseBranch } from '../shared/release'
import { isFileIcon, normalizeIcon } from '../shared/projectIcon'
import { IconFileCache, listIconCandidates, relativeInRepo } from './project/iconFile'
import type { IconDataResult } from '../shared/projectIcon'
import { InterventionTracker } from './session/intervention'
import { DELIVERY_PENDING, deliveredTo, userCommentMessage } from '../shared/comments'
import { claudeMemoryDir, readClaudeMemoryDir, repoRootFromCommonDir } from './project/claudeMemory'
import { compareBranches, fetchRemote, listBranches, realRun, snapshotProject, type GitDeps } from './git/gitStatus'
import type { BranchCompare, GitSnapshot } from '../shared/git'
import path from 'node:path'
import { Releaser } from './update/release'
import { describeLocation, type AppLocation } from './update/appLocation'
import { defaultGit, SelfUpdater, type GitRunner, type SpawnFn, type SpawnWatchdog } from './update/selfUpdate'
import { whenLocksIdle, writeFileAtomic } from './store/atomicFile'
import { loadAppState, serializeAppState, type AppState, type WindowRecord } from './store/appState'
import { STOP_TIMEOUT_MS, type CloseInfo } from './closeFlow'
import { describeReport, planRestart, type RestartProgress, type RestartReport, type RestartScope } from '../shared/restartPlan'
import { RestartGate, type RestartGateDeps } from './restartGate'
import { DEFAULT_LONGRUN_EXCLUDE, killPlan, scanProcesses, type ProcInfo } from './procScan'
import { LoginFlow } from './loginFlow'
import { StaleRestarter } from './staleRestart'
import type { LoginAction, LoginView } from '../shared/login'
import type { GateView } from '../shared/restartGate'
import { BoardStore } from './store/boardStore'
import { SchedulerService } from './scheduler/schedulerService'
import { spawnScript, type ScriptProc, type ScriptSpawnRequest } from './watcher/scriptProc'
import { WatcherRunner } from './watcher/watcherRunner'
import { WatcherService } from './watcher/watcherService'
import { WatcherStore } from './watcher/watcherStore'
import type { WatcherCreateInput, WatcherDetail, WatcherUpdateInput, WatcherView } from '../shared/watcher'
import { EventLog } from './store/eventLog'
import { CostService } from './cost/costService'
import { countUnfinishedForSleep, SleepGuard, type SleepBlocker } from './sleepGuard'
import { matchesConfiguredModel } from '../shared/modelName'
import type { CostByTask, CostRange, CostSummary, CostTimeline, CostTimelineQuery } from '../shared/cost'
import { defaultSessions, defaultWorktreeRoot, ProjectStore, REQUIRED_DEFAULT_ROLES, validateSlug } from './store/projectStore'

/** 用户在界面修改 memory 后注入给该会话的通知。 */
const MEMORY_UPDATED_MESSAGE = '[flagship-event] 用户更新了你的 memory，请 memory_get 重新读取并以新内容为准。'
const RELEASE_CHECK_MS = 30_000
const UNDELIVERED_CHECK_MS = 15_000
const REVIEW_CHECK_MS = 60_000
/** session_wake 等待唤醒完成的上限 */
const WAKE_WAIT_MS = 90_000
/** 执行时段结束后，负责人仍未释放任务多久就告警 */
const SCHEDULE_GRACE_MS = 10 * 60_000
const STALE_CHECK_MS = 15_000
/** 计划任务到期检查间隔：每次只读 schedulers 目录里的几个小文件，不开高频轮询 */
const SCHEDULER_CHECK_MS = 30_000
/** 终端按需挂载的定时对账间隔（到期断开）；只读内存 */
const ATTACH_CHECK_MS = 30_000
/** 等待终端挂载后再写出的文本（登录 /login 等）的有效期 */
const PENDING_WRITE_TTL_MS = 60_000
const CONTEXT_CHECK_MS = 15_000

/** 本地 MCP 服务自检：服务在响应（未认证请求会得到 401）即视为正常；连接失败 / 超时视为异常。 */
export function probeLocalMcp(port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/mcp/_/_', method: 'POST', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(true)
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
    req.end()
  })
}

/** Git 快照里各 worktree 状态的缓存时长：合并连续触发的刷新（TK-81） */
const GIT_CACHE_MS = 8000
/** 子进程创建次数的日志间隔 */
const EXEC_LOG_MS = 5 * 60_000
/** 巡检进程扫描（ps）的最小间隔 */
const PROC_SCAN_MIN_MS = 50_000

export type PtySpawner = (
  file: string,
  args: string[],
  opts: { cwd: string; cols: number; rows: number; env: Record<string, string> }
) => PtyProcess

/** 窗口宿主：主进程对 BrowserWindow 的抽象（windowId 即 webContents.id），便于测试注入。 */
export interface WindowHost {
  /** 只发给指定窗口 */
  send: (windowId: number, channel: string, ...args: unknown[]) => void
  /** 发给全部窗口 */
  broadcast: (channel: string, ...args: unknown[]) => void
  /** 把窗口提到前台 */
  focus: (windowId: number) => void
  /** 窗口是否仍然存在（未销毁） */
  exists: (windowId: number) => boolean
  /** 用系统文件管理器打开路径（日志目录） */
  openPath?: (path: string) => void
  /** 窗口绑定的项目变化（null 表示未绑定），用于更新窗口标题 */
  onWindowProject: (windowId: number, project: ProjectConfig | null) => void
  /** 弹窗让用户确认（返回 false 表示取消） */
  confirm: (windowId: number, opts: { message: string; detail: string; confirmLabel: string }) => Promise<boolean>
  /** 重启 app */
  relaunch: () => void
  /** 退出当前实例并启动另一个 .app（切换到已安装的正式版本） */
  switchTo?: (appPath: string) => void
  /** 是否有可见（未最小化、未隐藏）的窗口；缺省视为可见 */
  anyVisible?: () => boolean
  /** 窗口是否处于前台（获得焦点） */
  isFocused: (windowId: number) => boolean
  /** 新建一个空窗口，返回窗口编号 */
  createWindow: () => number
  /** 打开（或聚焦）成本面板独立窗口（单例，不绑定项目） */
  openCostWindow?: () => void
  /** 发系统通知；用户点击时调用 onClick */
  notify: (opts: { title: string; body: string; onClick: () => void }) => void
}

/** 自更新（A1）相关依赖；dev 模式 enabled 为 false。 */
export interface UpdateDeps {
  enabled: boolean
  /** 构建提交，默认取构建时注入的 BUILD_COMMIT */
  build?: string
  git?: GitRunner
  spawn?: SpawnFn
  spawnWatchdog?: SpawnWatchdog
  /** 当前运行的 Flagship.app 路径（回滚守护用） */
  appBundlePath?: string
  /** 启动时判定的运行位置 */
  location?: AppLocation
  intervalMs?: number
}

/** 一键发布（D-2）相关依赖（测试注入）。 */
export interface ReleaseDeps {
  spawn?: SpawnFn
}

export interface AppControllerDeps {
  paths: AppPaths
  settings: AppSettings
  host: WindowHost
  /** node-pty 的 spawn（只在 main 中加载 node-pty） */
  spawnPty: PtySpawner
  /** 测试注入：替代真实 claude CLI */
  cli?: ClaudeCli
  update?: UpdateDeps
  release?: ReleaseDeps
  /** 测试注入：读取会话 transcript 得到 context 占用（缺省读 ~/.claude/projects） */
  readContext?: (cwd: string, sessionId: string) => Promise<TranscriptUsage | undefined>
  /** 测试注入：启动 watch 脚本（缺省为真实的 bash 子进程，TK-120） */
  spawnScript?: (req: ScriptSpawnRequest) => ScriptProc
  /** 测试注入：MCP 工具定义版本（缺省按当前注册的工具计算） */
  toolsVersion?: () => Promise<string>
  /** 测试注入：本地 MCP 服务自检（缺省为真实的 HTTP 探测） */
  probeMcp?: () => Promise<boolean>
  /** 阻止系统空闲休眠（Electron 的 powerSaveBlocker）；缺省不阻止（测试 / 非 Electron 环境） */
  sleepBlocker?: SleepBlocker
  /** 是否使用电池供电（powerMonitor.isOnBatteryPower） */
  onBattery?: () => boolean
  /** 测试注入：阻止休眠状态变化的去抖（毫秒），缺省 10 秒 */
  sleepDebounceMs?: number
  /** 测试注入：进程快照、发信号、load average（缺省为真实的 ps / process.kill / os.loadavg） */
  proc?: {
    scan?: () => Promise<ProcInfo[]>
    kill?: (pid: number, signal: NodeJS.Signals) => void
    loadAvg?: () => { load1: number; cores: number }
    /** SIGTERM 之后等多久还没退出就 SIGKILL（毫秒，默认 10 秒） */
    killGraceMs?: number
  }
  /** 测试注入：SessionManager 的 git / 信任 / 轮询间隔 */
  session?: Pick<SessionManagerDeps, 'git' | 'ensureTrusted' | 'pollMs'>
  /** 更新重启前的倒计时（毫秒），默认 10 秒；测试里缩短 */
  restartCountdownMs?: number
  /** 测试注入：重启闸门使用的时钟与定时器（缺省为真实时间），让倒计时用例不依赖真实耗时 */
  restartClock?: Pick<RestartGateDeps, 'now' | 'setTimer' | 'clearTimer'>
  /** 测试注入：巡检使用的当前时间（毫秒），缺省为 Date.now */
  watchdogNow?: () => number
  /** 测试注入：替代真正执行 worktree 初始化命令 */
  worktreeSetup?: ConstructorParameters<typeof WorktreeSetupService>[0]['run']
  /** 已叠加登录 shell PATH/LANG/代理的基础环境（loginEnv.mergeLoginEnv）；默认 process.env */
  baseEnv?: NodeJS.ProcessEnv
  /** 测试注入：Git 状态采集的 git 调用与文件系统（缺省用真实实现） */
  gitDeps?: GitDeps
  /** ico / icns 转 png（main 里用 Electron nativeImage；缺省不支持这两种格式） */
  rasterizeIcon?: (file: string) => Buffer | undefined
}

interface ProjectContext {
  cfg: ProjectConfig
  dir: string
  sessionNames: Record<string, string>
  triageName: string
  /** 配置修改（增删改 worker）串行执行 */
  configChain: Promise<unknown>
  events: EventLog
  board: BoardStore
  /** 计划任务（scheduler）：存储与到点生成任务 */
  schedulers: SchedulerService
  /** watcher（监视型会话，TK-120）：配置存储、脚本常驻运行与分批注入 */
  watchers: WatcherService
  sessions: SessionManager
  bridge: TriageBridge
  lastBridgeError?: string
  /** 是否有窗口在用：true 时才轮询、挂载 PTY、向窗口推送；false 时只用于服务 MCP。 */
  activated: boolean
  /** 用户在界面手动停止的会话名（巡检据此不把它当作意外离线）；启动 / 重启后移除 */
  manuallyStopped: Set<string>
  /** agent 需要重新登录时的检测与引导流程（TK-63） */
  login: LoginFlow
  /** 提示词落后的会话空闲时自动重启（TK-65） */
  stale: StaleRestarter
  /** 向各会话注入 app 事件（走查、memory 更新通知等）：会话名 → 注入队列，按需创建 */
  injectors: Map<string, SessionInjector>
  /** wake:false 的待投递注入落盘（TK-140）：app 重启后由 activate 取回 */
  pending: PendingInjectionStore
  /** 各角色的专属 memory */
  memory: MemoryStore
  /** 激活时挂在 events 上的推送监听（停用时只摘它自己） */
  pushListener?: (e: FlagshipEvent) => void
}

const USER = 'user'
const MAX_APP_ERRORS = 50
const APP_EVENT_ACTOR = 'flagship'
const ALIVE: ReadonlySet<SessionRuntime['status']> = new Set(['busy', 'idle', 'waiting'])
/** 影响"未完成任务数"的事件：任务创建 / 状态变化 / 合并流转。 */
const SLEEP_GUARD_KINDS: ReadonlySet<EventKind> = new Set(['task_created', 'task_updated', 'merge_requested', 'merge_result'])
const SLEEP_GUARD_CHECK_MS = 60_000
const BOARD_KINDS: ReadonlySet<EventKind> = new Set([
  'discussion_created',
  'discussion_replied',
  'discussion_status',
  'task_created',
  'task_updated',
  'merge_requested',
  'merge_result',
  'scheduler_created',
  'scheduler_updated',
  'scheduler_run',
  'watcher_created',
  'watcher_updated',
  'watcher_run',
  'task_commented'
])

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 窗口编号：webContents.id。 */
export type WindowId = number

/** 窗口的位置 / 大小 / 显示状态（不含项目，项目取自窗口绑定）。 */
export type WindowGeometry = Omit<WindowRecord, 'slug'>

/** 启动时要恢复的一个窗口：项目（null = 空窗口）与位置。 */
export interface RestoreWindow {
  slug: string | null
  geometry?: WindowGeometry
}

/**
 * 主进程业务组装：多个项目的上下文（会话、看板、PTY、TriageBridge）、窗口↔项目绑定，以及 MCP 的会话鉴权。
 *
 * - 每个项目至多一个 ProjectContext；窗口只是"使用者"：有窗口绑定时才轮询/挂载终端/推送，
 *   没有窗口时上下文保留（不轮询），继续服务该项目 agent 的 MCP 调用。
 * - 每个窗口至多绑定一个项目，一个项目至多被一个窗口打开。
 */
export class AppController {
  readonly ptyHub: PtyHub
  private readonly store: ProjectStore
  private readonly stateFile: string
  private readonly contexts = new Map<string, ProjectContext>()
  /** windowId → slug（Map 的插入顺序即 state.json 中 openProjects 的顺序） */
  private readonly bindings = new Map<WindowId, string>()
  private lastProject: string | undefined
  private readonly updater: SelfUpdater
  private readonly restartGate: RestartGate
  private readonly setup: WorktreeSetupService
  private readonly releaser: Releaser
  private readonly cost: CostService
  private readonly sleepGuard: SleepGuard
  private sleepTimer: ReturnType<typeof setInterval> | undefined
  /** 已报告过模型不一致的会话 → 当时的真实模型（去重） */
  private readonly modelMismatchReported = new Map<string, string>()
  private releaseTimer: ReturnType<typeof setInterval> | undefined
  private undeliveredTimer: ReturnType<typeof setInterval> | undefined
  private reviewTimer: ReturnType<typeof setInterval> | undefined
  private watchdogTimer: ReturnType<typeof setInterval> | undefined
  private readonly watchdog: Watchdog
  private contextTimer: ReturnType<typeof setInterval> | undefined
  private readonly contextReader: (cwd: string, sessionId: string) => Promise<TranscriptUsage | undefined>
  private checkingContext = false
  /** 项目 → 上次走查（或开始跟踪）的时间与事件编号 */
  private readonly reviewState = new Map<string, { at: number; seq: number }>()
  private checkingReviews = false
  private readonly dispatchState = new Map<string, { signature: string; at: number }>()
  /** 各项目开始连续满足"空闲"条件的时间（TK-133）；条件被打破时移除 */
  private readonly hibernateIdleSince = new Map<string, number>()
  private checkingHibernate = false
  private checkingDispatch = false
  private checkingSchedules = false
  private checkingSchedulers = false
  private schedulerTimer: ReturnType<typeof setInterval> | undefined
  /** 已通知窗口结束的任务（key = slug:任务号）：通知时刻与是否已告警 */
  private readonly scheduleState = new Map<string, { noticeAt: number; warned: boolean }>()
  private checkingReleased = false
  private releasedTimer: ReturnType<typeof setInterval> | undefined
  /** 项目 → 上次自动 fetch 的时间 */
  private readonly lastAutoFetch = new Map<string, number>()
  /** 窗口 → 启动加载状态（ready 后删除；失败时保留供重试） */
  private readonly loading = new Map<WindowId, LoadingState>()
  private checkingUndelivered = false
  private readonly selfProject: string
  private readonly notifier: Notifier
  /** 新建窗口尚未加载完成时暂存的"打开详情"请求（窗口 → 引用），由 renderer 在项目就绪后取走 */
  private readonly pendingDetail = new Map<WindowId, string>()
  /** 有未提交输入或进行中提交的窗口：任一存在时自动重启等待（终端里的输入属于 claude 会话本身，不计入） */
  private readonly restartBlocked = new Set<WindowId>()
  /** 终端干预状态（TK-87） */
  private readonly interventions = new InterventionTracker()
  /** 终端按需挂载（TK-116）：策略 + 各窗口正在看的会话 + 等 attach 就绪后再写的文本（登录 /login 等） */
  private readonly attachPolicy = new AttachPolicy(
    () => ({
      ...DEFAULT_ATTACH_POLICY,
      ...(this.deps.settings.terminalAttach?.idleMin === undefined ? {} : { idleMs: this.deps.settings.terminalAttach.idleMin * 60_000 }),
      ...(this.deps.settings.terminalAttach?.maxResident === undefined ? {} : { maxResident: this.deps.settings.terminalAttach.maxResident })
    }),
    Date.now()
  )
  private readonly viewedSessions = new Map<WindowId, string>()
  private readonly pendingWrites = new Map<string, { text: string; at: number }[]>()
  private attachTimer: ReturnType<typeof setInterval> | undefined
  private attachSoon = false
  private interventionChain: Promise<void> = Promise.resolve()
  /** 仓库图标文件的读取缓存（按 mtime，TK-99） */
  private readonly iconFiles: IconFileCache
  private cliInstance: ClaudeCli | undefined
  private binary: string | undefined
  /** 打开/创建项目串行执行 */
  private opChain: Promise<unknown> = Promise.resolve()
  private stateChain: Promise<unknown> = Promise.resolve()
  /** 退出过程中窗口会被逐个关闭，此时不能再把"窗口都关了"写进 state.json。 */
  private quitting = false
  /** 窗口位置 / 大小等（由 main 的窗口事件上报）；有记录时才写进 state.json 的 windows */
  private readonly windowGeo = new Map<WindowId, WindowGeometry>()
  /** 窗口最近一次获得焦点的序号：越大越靠前，写入 state.json 时按它排序 */
  private readonly focusSeq = new Map<WindowId, number>()
  private focusCounter = 0
  /** 上次关闭时未能停止的会话（持久化到 state.json，下次启动时提示） */
  private unstopped: string[] = []
  private readonly appErrors: string[] = []
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly sessionEnv: Record<string, string>

  constructor(private readonly deps: AppControllerDeps) {
    this.baseEnv = deps.baseEnv ?? process.env
    const sessionEnv = buildSessionEnv(this.baseEnv, deps.settings.sessionEnv)
    this.sessionEnv = sessionEnv.env
    this.store = new ProjectStore(deps.paths)
    configureProfiles({ custom: deps.settings.envProfiles ?? {}, loadSecrets: () => this.readEnvLocal() })
    this.stateFile = join(deps.paths.dataDir, 'state.json')
    this.selfProject = deps.settings.selfProject ?? DEFAULT_SELF_PROJECT
    this.notifier = new Notifier({
      enabled: deps.settings.notifications ?? true,
      isForeground: (slug) => this.windowsOf(slug).some((id) => deps.host.isFocused(id)),
      show: ({ title, body, slug, ref }) => deps.host.notify({ title, body, onClick: () => void this.revealProject(slug, ref) })
    })
    // worktree 钩子与会话一样用登录 shell 的 PATH/LANG/代理（GUI 启动时 process.env 残缺）。
    this.setup = new WorktreeSetupService({ paths: deps.paths, run: deps.worktreeSetup, env: this.baseEnv })
    this.restartGate = new RestartGate({
      pendingHead: () => {
        const s = this.updater.state
        return s.phase === 'installed' && s.autoRestart === true ? s.head : undefined
      },
      blocked: () => this.restartBlocked.size > 0,
      countdownMs: deps.restartCountdownMs,
      ...deps.restartClock,
      onChange: (view) => this.deps.host.broadcast(IPC_PUSH.restartGate, view),
      onCountdownEnd: () => void this.updater.recheck()
    })
    this.updater = new SelfUpdater({
      enabled: deps.update?.enabled ?? false,
      autoUpdate: deps.settings.autoUpdate ?? true,
      build: deps.update?.build ?? BUILD_COMMIT,
      branch: deps.settings.releaseBranch ?? DEFAULT_RELEASE_BRANCH,
      resolveBranch: (p) => this.releaseBranchOf(p),
      getProject: () => this.store.get(this.selfProject),
      dataDir: deps.paths.dataDir,
      logDir: join(deps.paths.dataDir, 'logs'),
      appBundlePath: deps.update?.appBundlePath,
      intervalMs: deps.update?.intervalMs,
      git: deps.update?.git,
      spawn: deps.update?.spawn,
      spawnWatchdog: deps.update?.spawnWatchdog,
      canRestart: () => this.restartGate.evaluate(),
      relaunch: () => deps.host.relaunch(),
      onChange: (state) => {
        this.pushProject(this.selfProject, IPC_PUSH.updateStatus, state)
        // 更新状态变化（装好 / 失败 / 回滚）：重新判定闸门，让各窗口的提示同步。
        queueMicrotask(() => this.restartGate.evaluate())
      },
      onBuildFailed: (state) => {
        if (deps.settings.notifications === false) return
        deps.host.notify({
          title: '新版本构建失败',
          body: `提交 ${state.head.slice(0, 7)} 构建失败：${state.error}${state.logFile ? `（日志 ${state.logFile}）` : ''}`,
          onClick: () => {
            const id = this.windowsOf(this.selfProject).find((w) => deps.host.exists(w))
            if (id !== undefined) deps.host.focus(id)
          }
        })
      },
      onError: (message) => console.error(`[更新] ${message}`),
      confirm: (state) => this.confirmInstall(state)
    })
    this.releaser = new Releaser({
      env: this.baseEnv,
      releaseBranch: deps.settings.releaseBranch ?? DEFAULT_RELEASE_BRANCH,
      resolveBranch: (p) => this.releaseBranchOf(p),
      getProject: () => this.store.get(this.selfProject),
      logDir: join(deps.paths.dataDir, 'logs'),
      git: deps.update?.git,
      spawn: deps.release?.spawn,
      onChange: (state) => this.pushProject(this.selfProject, IPC_PUSH.releaseStatus, state),
      onReleased: (info) => {
        this.recordRelease(info)
        void this.checkReleased()
      },
      onError: (message) => console.error(`[发布] ${message}`),
      confirm: (info) => this.confirmRelease(info)
    })
    this.contextReader = deps.readContext ?? createContextReader()
    this.iconFiles = new IconFileCache({ rasterize: deps.rasterizeIcon })
    this.sleepGuard = new SleepGuard({
      blocker: deps.sleepBlocker ?? { start: () => 0, stop: () => undefined },
      enabled: () => this.deps.settings.preventIdleSleep !== false,
      count: () => this.countUnfinishedTasks(),
      ...(deps.onBattery ? { onBattery: deps.onBattery } : {}),
      ...(deps.sleepDebounceMs !== undefined ? { debounceMs: deps.sleepDebounceMs } : {}),
      onChange: (info) => this.deps.host.broadcast(IPC_PUSH.sleepGuard, info),
      onError: (m) => console.error(`[休眠] ${m}`)
    })
    this.cost = new CostService({
      dataDir: deps.paths.dataDir,
      projectDir: (slug) => deps.paths.projectDir(slug),
      listProjects: () => new ProjectStore(deps.paths).list(),
      sessionName: (slug, role) => deps.paths.sessionName(slug, role),
      events: (slug) => new EventLog(deps.paths.projectDir(slug)).list(),
      tasks: (slug) => new BoardStore(deps.paths.projectDir(slug), new EventLog(deps.paths.projectDir(slug))).listTasks(),
      prices: () => deps.settings.costPrices,
      onChange: () => this.deps.host.broadcast(IPC_PUSH.costUpdated)
    })
    this.watchdog = new Watchdog({
      ...(deps.watchdogNow ? { now: deps.watchdogNow } : {}),
      thresholds: { ...DEFAULT_WATCHDOG, ...deps.settings.watchdog },
      projects: () =>
        [...this.contexts.values()]
          .filter((ctx) => ctx.activated)
          .map((ctx) => ({ slug: ctx.cfg.slug, sessions: ctx.sessions.list(), manuallyStopped: ctx.manuallyStopped, anchor: ctx.triageName })),
      lastOutputAt: (name) => this.ptyHub.lastOutputAt(name),
      probeMcp: () => deps.probeMcp?.() ?? probeLocalMcp(deps.paths.mcpPort),
      gitDirty: async (cwd) => (await (deps.update?.git ?? defaultGit)(cwd, ['status', '--porcelain'])).trim() !== '',
      tasks: (slug) => this.requireContext(slug).board.listTasks(),
      discussions: (slug) => this.requireContext(slug).board.listDiscussions(),
      remindAnswered: (slug, d, minutes) => this.contexts.get(slug)?.bridge.discussionAnsweredReminder(d, minutes),
      updateTask: async (slug, id, patch, actor) => void (await this.requireContext(slug).board.updateTask(id, actor, patch)),
      noteTask: async (slug, id, note, actor) => void (await this.requireContext(slug).board.updateTask(id, actor, { note })),
      branchMerged: (slug, branch) => this.branchMerged(slug, branch),
      branchCommitAt: (slug, branch) => this.branchCommitAt(slug, branch),
      notifyTaskManager: (slug, key, text) => {
        const ctx = this.contexts.get(slug)
        const tm = ctx?.sessionNames['task-manager']
        if (ctx && tm) this.injectorFor(ctx, tm).enqueueOnce(key, text)
      },
      setAlert: (slug, session, text, kind) => this.contexts.get(slug)?.sessions.setAlert(session, text, kind),
      setStuck: (slug, session, minutes) => this.contexts.get(slug)?.sessions.setStuck(session, minutes),
      mergeStartedAt: async (cwd) => {
        try {
          const rel = (await (deps.update?.git ?? defaultGit)(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD'])).trim()
          return (await stat(resolve(cwd, rel))).mtimeMs
        } catch {
          return undefined // 没有 MERGE_HEAD（或不是 git 目录）
        }
      },
      processes: () => this.throttledScan(),
      longRunExclude: () => [...DEFAULT_LONGRUN_EXCLUDE, ...(deps.settings.longRunExclude ?? [])],
      loadAvg: () => deps.proc?.loadAvg?.() ?? { load1: loadavg()[0], cores: Math.max(1, cpus().length) },
      setMerging: (slug, session, info) => this.contexts.get(slug)?.sessions.setMerging(session, info),
      setLongRunning: (slug, session, cmds) => this.contexts.get(slug)?.sessions.setLongRunning(session, cmds),
      setOverload: (info) => this.setSystemLoad(info),
      report: (r) => this.reportWatchdog(r),
      onError: (m) => console.error(`[巡检] ${m}`)
    })
    this.ptyHub = new PtyHub((req) => this.spawnAttach(req), { isAlive: (name, bgId) => this.isAlive(name, bgId) })
    this.ptyHub.on('data', (name, chunk) => {
      const ctx = this.activeContextOfSession(name)
      if (ctx) {
        this.pushProject(ctx.cfg.slug, IPC_PUSH.ptyData, name, chunk)
        ctx.login.onOutput(name, chunk) // 检测认证失效 / 登录成功（只匹配片段，不记录输出）
      }
    })
    this.ptyHub.on('attached', (name) => {
      const ctx = this.activeContextOfSession(name)
      if (ctx && name === ctx.triageName) {
        ctx.lastBridgeError = undefined
        ctx.bridge.flush()
      }
      ctx?.injectors.get(name)?.flush()
      this.flushPendingWrites(name)
    })
    for (const w of sessionEnv.warnings) this.reportAppError(w)
  }

  // ---- claude CLI ----

  private claudeBinary(): string {
    this.binary ??= resolveClaudeBinary({
      claudePath: this.deps.settings.claudePath,
      home: homedir(),
      pathEnv: this.baseEnv.PATH ?? ''
    })
    return this.binary
  }

  private agentsPoller: AgentsPoller | undefined
  private execLogTimer: ReturnType<typeof setInterval> | undefined
  private procCache: { at: number; procs: ProcInfo[] } | undefined

  /** 巡检用的进程快照：每 PROC_SCAN_MIN_MS 最多扫描一次（`ps` 在端点安全软件下代价高，TK-81）。终止命令用实时扫描，不走这里。 */
  private async throttledScan(): Promise<ProcInfo[]> {
    const now = Date.now()
    if (this.procCache && now - this.procCache.at < PROC_SCAN_MIN_MS) return this.procCache.procs
    const procs = await (this.deps.proc?.scan ?? scanProcesses)()
    this.procCache = { at: now, procs }
    return procs
  }

  /** app 级共享的会话列表轮询（TK-81）；测试用 session.pollMs 指定间隔时沿用各项目自己的定时器。 */
  private agentsFeed(): AgentsFeed | undefined {
    if (this.deps.session?.pollMs !== undefined) return undefined
    this.agentsPoller ??= new AgentsPoller({
      list: () => this.cli().listAlive(),
      intervals: () => ({ ...DEFAULT_AGENTS_POLL, ...this.deps.settings.agentsPoll }),
      transient: () => [...this.contexts.values()].some((c) => c.activated && (c.sessions.isTransient() || c.login.isBusy())),
      visible: () => this.deps.host.anyVisible?.() ?? true,
      openProjects: () => [...this.contexts.values()].filter((c) => c.activated).length,
      onError: (m) => console.error('[轮询]', m)
    })
    return this.agentsPoller
  }

  private cli(): ClaudeCli {
    this.cliInstance ??= this.deps.cli ?? createClaudeCli({ binary: this.claudeBinary(), baseEnv: this.baseEnv })
    return this.cliInstance
  }

  /** 正在被窗口使用（已激活）、且拥有该会话名的项目上下文。 */
  private activeContextOfSession(name: string): ProjectContext | undefined {
    for (const ctx of this.contexts.values()) {
      if (ctx.activated && Object.values(ctx.sessionNames).includes(name)) return ctx
    }
    return undefined
  }

  /** R8：以 claude agents 的实时结果判断存活，避免 attach 复活已停止的会话。 */
  private async isAlive(name: string, bgId: string): Promise<boolean> {
    if (!this.activeContextOfSession(name)) return false
    const alive = await this.cli().listAlive()
    return alive.some((a) => a.name === name && a.id === bgId)
  }

  private spawnAttach(req: { name: string; bgId: string; reason: string; cols: number; rows: number }): PtyProcess {
    const rt = this.activeContextOfSession(req.name)
      ?.sessions.list()
      .find((r) => r.name === req.name)
    if (!rt?.cwd) throw new Error(`会话 ${req.name} 的工作目录未知`)
    // 最小环境（baseEnv 已含登录 shell 的 PATH/LANG）；attach 输出给 xterm.js 渲染，固定 TERM。
    const env = { ...cleanEnv(this.baseEnv), TERM: 'xterm-256color' }
    recordExec(`pty:attach:${req.reason}`) // 按挂载原因打标签，观察是否频繁重连（TK-116）
    return this.deps.spawnPty(this.claudeBinary(), ['attach', req.bgId], { cwd: rt.cwd, cols: req.cols, rows: req.rows, env })
  }

  // ---- 项目上下文 ----

  private promptVarsOf(cfg: ProjectConfig): PromptVars {
    return promptVarsFor(cfg, sessionNamesOf(this.deps.paths, cfg))
  }

  private buildContext(cfg: ProjectConfig): ProjectContext {
    const { paths } = this.deps
    const dir = paths.projectDir(cfg.slug)
    const sessionNames = sessionNamesOf(paths, cfg)
    const triageName = sessionNames['triage']
    if (!triageName) throw new Error(`项目 ${cfg.slug} 缺少 triage 会话`)
    const events = new EventLog(dir)
    events.on('listenerError', (err, e) => {
      console.error(`[事件] 事件 #${e.seq}（${e.kind}）的监听器出错：`, errMsg(err))
    })
    // app 自身项目有新的合并结果时立即重新检查新版本（不依赖是否有窗口）。
    if (cfg.slug === this.selfProject) {
      events.on('event', (e) => {
        if (e.kind === 'merge_result') {
          void this.updater.refresh()
          void this.releaser.refresh()
        }
      })
    }
    const board = new BoardStore(dir, events)
    // 系统通知：不依赖是否有窗口，监听每个项目的事件流（用户自己的操作不通知）。
    events.on('event', (e) => {
      const names = new Set(Object.values(sessionNamesOf(paths, ctx.cfg)))
      const c = classifyEvent(e, ctx.cfg.name, names)
      if (c) {
        this.notifier.notify(cfg.slug, c)
      } else if (e.kind === 'discussion_created' && e.ref && e.actor !== USER && e.actor !== APP_EVENT_ACTOR) {
        // 创建时是否 needs-user 事件里没有，查看板确认。
        board
          .getDiscussion(e.ref)
          .then((d) => {
            if (d.status === 'needs-user') this.notifier.notify(cfg.slug, needsUserCandidate(d.id, ctx.cfg.name, `新讨论：${d.title}`))
          })
          .catch((err: unknown) => console.error('[通知] 读取讨论失败：', errMsg(err)))
      }
    })
    const sessions = new SessionManager({
      ...this.deps.session,
      setup: this.setup,
      cli: this.cli(),
      feed: this.agentsFeed(),
      events,
      paths,
      project: cfg,
      writeMcpConfig: (sessionName, token) =>
        writeMcpConfig(dir, { port: paths.mcpPort, project: cfg.slug, session: sessionName, token }),
      promptFileFor: (role) => promptFilePath(dir, role),
      // 会话版本 = 提示词哈希 + MCP 工具定义版本（TK-106）：app 升级后工具参数变了，已运行的会话仍持有旧 schema，
      // 按提示词落后同样处理（空闲时自动重启，--resume 后会重新拉取工具列表）。
      promptVersionFor: async (role) => {
        const prompt = await readPromptVersion(dir, role)
        return prompt === undefined ? undefined : `${prompt}+${await (this.deps.toolsVersion ?? currentToolsVersion)()}`
      },
      initialPromptFor,
      sessionEnv: this.sessionEnv,
      followUserStatusLine: () => this.deps.settings.backgroundStatusLine === true,
      disabledPlugins: () => disabledSessionPlugins(this.deps.settings.disabledSessionPlugins)
    })
    const bridge = new TriageBridge({
      write: (name, text) => this.ptyHub.write(name, text),
      triageName,
      getStatus: () => sessions.list().find((r) => r.name === triageName)?.status,
      // attach 刚 spawn 时尚未进入 bracketed paste，注入会丢失回车；就绪后 PtyHub 发 'attached' 再 flush。
      isReady: () => this.readyOrAttach(triageName),
      // 回调只会在构造完成之后触发，此时 ctx 已初始化。
      onError: (e) => this.onBridgeError(ctx, e),
      wake: () => this.wakeSession(ctx, triageName)
    })
    // 登录流程：先占位，ctx 建好后用闭包引用（回调只会在 ctx 初始化完成后触发）。
    const login = new LoginFlow({
      listSessions: () => ctx.sessions.list().map((s) => ({ name: s.name, role: s.role, profile: ctx.cfg.sessions.find((c) => c.role === s.role)?.envProfile ?? '', status: s.status })),
      write: (name, text) => this.writeOrQueue(name, text),
      inject: (name, text) => void this.injectorFor(ctx, name).enqueueOnce('login-recovered', text),
      probe: (profile) => this.probeProfile(profile),
      restartSessions: async (names) => {
        const roles = ctx.sessions.list().filter((s) => names.includes(s.name)).map((s) => s.role)
        await this.restartSessionsOf(ctx, { roles, actor: 'flagship-app' })
      },
      log: (level, text) =>
        void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: level === 'error' ? 'error' : 'login', text: `登录：${text}` }).catch((e: unknown) => console.error('[登录] 写入事件失败：', errMsg(e))),
      onChange: (view, auth) => {
        ctx.sessions.setAuthRequired(auth)
        this.pushProject(cfg.slug, IPC_PUSH.loginState, view)
      }
    })
    const stale = new StaleRestarter({
      enabled: () => this.deps.settings.autoRestartStaleSessions ?? true,
      sessions: async () => {
        const tasks = await ctx.board.listTasks().catch(() => [])
        const occupied = new Set(tasks.filter((t) => OCCUPYING.has(t.status) && t.assignee).map((t) => t.assignee as string))
        return ctx.sessions.list().map((s) => ({
          name: s.name,
          role: s.role,
          status: s.status,
          promptStale: s.promptStale,
          authRequired: s.authRequired,
          stuckMinutes: s.stuckMinutes,
          isWorker: roleGroup(s.role) === 'worker',
          occupied: occupied.has(s.name),
          merging: s.merging !== undefined
        }))
      },
      // 正在干预的会话视为"用户刚刚在键入"：不会被自动重启（TK-65）
      lastUserInputAt: (name) => (this.interventions.isActive(name) ? Date.now() : this.ptyHub.lastUserInputAt(name)),
      hasPendingInjection: (name) => (name === ctx.triageName ? ctx.bridge.pending > 0 : false) || (ctx.injectors.get(name)?.pending ?? 0) > 0,
      restart: (role) => ctx.sessions.restart(role),
      log: (text) => void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_restart', text }).catch((e: unknown) => console.error('[自动重启] 写入事件失败：', errMsg(e))),
      onError: (m) => console.error(`[自动重启] ${m}`)
    })
    const ctx: ProjectContext = { cfg, dir, sessionNames, triageName, configChain: Promise.resolve(), events, board, schedulers: new SchedulerService(dir, events, board, Date.now, () => ctx.cfg.sessions.map((s) => s.role)), watchers: undefined as unknown as WatcherService, sessions, bridge, activated: false, injectors: new Map(), pending: new PendingInjectionStore(dir, (m) => console.error(`[待投递注入] ${m}`)), memory: new MemoryStore(dir), manuallyStopped: new Set(), login, stale }
    ctx.watchers = this.buildWatchers(ctx)
    return ctx
  }

  /** watcher 服务：脚本在 watcher 自己的 worktree 里以 bash 运行，输出分批经注入队列交给 watcher 会话。 */
  private buildWatchers(ctx: ProjectContext): WatcherService {
    const store = new WatcherStore(ctx.dir)
    const sessionOf = (name: string): string => ctx.sessionNames[name] ?? name
    const runner = new WatcherRunner({
      spawn: async (name): Promise<ScriptProc | undefined> => {
        const cfg = ctx.cfg.sessions.find((s) => s.role === name)
        if (!cfg) return undefined // 会话已不在配置里
        const cwd = (await this.gitOps().resolveSessionCwd(ctx.cfg, cfg, this.worktreeBranchOpts(ctx.cfg.slug))).dir
        const req: ScriptSpawnRequest = {
          scriptPath: store.scriptPath(name),
          cwd,
          env: setupEnv(this.baseEnv, homedir(), { project: ctx.cfg.slug, role: name, worktree: cwd, mainBranch: ctx.cfg.mainBranch, repo: ctx.cfg.repoPath })
        }
        recordExec(`watcher:${name}`)
        return (this.deps.spawnScript ?? spawnScript)(req)
      },
      config: async (name) => {
        const f = await store.get(name)
        return { ...f.config, instructions: f.instructions, instructionsPath: store.instructionsPath(name) }
      },
      canInject: (name) => {
        const status = ctx.sessions.list().find((r) => r.name === sessionOf(name))?.status
        if (status === 'dormant') this.wakeSession(ctx, sessionOf(name)) // 有批次要处理：先唤醒，稍后重试
        return status === 'idle' && (ctx.injectors.get(sessionOf(name))?.pending ?? 0) === 0
      },
      inject: (name, text) => void this.injectorFor(ctx, sessionOf(name)).enqueueOnce(`watch:${name}:${Date.now()}`, text),
      event: (name, text, level) =>
        void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: level === 'error' ? 'error' : 'watcher_run', ref: sessionOf(name), text }).catch((e: unknown) => console.error('[watcher] 写入事件失败：', errMsg(e))),
      alert: (name, text) => this.reportWatchdog({ slug: ctx.cfg.slug, session: sessionOf(name), label: '监视脚本连续失败', detail: text })
    })
    return new WatcherService({
      slug: ctx.cfg.slug,
      store,
      runner,
      events: ctx.events,
      roles: () => ctx.cfg.sessions.map((s) => s.role),
      schedulerNames: async () => (await ctx.schedulers.list()).map((s) => s.name),
      createSession: (role, model) => this.createWatcherSession(ctx, role, model),
      removeSession: (role) => this.removeWatcherSession(ctx, role)
    })
  }

  private onBridgeError(ctx: ProjectContext, e: unknown): void {
    const msg = errMsg(e)
    console.error(`[TriageBridge] 向 ${ctx.triageName} 注入消息失败（已保留在队列中，稍后重试）：`, msg)
    if (msg === ctx.lastBridgeError) return
    ctx.lastBridgeError = msg
    ctx.events
      .append({ actor: APP_EVENT_ACTOR, kind: 'error', ref: ctx.triageName, text: `向 ${ctx.triageName} 注入消息失败（已保留在队列中，稍后重试）：${msg}` })
      .catch((err: unknown) => console.error('[TriageBridge] 写入 error 事件失败：', errMsg(err)))
  }

  /** 绑定了该项目的窗口。 */
  private windowsOf(slug: string): WindowId[] {
    return [...this.bindings].filter(([, s]) => s === slug).map(([id]) => id)
  }

  /** 只发给绑定了该项目的窗口。 */
  private pushProject(slug: string, channel: string, ...args: unknown[]): void {
    for (const id of this.windowsOf(slug)) this.deps.host.send(id, channel, ...args)
  }

  /** 停止轮询、断开 PTY、摘掉监听；上下文本身保留以继续服务 MCP（不停止 claude 后台会话）。 */
  private deactivate(ctx: ProjectContext): void {
    if (!ctx.activated) return
    ctx.activated = false
    ctx.sessions.stopPolling()
    ctx.sessions.removeAllListeners('change')
    ctx.sessions.removeAllListeners('polled')
    if (ctx.pushListener) ctx.events.off('event', ctx.pushListener)
    ctx.pushListener = undefined
    ctx.watchers.deactivate() // 项目关闭：kill 全部 watch 脚本（进程组）
    for (const name of Object.values(ctx.sessionNames)) this.ptyHub.detach(name)
  }

  /** 首次有窗口使用时激活（幂等）。 */
  private activate(ctx: ProjectContext): void {
    if (ctx.activated) return
    ctx.activated = true
    const slug = ctx.cfg.slug
    void this.restorePendingInjections(ctx)
    ctx.pushListener = (e: FlagshipEvent) => {
      this.pushProject(slug, IPC_PUSH.event, e)
      if (BOARD_KINDS.has(e.kind)) this.pushProject(slug, IPC_PUSH.boardChanged)
      if (SLEEP_GUARD_KINDS.has(e.kind)) void this.sleepGuard.refresh()
      // 任务合并 / 完成 / 取消可能解锁依赖它的下游任务（TK-127）：立即让调度检查一次（签名不变则不会重复注入）
      if (e.kind === 'merge_result' || e.kind === 'task_updated') void this.checkDispatch()
      // 合并请求：reviewer 休眠则先唤醒（worker 随后的 SendMessage 才能送达）
      if (e.kind === 'merge_requested') {
        const reviewer = ctx.sessionNames.reviewer
        if (reviewer) this.wakeSession(ctx, reviewer)
      }
      // 任务离开 in_progress（merge_request / done / cancelled / 释放）是 worker 的重启时机：立即检查一次（TK-107）
      if (e.kind === 'task_updated' && this.autoRestartStale() && ctx.sessions.list().some((s) => s.promptStale)) {
        ctx.stale.tick().catch((err: unknown) => console.error('[自动重启] 任务边界检查失败：', errMsg(err)))
      }
    }
    ctx.events.on('event', ctx.pushListener)
    ctx.watchers.activate().catch((e: unknown) => console.error(`[watcher] 项目 ${slug} 启动脚本失败：`, errMsg(e)))
    ctx.sessions.on('change', (list: SessionRuntime[]) => {
      if (!ctx.activated) return
      this.pushProject(slug, IPC_PUSH.sessions, list)
      this.refreshLoadingProgress(slug, list)
      ctx.login.onSessions()
      this.syncPty(ctx)
      ctx.bridge.flush()
      this.flushInjectors(ctx)
    })
    // 每个轮询周期都补一次挂载与注入：状态稳定（不发 'change'）时也能从瞬时失败中恢复。
    ctx.sessions.on('polled', () => {
      if (!ctx.activated) return
      this.syncPty(ctx)
      ctx.bridge.flush()
      this.flushInjectors(ctx)
    })
  }

  /** 按需挂载终端（TK-116）：见 reconcileAttach。 */
  private syncPty(ctx: ProjectContext): void {
    if (!ctx.activated) return
    this.reconcileAttach()
  }

  /** 终端已可输入返回 true；否则登记"需要挂载"（待注入消息会让策略挂载它）并返回 false，就绪后由 'attached' 触发 flush。 */
  private readyOrAttach(name: string): boolean {
    if (this.ptyHub.isReady(name)) return true
    this.reconcileSoon()
    return false
  }

  /** 合并同一轮里的多次触发（队列里刚加入消息 → flush → isReady）：下一个 tick 统一对账一次。 */
  private reconcileSoon(): void {
    if (this.attachSoon) return
    this.attachSoon = true
    setTimeout(() => {
      this.attachSoon = false
      this.reconcileAttach()
    }, 0)
  }

  /** 登录流程等需要写终端的场景：就绪就写，否则排队、触发挂载，就绪后写出（60 秒内没就绪就丢弃并记录）。 */
  private writeOrQueue(name: string, text: string): void {
    if (this.ptyHub.isReady(name)) return this.ptyHub.write(name, text)
    const q = this.pendingWrites.get(name) ?? []
    q.push({ text, at: Date.now() })
    this.pendingWrites.set(name, q)
    this.reconcileSoon()
  }

  private flushPendingWrites(name: string): void {
    const q = this.pendingWrites.get(name)
    if (!q || !this.ptyHub.isReady(name)) return
    this.pendingWrites.delete(name)
    for (const w of q) {
      if (Date.now() - w.at > PENDING_WRITE_TTL_MS) {
        console.error(`[终端] 向 ${name} 的待写入文本等待挂载超时，已丢弃`)
        continue
      }
      try {
        this.ptyHub.write(name, w.text)
      } catch (e) {
        console.error(`[终端] 向 ${name} 写入失败：`, errMsg(e))
      }
    }
  }

  /**
   * 对账全部项目的会话终端：需要的挂载（可见 / 待注入 / 登录中 / 刚启动 / 忙很久），保留最近用过的几个，其余断开。
   * 断开只结束 attach 进程，bg 会话继续运行；回放缓冲保留，重新挂载后先显示缓存、attach 重绘随后跟上。
   */
  private reconcileAttach(): void {
    const now = Date.now()
    const sessions: PolicySession[] = []
    const bgIds = new Map<string, string>()
    const injecting = new Set<string>()
    const login = new Set<string>()
    for (const ctx of this.contexts.values()) {
      if (!ctx.activated) continue
      for (const rt of ctx.sessions.list()) {
        const alive = ALIVE.has(rt.status) && Boolean(rt.bgId)
        sessions.push({ name: rt.name, alive, status: rt.status })
        if (alive && rt.bgId) bgIds.set(rt.name, rt.bgId)
        else if (rt.status === 'offline' || rt.status === 'failed') this.ptyHub.detach(rt.name)
      }
      if (ctx.bridge.pending > 0) injecting.add(ctx.triageName)
      for (const [n, inj] of ctx.injectors) if (inj.pending > 0) injecting.add(n)
      for (const n of ctx.login.activeSessions()) login.add(n)
    }
    for (const n of this.pendingWrites.keys()) login.add(n)
    const decision = this.attachPolicy.decide(now, sessions, {
      viewed: new Set(this.viewedSessions.values()),
      injecting,
      login,
      probe: this.watchdog.longBusy(now)
    })
    for (const [name, reason] of decision) {
      const bgId = bgIds.get(name)
      if (bgId) this.ptyHub.ensure(name, bgId, reason)
    }
    const known = new Set(sessions.map((s) => s.name))
    for (const name of this.ptyHub.attachedNames()) if (known.has(name) && !decision.has(name)) this.ptyHub.detach(name)
    // 定时对账：到期断开不依赖会话状态变化（只读内存，不起子进程）
    this.attachTimer ??= setInterval(() => this.reconcileAttach(), ATTACH_CHECK_MS)
    this.attachTimer.unref?.()
  }

  /** 窗口里正在看哪个会话的终端（null = 没有）。只有可见的终端才会挂载 attach。 */
  async setTerminalViewed(windowId: WindowId, name: string | null): Promise<void> {
    if (name !== null) this.requireSessionName(windowId, name)
    if (name === null) this.viewedSessions.delete(windowId)
    else this.viewedSessions.set(windowId, name)
    this.reconcileAttach()
  }

  /** 对账（关联存活会话、启动缺失会话）后开始轮询并挂载终端；对账失败仍轮询，错误向上抛出。 */
  private async startTeam(ctx: ProjectContext): Promise<void> {
    try {
      await ctx.sessions.reconcile()
    } finally {
      if (ctx.activated) {
        ctx.sessions.startPolling()
        this.syncPty(ctx)
      }
    }
  }

  /** 把窗口绑定到项目（项目上下文须已登记）：激活项目、通知该窗口、释放窗口原来的项目、保存状态。 */
  private bind(windowId: WindowId, ctx: ProjectContext): void {
    const slug = ctx.cfg.slug
    const previous = this.bindings.get(windowId)
    this.bindings.set(windowId, slug)
    this.lastProject = slug
    this.activate(ctx)
    this.deps.host.onWindowProject(windowId, ctx.cfg)
    this.deps.host.send(windowId, IPC_PUSH.projectChanged, ctx.cfg)
    this.deps.host.send(windowId, IPC_PUSH.sessions, ctx.sessions.list())
    if (slug === this.selfProject) {
      this.deps.host.send(windowId, IPC_PUSH.updateStatus, this.updater.state)
      void this.updater.refresh()
      this.deps.host.send(windowId, IPC_PUSH.releaseStatus, this.releaser.state)
      void this.releaser.refresh()
    }
    if (previous !== undefined && previous !== slug) this.releaseIfUnused(previous)
    this.saveState()
  }

  /** 没有窗口在用该项目时停止它的轮询与终端挂载。 */
  private releaseIfUnused(slug: string): void {
    if (this.windowsOf(slug).length > 0) return
    const ctx = this.contexts.get(slug)
    if (ctx) this.deactivate(ctx)
  }

  /** 窗口关闭：解除绑定，并在没有其他窗口使用时释放项目。 */
  windowClosed(windowId: WindowId): void {
    this.cost.subscribe(windowId, false)
    this.recordIntervention(this.interventions.clearWindow(windowId), this.contextOf(windowId))
    this.viewedSessions.delete(windowId)
    this.pendingDetail.delete(windowId)
    this.loading.delete(windowId)
    if (this.restartBlocked.delete(windowId)) {
      this.restartGate.evaluate()
      void this.updater.recheck()
    }
    const slug = this.bindings.get(windowId)
    if (slug === undefined) return
    this.bindings.delete(windowId)
    this.releaseIfUnused(slug)
    this.saveState()
  }

  // ---- 窗口状态、关闭 / 退出 / 重启（TK-46） ----

  /** 窗口移动 / 缩放 / 最大化等：记下几何信息并保存（调用方防抖）。 */
  setWindowGeometry(windowId: WindowId, geometry: WindowGeometry): void {
    this.windowGeo.set(windowId, geometry)
    this.saveState()
  }

  /** 窗口获得焦点：更新前后顺序（只在内存里记，随下一次保存写出）。 */
  noteWindowFocus(windowId: WindowId): void {
    this.focusSeq.set(windowId, ++this.focusCounter)
  }

  /** 窗口销毁后清掉它的几何信息（项目窗口移除出 state.json）。 */
  forgetWindow(windowId: WindowId): void {
    this.windowGeo.delete(windowId)
    this.focusSeq.delete(windowId)
  }

  // ---- 项目图标文件（TK-99） ----

  /** 项目配置的图标是仓库文件时返回其 data URL；文件删除 / 超限 / 越界等失败返回原因（界面回退为默认图标并显示原因）。 */
  async projectIconData(slug: string): Promise<IconDataResult> {
    validateSlug(slug)
    const cfg = this.contexts.get(slug)?.cfg ?? (await this.store.get(slug))
    if (!cfg) return { ok: false, reason: `项目 ${slug} 不存在` }
    const icon = normalizeIcon(cfg.icon).icon
    if (!isFileIcon(icon)) return { ok: false, reason: '该项目没有使用仓库文件作为图标' }
    return this.iconFiles.read(cfg.repoPath, icon.path)
  }

  previewIconFile(repoPath: string, path: string): Promise<IconDataResult> {
    return this.iconFiles.read(repoPath, path)
  }

  listIconCandidates(repoPath: string): Promise<string[]> {
    return listIconCandidates(repoPath)
  }

  relativizeIconFile(repoPath: string, absFile: string): Promise<{ path: string } | { error: string }> {
    return relativeInRepo(repoPath, absFile) as Promise<{ path: string } | { error: string }>
  }

  // ---- 成本面板窗口（TK-73）：独立于项目，位置 / 大小单独持久化 ----

  private costGeo: WindowGeometry | undefined

  openCostWindow(): void {
    this.deps.host.openCostWindow?.()
  }

  setCostWindowGeometry(geometry: WindowGeometry): void {
    this.costGeo = geometry
    this.saveState()
  }

  /** 上次成本面板窗口的位置 / 大小（没有记录为 undefined）。 */
  async costWindowToRestore(): Promise<WindowGeometry | undefined> {
    try {
      const w = (await loadAppState(this.stateFile)).costWindow
      if (!w) return undefined
      this.costGeo = { bounds: w.bounds, isMaximized: w.isMaximized, isFullScreen: w.isFullScreen, ...(w.displayId === undefined ? {} : { displayId: w.displayId }) }
      return this.costGeo
    } catch {
      return undefined
    }
  }

  /** 点击成本面板里的任务号：在对应项目的窗口里打开任务详情（项目窗口未打开就先打开）。 */
  async openTaskInProject(slug: string, taskId: string): Promise<void> {
    validateSlug(slug)
    await this.revealProject(slug, taskId)
  }

  /** 立即把窗口状态写盘并等待完成（重启 / 退出前调用）。 */
  async saveWindowStateNow(): Promise<void> {
    this.saveState()
    await this.stateChain
  }

  /** 是否有窗口存在未提交输入（用户主动重启前据此确认）。 */
  hasUncommittedInput(): boolean {
    return this.restartBlocked.size > 0
  }

  /** 窗口的关闭信息：打开的项目与忙碌（busy / starting）的会话及其当前任务；窗口没有项目时为 null。 */
  async closeInfo(windowId: WindowId): Promise<CloseInfo | null> {
    const slug = this.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.contexts.get(slug)
    if (!ctx) return null
    const busy = ctx.sessions.list().filter((s) => s.status === 'busy' || s.status === 'starting')
    let tasks: Task[] = []
    if (busy.length > 0) {
      try {
        tasks = await ctx.board.listTasks()
      } catch {
        // 取不到任务只是少一行说明
      }
    }
    return {
      windowId,
      slug: ctx.cfg.slug,
      projectName: ctx.cfg.name,
      busy: busy.map((s) => {
        const t = tasks.find((x) => x.assignee === s.name && !['merged', 'released', 'done', 'cancelled'].includes(x.status))
        return { session: s.name, ...(t ? { task: `${t.id} ${t.title}` } : {}) }
      })
    }
  }

  /**
   * 停止窗口项目的全部会话（worktree 与分支保留；下次打开项目时用已保存的 sessionId 恢复）。
   * "No job matching" 视为已停止；超时后不再等待，返回未能停止的会话名。
   */
  async stopProject(windowId: WindowId, timeoutMs = STOP_TIMEOUT_MS): Promise<{ failed: string[] }> {
    const slug = this.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.contexts.get(slug)
    if (!ctx) return { failed: [] }
    const pending = new Set<string>()
    const failed: string[] = []
    const jobs = ctx.sessions.list().map(async (s) => {
      pending.add(s.name)
      try {
        await ctx.sessions.stop(s.role)
      } catch (e) {
        failed.push(s.name)
        console.error(`[关闭] 停止会话 ${s.name} 失败：`, errMsg(e))
      } finally {
        pending.delete(s.name)
      }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([Promise.allSettled(jobs), timeout])
    clearTimeout(timer)
    return { failed: [...new Set([...failed, ...pending])] }
  }

  /** 记下未能停止的会话（写进 state.json，下次启动时提示）。 */
  async recordUnstopped(names: string[]): Promise<void> {
    this.unstopped = [...new Set([...this.unstopped, ...names])]
    this.saveState()
    await this.stateChain
  }

  /** 应用开始退出：此后窗口的关闭不再改写 state.json（保证下次启动能恢复各项目窗口）。 */
  prepareQuit(): void {
    this.quitting = true
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn)
    this.opChain = run.catch(() => undefined)
    return run
  }

  /** 状态保存串行执行、失败只上报，不阻塞业务。 */
  private saveState(): void {
    if (this.quitting) return
    const state: AppState = { openProjects: [...new Set(this.bindings.values())], lastProject: this.lastProject }
    if (this.windowGeo.size > 0) {
      // 按前后顺序（最后一个在最前）；没有焦点记录的排在最后面。
      const ids = [...this.windowGeo.keys()].sort((a, b) => (this.focusSeq.get(a) ?? 0) - (this.focusSeq.get(b) ?? 0))
      state.windows = ids.map((id) => ({ slug: this.bindings.get(id) ?? null, ...(this.windowGeo.get(id) as WindowGeometry) }))
    }
    if (this.unstopped.length > 0) state.unstopped = this.unstopped
    if (this.costGeo) state.costWindow = this.costGeo
    this.stateChain = this.stateChain
      .then(() => writeFileAtomic(this.stateFile, serializeAppState(state)))
      .catch((e: unknown) => this.reportAppError(`保存 ${this.stateFile} 失败：${errMsg(e)}`))
  }

  private requireBound(windowId: WindowId): ProjectContext {
    const slug = this.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.contexts.get(slug)
    if (!ctx) throw new Error('此窗口尚未打开项目')
    return ctx
  }

  private requireSessionName(windowId: WindowId, name: string): ProjectContext {
    const ctx = this.requireBound(windowId)
    if (!Object.values(ctx.sessionNames).includes(name)) throw new Error(`会话 ${name} 不属于当前项目`)
    return ctx
  }

  // ---- 对 IPC 暴露的操作（参数已由 ipc.ts 校验类型） ----

  defaultWorktreeRoot(repo: string): string {
    return defaultWorktreeRoot(repo, this.deps.paths.isDev)
  }

  listProjects(): Promise<ProjectConfig[]> {
    return this.store.list()
  }

  /** 失败以结构化结果返回（Electron IPC 会丢掉 Error 的自定义字段，界面需要 code 判断是否询问创建分支）。 */
  createProject(windowId: WindowId, cfg: ProjectConfig, opts?: CreateProjectOptions): Promise<CreateProjectResult> {
    return this.serial(async (): Promise<CreateProjectResult> => {
      try {
        validateSlug(cfg.slug)
        if (this.contexts.has(cfg.slug)) throw new Error(`项目 ${cfg.slug} 已存在`)
        const ctx = this.buildContext(cfg)
        await createProject(cfg, {
          paths: this.deps.paths,
          store: this.store,
          boardFor: () => ctx.board,
          setup: this.setup,
          // 全部校验、保存与提示词写出成功后才在本窗口打开新项目并启动团队。
          sessionsFor: () => ({
            reconcile: async (setupResults) => {
              this.contexts.set(cfg.slug, ctx)
              this.bind(windowId, ctx)
              for (const [role, r] of Object.entries(setupResults ?? {})) await ctx.sessions.reportSetup(role, r)
              await this.startTeam(ctx)
            }
          })
        }, opts)
        return { ok: true }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        if (e instanceof GitSetupError) return { ok: false, code: e.code, branch: e.branch, message }
        // 非预期失败：记录堆栈便于排查（错误对象不含令牌等敏感值）。
        console.error(`[项目] 创建项目 ${cfg.slug} 失败：`, e instanceof Error ? (e.stack ?? message) : message)
        return { ok: false, message }
      }
    })
  }

  /**
   * 在发起调用的窗口中打开项目。项目已在另一个窗口打开时聚焦那个窗口，不在本窗口重复打开。
   */
  openProject(windowId: WindowId, slug: string, onStage?: (patch: Partial<LoadingState>) => void): Promise<void> {
    return this.serial(async () => {
      validateSlug(slug)
      if (this.bindings.get(windowId) === slug) {
        // 加载失败后的重试：项目已绑定时只重新对账会话。
        const bound = this.contexts.get(slug)
        if (onStage && bound) {
          this.stageSessions(bound, onStage)
          await this.startTeam(bound)
        }
        return
      }
      const other = this.windowsOf(slug).find((id) => id !== windowId && this.deps.host.exists(id))
      if (other !== undefined) {
        this.deps.host.focus(other)
        return
      }
      let ctx = this.contexts.get(slug)
      const stored = ctx ? ctx.cfg : await this.store.get(slug)
      if (!stored) throw new Error(`项目 ${slug} 不存在`)
      onStage?.({ stage: 'restoring', projectName: stored.name })
      // 旧项目缺少默认会话（如 task-manager）时补入并写回 project.json。
      const filled = await this.fillMissingDefaults(stored)
      const added = filled.added
      const cfg = await this.migrateReleaseBranch(filled.cfg)
      if (!ctx) ctx = this.buildContext(cfg)
      else for (const session of added) ctx.sessions.addSession(session)
      ctx.cfg = cfg
      ctx.sessionNames = sessionNamesOf(this.deps.paths, cfg)
      // 提示词须在对账（可能启动会话）之前写出。
      await writePromptFiles(
        ctx.dir,
        ctx.cfg.sessions.map((s) => s.role),
        this.promptVarsOf(ctx.cfg)
      )
      if (!this.deps.host.exists(windowId)) return // 打开过程中窗口已关闭
      this.contexts.set(slug, ctx)
      this.bind(windowId, ctx)
      if (added.length > 0) await this.reportAddedDefaults(ctx, added)
      if (onStage) {
        onStage({ stage: 'loading-board' })
        await Promise.all([ctx.events.list(), ctx.board.listDiscussions(), ctx.board.listTasks()])
        this.stageSessions(ctx, onStage)
      }
      await this.startTeam(ctx)
    })
  }

  private stageSessions(ctx: ProjectContext, onStage: (patch: Partial<LoadingState>) => void): void {
    const list = ctx.sessions.list()
    onStage({ stage: 'reconciling-sessions', total: list.length, connected: connectedCount(list.map((s) => s.status)) })
  }

  // ---- 启动加载界面（TK-60） ----

  /** 更新窗口的加载状态并推送；ready 推送后清除记录。 */
  private setLoading(windowId: WindowId, patch: Partial<LoadingState> & { stage: LoadingState['stage'] }, base?: LoadingState): void {
    const prev = this.loading.get(windowId) ?? base
    if (!prev) return
    const next: LoadingState = { ...prev, ...patch }
    if (patch.error === undefined) delete next.error
    this.deps.host.send(windowId, IPC_PUSH.loadingStage, next)
    if (next.stage === 'ready') this.loading.delete(windowId)
    else this.loading.set(windowId, next)
  }

  /** 会话状态变化：加载页上的"已连接 n/总数"随之更新。 */
  private refreshLoadingProgress(slug: string, list: SessionRuntime[]): void {
    for (const [windowId, st] of this.loading) {
      if (st.slug !== slug || st.stage !== 'reconciling-sessions' || st.error !== undefined) continue
      this.setLoading(windowId, { stage: 'reconciling-sessions', total: list.length, connected: connectedCount(list.map((s) => s.status)) })
    }
  }

  async getLoadingState(windowId: WindowId): Promise<LoadingState | null> {
    return this.loading.get(windowId) ?? null
  }

  /** 失败后重试：沿用同一 slug 重新走一遍启动恢复。 */
  async retryLoading(windowId: WindowId): Promise<void> {
    const st = this.loading.get(windowId)
    if (!st) return
    await this.restoreProject(windowId, st.slug)
  }

  /** 放弃加载（失败页【打开其他项目】）。 */
  async dismissLoading(windowId: WindowId): Promise<void> {
    this.loading.delete(windowId)
  }

  async openLogs(): Promise<void> {
    this.deps.host.openPath?.(join(this.deps.paths.dataDir, 'logs'))
  }

  /** 发布分支：项目配置优先，未设置时回退全局设置，再回退默认值（自更新与发布脚本共用）。 */
  private releaseBranchOf(project: ProjectConfig): string {
    return project.releaseBranch?.trim() || this.deps.settings.releaseBranch || DEFAULT_RELEASE_BRANCH
  }

  /**
   * 迁移（TK-66）：app 自身项目没有 releaseBranch 而全局设置有时，写入项目配置一次；之后以项目配置为准。
   * 全局设置不删除（只作为回退）。
   */
  private async migrateReleaseBranch(cfg: ProjectConfig): Promise<ProjectConfig> {
    const global = this.deps.settings.releaseBranch
    if (cfg.slug !== this.selfProject || cfg.releaseBranch || !global) return cfg
    return this.store.update(cfg.slug, (c) => (c.releaseBranch ? c : { ...c, releaseBranch: global }))
  }

  /** 配置中缺少必备的默认会话时补入（写回 project.json）；返回补入后的配置与新增的会话配置。 */
  private async fillMissingDefaults(cfg: ProjectConfig): Promise<{ cfg: ProjectConfig; added: SessionConfig[] }> {
    const missing = defaultSessions().filter(
      (d) => REQUIRED_DEFAULT_ROLES.includes(d.role) && !cfg.sessions.some((s) => s.role === d.role)
    )
    if (missing.length === 0) return { cfg, added: [] }
    const saved = await this.store.update(cfg.slug, (c) => ({
      ...c,
      sessions: [...c.sessions, ...missing.filter((m) => !c.sessions.some((s) => s.role === m.role))]
    }))
    return { cfg: saved, added: saved.sessions.filter((s) => missing.some((m) => m.role === s.role)) }
  }

  private async reportAddedDefaults(ctx: ProjectContext, added: SessionConfig[]): Promise<void> {
    const roles = added.map((s) => s.role).join('、')
    await ctx.events
      .append({
        actor: APP_EVENT_ACTOR,
        kind: 'session_status',
        text: `已为项目补入 ${roles} 会话并启动`
      })
      .catch((e: unknown) => console.error('[项目] 写入补入会话事件失败：', errMsg(e)))
  }

  /** 启动时需要恢复的项目：上次各窗口打开的项目；全部窗口都关闭过则恢复最后一个项目。读取失败只记录日志。 */
  async projectsToRestore(): Promise<string[]> {
    try {
      const state = await loadAppState(this.stateFile)
      if (state.openProjects.length > 0) return state.openProjects
      return state.lastProject ? [state.lastProject] : []
    } catch (e) {
      this.reportAppError(`读取 ${this.stateFile} 失败：${errMsg(e)}`)
      return []
    }
  }

  /**
   * 启动时要恢复的窗口：state.json 的 windows（带位置，按前后顺序）；旧文件只有项目列表时按项目各开一个窗口。
   * 同时提示上次未能停止的会话。读取失败只记录日志。
   */
  async windowsToRestore(): Promise<RestoreWindow[]> {
    try {
      const state = await loadAppState(this.stateFile)
      if (state.unstopped && state.unstopped.length > 0) {
        this.reportAppError(`上次关闭时以下会话未能停止，请用 claude agents 检查是否仍在运行：${state.unstopped.join('、')}`)
        this.unstopped = []
        this.saveState()
      }
      if (state.windows && state.windows.length > 0) {
        return state.windows.map((w) => ({ slug: w.slug, geometry: { bounds: w.bounds, isMaximized: w.isMaximized, isFullScreen: w.isFullScreen, ...(w.displayId === undefined ? {} : { displayId: w.displayId }) } }))
      }
      const slugs = state.openProjects.length > 0 ? state.openProjects : state.lastProject ? [state.lastProject] : []
      return slugs.map((slug) => ({ slug }))
    } catch (e) {
      this.reportAppError(`读取 ${this.stateFile} 失败：${errMsg(e)}`)
      return []
    }
  }

  /** 启动恢复：在给定窗口中打开项目；失败只上报（窗口仍可选择/新建项目）。 */
  async restoreProject(windowId: WindowId, slug: string): Promise<void> {
    const known = this.contexts.get(slug)?.cfg.name ?? slug
    this.loading.delete(windowId)
    this.setLoading(windowId, { stage: 'starting' }, { stage: 'starting', slug, projectName: known })
    try {
      await this.openProject(windowId, slug, (patch) => this.setLoading(windowId, { stage: 'restoring', ...patch }))
      this.setLoading(windowId, { stage: 'ready' })
      console.log(`[项目] 已恢复项目 ${slug}`)
    } catch (e) {
      this.setLoading(windowId, { stage: this.loading.get(windowId)?.stage ?? 'starting', error: errMsg(e) })
      this.reportAppError(`恢复项目 ${slug} 失败：${errMsg(e)}`)
    }
  }

  /** 应用级错误：记录日志、保留最近若干条供界面拉取，并推送给全部窗口。 */
  reportAppError(message: string): void {
    console.error(`[应用] ${message}`)
    this.appErrors.push(message)
    if (this.appErrors.length > MAX_APP_ERRORS) this.appErrors.shift()
    this.deps.host.broadcast(IPC_PUSH.appError, message)
  }

  /** 本窗口的项目；窗口尚未打开项目时为 null。 */
  async getCurrentProject(windowId: WindowId): Promise<ProjectConfig | null> {
    const slug = this.bindings.get(windowId)
    return (slug === undefined ? undefined : this.contexts.get(slug)?.cfg) ?? null
  }

  async listAppErrors(): Promise<string[]> {
    return [...this.appErrors]
  }

  async getSessions(windowId: WindowId): Promise<SessionRuntime[]> {
    const slug = this.bindings.get(windowId)
    return (slug === undefined ? undefined : this.contexts.get(slug)?.sessions.list()) ?? []
  }

  async sessionAction(windowId: WindowId, role: string, action: SessionAction): Promise<void> {
    const ctx = this.requireBound(windowId)
    if (!ctx.cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
    // 记录用户手动停止：巡检不把它当作意外离线；启动 / 重启后清除。
    const name = ctx.sessionNames[role]
    if (action === 'stop') ctx.manuallyStopped.add(name)
    else ctx.manuallyStopped.delete(name)
    if (action === 'restart-fresh') {
      await ctx.sessions.restart(role, { fresh: true })
      await ctx.events.append({ actor: USER, kind: 'session_restart', ref: name, text: `以新会话重启 ${name}（用户）：丢弃对话历史，从头开始` }).catch((e: unknown) => console.error('[重启] 写入事件失败：', errMsg(e)))
      return
    }
    await ctx.sessions[action](role)
  }

  async ptySnapshot(windowId: WindowId, name: string): Promise<string> {
    this.requireSessionName(windowId, name)
    return this.ptyHub.snapshot(name)
  }

  /**
   * 进入 / 结束终端干预（null = 结束）。进入时校验会话属于本窗口项目；每次状态变化写一条中性事件，
   * 便于事后追溯 agent 行为被人为改变的时间点。切换到另一个会话视为先结束再开始。
   */
  async setIntervention(windowId: WindowId, name: string | null): Promise<void> {
    const ctx = name === null ? undefined : this.requireSessionName(windowId, name)
    this.recordIntervention(this.interventions.set(windowId, name), ctx ?? this.contextOf(windowId))
  }

  private contextOf(windowId: WindowId): ProjectContext | undefined {
    const slug = this.bindings.get(windowId)
    return slug === undefined ? undefined : this.contexts.get(slug)
  }

  private recordIntervention(change: { ended?: string; started?: string }, ctx: ProjectContext | undefined): void {
    if (!ctx) return
    const items = [
      { text: change.ended ? `用户结束干预 ${change.ended}` : '', ref: change.ended },
      { text: change.started ? `用户开始干预 ${change.started}` : '', ref: change.started }
    ].filter((i) => i.text !== '')
    // 串行写入：保证"结束 → 开始"的先后顺序，连续的状态变化也不会交错。
    this.interventionChain = this.interventionChain.then(async () => {
      for (const i of items) {
        try {
          await ctx.events.append({ actor: USER, kind: 'intervention', ref: i.ref, text: i.text })
        } catch (e) {
          console.error('[干预] 写入事件失败：', errMsg(e))
        }
      }
    })
  }

  async ptyWrite(windowId: WindowId, name: string, data: string): Promise<void> {
    this.requireSessionName(windowId, name)
    // 只有该窗口正在干预该会话时才接受用户输入；app 自身的注入（TriageBridge / 注入队列 / 登录触发）直接走 ptyHub，不经过这里。
    if (!this.interventions.allows(windowId, name)) {
      console.debug(`[干预] 拒绝非干预状态下的终端写入（窗口 ${windowId}，会话 ${name}）`)
      return
    }
    this.ptyHub.noteUserInput(name) // 窗口里的终端输入：用户在键入
    this.ptyHub.write(name, data)
  }

  async ptyResize(windowId: WindowId, name: string, cols: number, rows: number): Promise<void> {
    this.requireSessionName(windowId, name)
    this.ptyHub.resize(name, cols, rows)
  }

  async listEvents(windowId: WindowId, afterSeq?: number): Promise<FlagshipEvent[]> {
    return this.requireBound(windowId).events.list(afterSeq)
  }

  async listDiscussions(windowId: WindowId): Promise<Discussion[]> {
    return this.requireBound(windowId).board.listDiscussions()
  }

  /** 讨论问题陈述的历史版本（TK-131，只读）。 */
  async discussionQuestionHistory(windowId: WindowId, id: string): Promise<QuestionVersion[]> {
    return this.requireBound(windowId).board.questionHistory(id)
  }

  async listTasks(windowId: WindowId): Promise<Task[]> {
    return this.requireBound(windowId).board.listTasks()
  }

  async replyDiscussion(windowId: WindowId, id: string, body: string, status?: DiscussionStatus): Promise<void> {
    const ctx = this.requireBound(windowId)
    const d = await ctx.board.replyDiscussion(id, USER, body, status, { answerIfNeedsUser: true })
    ctx.bridge.discussionReplied(d, body)
  }

  async setDiscussionPinned(windowId: WindowId, id: string, pinned: boolean): Promise<void> {
    await this.requireBound(windowId).board.setDiscussionPinned(id, USER, pinned)
  }

  async setDiscussionStatus(windowId: WindowId, id: string, status: DiscussionStatus): Promise<void> {
    await this.requireBound(windowId).board.setDiscussionStatus(id, USER, status)
  }

  /**
   * 用户在主入口发消息。replyToSeq（TK-147）：回复主入口里的某条消息——app 生成引用快照（原文前 200 字）写进 user_input.replyTo，
   * 原消息发送者是本项目会话时把它并入 mentions（等同于 @ 它，triage 原样转发），来自 app / 用户自己的照常交 triage 分诊；
   * 转发给 triage 的文本带 `[回复 #seq …]` 引用前缀。
   */
  async sendUserInput(windowId: WindowId, text: string, attachments: Attachment[] = [], projectConfirmed = false, replyToSeq?: number): Promise<void> {
    const ctx = this.requireBound(windowId)
    const checked = this.checkAttachments(ctx, attachments)
    let replyTo: ReplyTo | undefined
    if (replyToSeq !== undefined) {
      const original = (await ctx.events.list()).find((e) => e.seq === replyToSeq)
      if (!original || !isReplyable(original)) throw new Error(`消息 #${replyToSeq} 不存在或不能回复`)
      replyTo = replyToOf(original)
    }
    // @ 解析（含 watcher / scheduler 交 architect，TK-149）；回复对象并入收件人（去重，回复对象在前，TK-147）
    const targets = await this.mentionTargetsOf(ctx, text)
    const configTargets = targets.configTargets
    const mentions = mergeReplyMentions(replyTo ? replyRecipient(replyTo.actor, ctx.sessionNames) : undefined, targets.recipients)
    const event = await ctx.events.append({
      actor: USER,
      kind: 'user_input',
      text,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(configTargets.length > 0 ? { configTargets } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(projectConfirmed ? { projectConfirmed: true } : {}),
      ...(checked.length > 0 ? { attachments: checked } : {})
    })
    for (const m of mentions) this.wakeSession(ctx, m) // @ 的收件人先唤醒，triage 转发时已就绪
    ctx.bridge.userInput(withReplyPrefix(text, replyTo), event.seq, mentions, checked, projectConfirmed, configTargets)
  }

  /** 解析 @：会话收件人 + 被 @ 的 watcher / scheduler（后者改交 architect，TK-149）。 */
  private async mentionTargetsOf(ctx: ProjectContext, text: string): Promise<MentionTargets> {
    const [watchers, schedulers] = await Promise.all([ctx.watchers.list(), ctx.schedulers.list()])
    return parseMentionTargets(text, ctx.sessionNames, { watchers: watchers.map((w) => w.name), schedulers: schedulers.map((s) => s.name), architect: ctx.sessionNames['architect'] })
  }

  // ---- 防发错项目（TK-136） ----

  private termsOf(ctx: ProjectContext): ProjectTerms {
    return { slug: ctx.cfg.slug, name: ctx.cfg.name, terms: termsOfProject(ctx.cfg) }
  }

  /** 当前窗口的项目及"其他已打开项目"（绑定了窗口的）的匹配词；发送前据此在本地检查是否发错项目。 */
  listOpenProjectTerms(windowId: WindowId): { current: ProjectTerms; others: ProjectTerms[] } {
    const ctx = this.requireBound(windowId)
    const openSlugs = new Set(this.bindings.values())
    const others = [...this.contexts.values()].filter((c) => c.activated && c !== ctx && openSlugs.has(c.cfg.slug)).map((c) => this.termsOf(c))
    return { current: this.termsOf(ctx), others }
  }

  /** 其他已打开项目（绑定了窗口的）的概况：名称、slug、目标摘要、keywords。 */
  private peersOf(ctx: ProjectContext): Array<{ slug: string; name: string; goal: string; keywords: string[] }> {
    const openSlugs = new Set(this.bindings.values())
    return [...this.contexts.values()]
      .filter((c) => c.activated && c !== ctx && openSlugs.has(c.cfg.slug))
      .map((c) => ({ slug: c.cfg.slug, name: c.cfg.name, goal: c.cfg.goal.replace(/\s+/g, ' ').trim().slice(0, 300), keywords: c.cfg.keywords ?? [] }))
  }

  /**
   * 把一条用户输入改发到另一个已打开项目的主入口：在目标项目写 user_input 事件并交给它的 triage，
   * 并聚焦目标窗口。原项目不留 user_input。图片附件复制到目标项目的附件目录。
   * 通用的跨项目通道：TK-137（移到其他项目）复用。
   */
  async forwardUserInput(windowId: WindowId, targetSlug: string, text: string, attachments: Attachment[] = [], movedFrom?: string, replyTo?: ReplyTo): Promise<void> {
    const from = this.requireBound(windowId)
    if (targetSlug === from.cfg.slug) throw new Error('目标项目就是当前项目')
    const targetWindow = [...this.bindings].find(([, s]) => s === targetSlug)?.[0]
    const target = this.contexts.get(targetSlug)
    if (targetWindow === undefined || !target?.activated) throw new Error(`项目 ${targetSlug} 当前没有打开，无法改发`)
    const copied = await this.copyAttachments(target, this.checkAttachments(from, attachments))
    const { recipients: mentions, configTargets } = await this.mentionTargetsOf(target, text)
    const event = await target.events.append({
      actor: USER,
      kind: 'user_input',
      text,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(configTargets.length > 0 ? { configTargets } : {}),
      ...(movedFrom !== undefined ? { movedFrom } : {}),
      ...(replyTo ? { replyTo } : {}),
      projectConfirmed: true, // 改发 / 移来：用户已明确选了目标项目
      ...(copied.length > 0 ? { attachments: copied } : {})
    })
    target.bridge.userInput(withReplyPrefix(text, replyTo), event.seq, mentions, copied, true, configTargets)
    this.deps.host.focus(targetWindow)
  }

  /**
   * 把已发出的用户消息移到另一个已打开项目（TK-137，消息发错项目后的补救）：
   * 原文经 forwardUserInput 送到目标项目（标注"从 <原项目> 移来"）；原项目记 input_moved 事件（气泡灰显、不能重发）；
   * triage 已转发过它的话，向每个原收件人注入作废通知（休眠的不唤醒，下次醒来时一并投递）。
   */
  async moveUserInput(windowId: WindowId, inputSeq: number, targetSlug: string): Promise<void> {
    const ctx = this.requireBound(windowId)
    const events = await ctx.events.list()
    const check = canMoveInput(events, inputSeq, Date.now())
    if (!check.ok) throw new Error(check.reason)
    const input = events.find((e) => e.seq === inputSeq)
    if (!input) throw new Error(`找不到用户输入 #${inputSeq}`)
    const target = this.contexts.get(targetSlug)
    // 先改发（目标没打开会抛错，此时原项目不留任何标记）
    await this.forwardUserInput(windowId, targetSlug, input.text, input.attachments ?? [], ctx.cfg.name, input.replyTo)
    const targetName = target?.cfg.name ?? targetSlug
    await ctx.events.append({ actor: USER, kind: 'input_moved', inputSeq, movedTo: targetName, text: `用户输入 #${inputSeq} 已移到 ${targetName}` })
    const known = new Set(Object.values(ctx.sessionNames))
    for (const r of buildRouting(events).routes.get(inputSeq) ?? []) {
      const name = known.has(r.target) ? r.target : ctx.sessionNames[r.target]
      if (!name) continue
      this.injectorFor(ctx, name).enqueueOnce(`input-moved:${inputSeq}:${name}`, inputMovedNotice(inputSeq, targetName), { wake: false })
    }
  }

  /** 把附件文件复制进目标项目的附件目录（编号与类型不变，路径换成目标项目内的新文件）。 */
  private async copyAttachments(to: ProjectContext, list: Attachment[]): Promise<Attachment[]> {
    if (list.length === 0) return []
    const dir = this.attachmentsDir(to)
    await mkdir(dir, { recursive: true })
    const out: Attachment[] = []
    for (const a of list) {
      const data = await readFile(a.path)
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
      const path = join(dir, `${stamp}-${randomBytes(3).toString('hex')}.${extOfMime(a.mime) ?? 'png'}`)
      await writeFile(path, data, { flag: 'wx' })
      out.push({ n: a.n, path, mime: a.mime })
    }
    return out
  }

  // ---- 图片附件（TK-57） ----

  private attachmentsDir(ctx: ProjectContext): string {
    return join(ctx.dir, 'attachments')
  }

  /** 路径必须落在本项目的 attachments 目录内（防止 renderer 让 main 读 / 引用任意文件）。 */
  private insideAttachments(ctx: ProjectContext, path: string): boolean {
    const dir = resolve(this.attachmentsDir(ctx))
    const p = resolve(path)
    return p.startsWith(`${dir}${sep}`)
  }

  private checkAttachments(ctx: ProjectContext, attachments: Attachment[]): Attachment[] {
    if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error(`一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片`)
    const seen = new Set<number>()
    for (const a of attachments) {
      if (!Number.isInteger(a.n) || a.n < 1 || seen.has(a.n)) throw new Error(`附件编号不合法：${String(a.n)}`)
      seen.add(a.n)
      if (!ALLOWED_IMAGE_MIME.includes(a.mime)) throw new Error(`不支持的图片类型：${a.mime}`)
      if (!this.insideAttachments(ctx, a.path)) throw new Error(`附件路径不在本项目的附件目录内：${a.path}`)
    }
    return attachments.map((a) => ({ n: a.n, path: resolve(a.path), mime: a.mime }))
  }

  /** 保存粘贴的图片到 `<项目目录>/attachments/<时间>-<短 id>.<扩展名>`，返回绝对路径。校验类型与大小。 */
  async saveAttachment(windowId: WindowId, data: Uint8Array, mime: string): Promise<{ path: string; mime: string }> {
    const ctx = this.requireBound(windowId)
    const problem = validateAttachment(mime, data.byteLength)
    if (problem) throw new Error(problem)
    const dir = this.attachmentsDir(ctx)
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
    const path = join(dir, `${stamp}-${randomBytes(3).toString('hex')}.${extOfMime(mime) ?? 'png'}`)
    await writeFile(path, data, { flag: 'wx' })
    return { path, mime }
  }

  /** 读取附件为 data URL（时间线缩略图 / 放大预览用）；只允许读本项目附件目录内的图片。 */
  async readAttachment(windowId: WindowId, path: string): Promise<string> {
    const ctx = this.requireBound(windowId)
    const mime = mimeOfPath(path)
    if (!mime || !this.insideAttachments(ctx, path)) throw new Error('只能读取本项目附件目录内的图片')
    const buf = await readFile(resolve(path))
    return `data:${mime};base64,${buf.toString('base64')}`
  }

  /** 某会话的注入队列（按需创建）：只在会话空闲时写出，忙碌时排队。 */
  private injectorFor(ctx: ProjectContext, sessionName: string): SessionInjector {
    let inj = ctx.injectors.get(sessionName)
    if (!inj) {
      inj = new SessionInjector({
        write: (n, text) => this.ptyHub.write(n, text),
        sessionName,
        getStatus: () => ctx.sessions.list().find((r) => r.name === sessionName)?.status,
        // 与 triage 相同（I1）：attach 未进入 bracketed paste 前注入会丢失回车，就绪后 'attached' 再 flush。
        isReady: () => this.readyOrAttach(sessionName),
        onError: (e) => console.error(`[注入] 向 ${sessionName} 注入事件失败（已保留在队列中，稍后重试）：`, errMsg(e)),
        wake: () => this.wakeSession(ctx, sessionName),
        persist: {
          add: (e) => void ctx.pending.add({ session: sessionName, ...e }),
          remove: (key) => void ctx.pending.remove(sessionName, key)
        }
      })
      ctx.injectors.set(sessionName, inj)
    }
    return inj
  }

  /**
   * 启动 / 项目激活时取回落盘的待投递注入（TK-140）：超过 7 天或收件人已不存在的丢弃（记日志），
   * 其余放回各收件人的内存队列——仍然不唤醒，等它因别的原因醒来再随 flush 投递。
   */
  private async restorePendingInjections(ctx: ProjectContext): Promise<void> {
    try {
      const known = new Set(Object.values(ctx.sessionNames))
      const now = Date.now()
      const dropped = await ctx.pending.prune((e) => now - e.createdAt > PENDING_MAX_AGE_MS || !known.has(e.session))
      for (const e of dropped) {
        const why = !known.has(e.session) ? '收件人已不存在' : '已超过 7 天'
        console.error(`[待投递注入] 丢弃发给 ${e.session} 的 ${e.key}：${why}`)
      }
      for (const e of await ctx.pending.load()) this.injectorFor(ctx, e.session).restore({ key: e.key, text: e.text, createdAt: e.createdAt })
    } catch (e) {
      console.error('[待投递注入] 启动加载失败：', errMsg(e))
    }
  }

  /** 唤醒休眠会话（TK-125）：非休眠为 no-op；失败只记日志（会话会变 failed，由 watchdog 告警）。 */
  private wakeSession(ctx: ProjectContext, sessionName: string): void {
    const rt = ctx.sessions.list().find((r) => r.name === sessionName)
    if (rt?.status !== 'dormant') return
    ctx.sessions.wake(rt.role).catch((e: unknown) => console.error(`[唤醒] 唤醒 ${sessionName} 失败：`, errMsg(e)))
  }

  /** session_wake（TK-133）：唤醒休眠会话并等到 idle（最多 WAKE_WAIT_MS）；其他状态直接报告。 */
  private async wakeAndWait(ctx: ProjectContext, roles: string[], waitMs: number = WAKE_WAIT_MS): Promise<string> {
    const stateOf = (role: string): SessionRuntime | undefined => ctx.sessions.list().find((r) => r.role === role)
    for (const role of roles) {
      const rt = stateOf(role)
      if (rt) this.wakeSession(ctx, rt.name)
    }
    const deadline = Date.now() + waitMs
    const lines: string[] = []
    for (const role of roles) {
      let rt = stateOf(role)
      while (rt && (rt.status === 'dormant' || rt.status === 'starting') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500))
        rt = stateOf(role)
      }
      lines.push(rt ? `${rt.name}：${rt.status === 'dormant' || rt.status === 'starting' ? `仍在唤醒中（${rt.status}），稍后再发消息` : `已就绪（${rt.status}）`}` : `${role}：不存在`)
    }
    return lines.join('\n')
  }

  private flushInjectors(ctx: ProjectContext): void {
    for (const inj of ctx.injectors.values()) inj.flush()
  }

  // ---- 各角色专属 memory（TK-34） ----

  private requireRole(ctx: ProjectContext, role: string): void {
    if (!ctx.cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
  }

  /** 会话 cwd 对应的 git 主仓库根（worktree 也指向主仓库）；按 cwd 缓存，求不出时回退项目 repoPath。 */
  private readonly repoRootCache = new Map<string, string>()

  private async claudeMemoryDirOf(ctx: ProjectContext, role: string): Promise<string> {
    const cwd = ctx.sessions.list().find((r) => r.role === role)?.cwd || ctx.cfg.repoPath
    let root = this.repoRootCache.get(cwd)
    if (root === undefined) {
      try {
        root = repoRootFromCommonDir(await (this.gitDeps()?.run ?? realRun)(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
      } catch {
        root = ctx.cfg.repoPath
      }
      this.repoRootCache.set(cwd, root)
    }
    return claudeMemoryDir(root)
  }

  async readClaudeMemory(windowId: WindowId, role: string): Promise<ClaudeMemoryView> {
    const ctx = this.requireBound(windowId)
    this.requireRole(ctx, role)
    return readClaudeMemoryDir(await this.claudeMemoryDirOf(ctx, role))
  }

  async openClaudeMemoryDir(windowId: WindowId, role: string): Promise<void> {
    const ctx = this.requireBound(windowId)
    this.requireRole(ctx, role)
    const dir = await this.claudeMemoryDirOf(ctx, role)
    if (await stat(dir).then((s) => s.isDirectory(), () => false)) this.deps.host.openPath?.(dir)
  }

  async getMemory(windowId: WindowId, role: string): Promise<MemoryView> {
    const ctx = this.requireBound(windowId)
    this.requireRole(ctx, role)
    return ctx.memory.read(role)
  }

  /**
   * 用户在界面保存某角色的 memory：version 不符（agent 刚改过）时不覆盖，带回当前内容；
   * 成功后重写该角色的提示词（重启后生效）、记 memory_updated 事件，并通知该会话重新读取（它忙时排队）。
   */
  async saveMemory(windowId: WindowId, role: string, content: string, version: string): Promise<SaveMemoryResult> {
    const ctx = this.requireBound(windowId)
    this.requireRole(ctx, role)
    let memory: MemoryView
    try {
      memory = await ctx.memory.update(role, content, version, USER)
    } catch (e) {
      if (e instanceof MemoryConflictError) return { ok: false, current: e.current }
      throw e
    }
    await ctx.events.append({ actor: USER, kind: 'memory_updated', ref: role, text: `用户修改了 ${role} 的 memory` })
    await this.refreshPromptOf(ctx, role)
    const name = ctx.sessionNames[role]
    if (name) this.injectorFor(ctx, name).enqueueOnce('memory-updated', MEMORY_UPDATED_MESSAGE)
    return { ok: true, memory }
  }

  /** memory 变化后重写该角色的提示词文件：之后启动 / 重启的会话读到最新内容。 */
  private async refreshPromptOf(ctx: ProjectContext, role: string): Promise<void> {
    try {
      await writePromptFiles(ctx.dir, [role], this.promptVarsOf(ctx.cfg))
    } catch (e) {
      console.error(`[memory] 重写 ${role} 的提示词失败：`, errMsg(e))
    }
  }

  // ---- 阻止系统空闲休眠（TK-98） ----

  /** 所有已加载项目的未完成任务数（排除 notBefore 太久之后的暂停任务）。 */
  private async countUnfinishedTasks(): Promise<number> {
    const maxMs = (this.deps.settings.sleepGuardNotBeforeHours ?? 2) * 3_600_000
    const now = Date.now()
    let total = 0
    for (const ctx of this.contexts.values()) total += countUnfinishedForSleep(await ctx.board.listTasks(), now, maxMs)
    return total
  }

  getSleepGuard(): SleepGuardInfo {
    return this.sleepGuard.info
  }

  /** 开始定时复查（notBefore 阈值、电池状态会随时间变化）并做一次初始判定。 */
  startSleepGuard(): void {
    void this.sleepGuard.refresh()
    this.sleepTimer ??= setInterval(() => void this.sleepGuard.refresh(), SLEEP_GUARD_CHECK_MS)
  }

  /** 系统休眠恢复：时间线记一条，并立即触发一次巡检与调度（休眠期间它们都暂停了）。 */
  async noteSystemSleep(sleptMs: number): Promise<void> {
    if (sleptMs < 60_000) return
    const minutes = Math.round(sleptMs / 60_000)
    for (const ctx of this.contexts.values()) {
      ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `系统曾休眠约 ${minutes} 分钟，期间 agent 暂停；已恢复并触发一次巡检与调度` })
        .catch((e: unknown) => console.error('[休眠] 写入事件失败：', errMsg(e)))
    }
    await this.runWatchdog()
    await this.checkDispatch()
    void this.sleepGuard.refresh()
  }

  // ---- 成本统计（TK-72） ----

  costSummary(q: { range: CostRange; projects?: string[] }): Promise<CostSummary> {
    return this.cost.summary(q)
  }

  costByTask(q: { range: CostRange; project?: string }): Promise<CostByTask> {
    return this.cost.byTask(q)
  }

  costTimeline(q: CostTimelineQuery): Promise<CostTimeline> {
    return this.cost.timeline(q)
  }

  costSubscribe(windowId: WindowId, active: boolean): void {
    this.cost.subscribe(windowId, active)
  }

  costRebuild(project?: string): Promise<void> {
    return this.cost.rebuild(project)
  }

  // ---- 会话 context 占用（TK-54） ----

  /** 开始低频（约 15 秒）轮询各存活会话的 context 占用（读 transcript 末尾，读不到就留空）。 */
  startContextMonitor(): void {
    this.contextTimer ??= setInterval(() => void this.refreshContext(), CONTEXT_CHECK_MS)
  }

  /** 配置了上限的会话：占用从接近 / 超过上限明显回落，说明 Claude Code 刚自动压缩过，在时间线写一条中性事件（TK-95）。 */
  private noteCompactions(ctx: ProjectContext, before: ReadonlyMap<string, number | undefined>): void {
    for (const s of ctx.sessions.list()) {
      const limit = ctx.cfg.sessions.find((x) => x.role === s.role)?.contextLimit
      const prev = before.get(s.name)
      if (limit === undefined || prev === undefined || s.contextTokens === undefined) continue
      if (prev >= limit * 0.85 && s.contextTokens < prev * 0.7) {
        ctx.events
          .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', ref: s.name, text: `已自动压缩 ${s.name} 的上下文（${prev.toLocaleString('en-US')} → ${s.contextTokens.toLocaleString('en-US')} tokens，上限 ${limit.toLocaleString('en-US')}）` })
          .catch((e: unknown) => console.error('[context] 写入压缩事件失败：', errMsg(e)))
      }
    }
  }

  /** 会话的 env profile 是否官方（没有指向第三方 base URL）；解析不了时按名字判断。 */
  private isOfficialProfile(ctx: ProjectContext, role: string): boolean {
    const name = ctx.cfg.sessions.find((x) => x.role === role)?.envProfile
    if (!name) return true
    try {
      const p = resolveProfile(name)
      if (p) return p.set['ANTHROPIC_BASE_URL'] === undefined
    } catch {
      // 缺少 secret 等：退回按名字判断
    }
    return name === 'claude-official'
  }

  /** 真实模型与配置不符：写一条事件（同一会话、同一真实模型只写一次）。 */
  private checkModelMismatch(ctx: ProjectContext): void {
    for (const s of ctx.sessions.list()) {
      const actual = s.actualModel
      if (!actual || matchesConfiguredModel(s.model, actual)) {
        this.modelMismatchReported.delete(s.name)
        continue
      }
      if (this.modelMismatchReported.get(s.name) === actual) continue
      this.modelMismatchReported.set(s.name, actual)
      ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_env_mismatch', ref: s.name, text: `会话 ${s.name} 实际使用的模型（${actual}）与配置（${s.model}）不一致，可能是环境变量覆盖或 profile 错误` })
        .catch((e: unknown) => console.error('[context] 写入模型不一致事件失败：', errMsg(e)))
    }
  }

  /** 立即刷新一轮（测试 / 手动触发）。 */
  async refreshContext(): Promise<void> {
    if (this.checkingContext) return
    this.checkingContext = true
    try {
      const windows = { ...DEFAULT_CONTEXT_WINDOWS, ...this.deps.settings.contextWindow }
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        const before = new Map(ctx.sessions.list().map((s) => [s.name, s.contextTokens]))
        await new ContextMonitor({
          sessions: () => ctx.sessions.list(),
          read: this.contextReader,
          windows,
          officialProfile: (s) => this.isOfficialProfile(ctx, s.role),
          configuredLimit: (s) => ctx.cfg.sessions.find((x) => x.role === s.role)?.contextLimit,
          set: (name, info) => ctx.sessions.setContext(name, info)
        }).tick()
        this.checkModelMismatch(ctx)
        this.noteCompactions(ctx, before)
      }
    } catch (e) {
      console.error('[context] 刷新 context 占用失败：', errMsg(e))
    } finally {
      this.checkingContext = false
    }
  }

  // ---- 系统过载与长时间运行的命令（TK-75） ----

  private systemLoad: SystemLoadInfo | undefined

  /** 系统过载状态变化时推送给所有窗口（界面顶部提示）。 */
  private setSystemLoad(info: SystemLoadInfo | undefined): void {
    if (JSON.stringify(info) === JSON.stringify(this.systemLoad)) return
    this.systemLoad = info
    this.deps.host.broadcast(IPC_PUSH.systemLoad, info ?? null)
  }

  /** 子进程创建统计；reset 时返回后清零。 */
  async getExecStats(reset = false): Promise<ExecStatsView> {
    const snap = execSnapshot()
    if (reset) resetExecStats()
    return snap
  }

  async getSystemLoad(): Promise<SystemLoadInfo | null> {
    return this.systemLoad ?? null
  }

  /**
   * 终止会话下一个长时间运行的命令（用户在左栏点【终止】）：确认后对该命令的进程组发 SIGTERM（与会话共用进程组时只终止该命令的进程树，
   * 不会连会话一起杀掉），10 秒后仍在运行再 SIGKILL，并给会话注入通知。只允许终止该会话的子孙进程；不会自动终止。
   */
  async killCommand(windowId: WindowId, role: string, pid: number): Promise<{ ok: boolean; detail?: string }> {
    const ctx = this.requireBound(windowId)
    const rt = ctx.sessions.list().find((s) => s.role === role)
    if (!rt || rt.pid === undefined) throw new Error(`会话 ${role} 没有运行中的进程`)
    const cmd = rt.longRunning?.find((c) => c.pid === pid)
    if (!cmd) throw new Error('该命令已经不在运行（或不再是长时间运行的命令）')
    const ok = await this.deps.host.confirm(windowId, {
      message: `终止 ${rt.name} 下的命令 ${cmd.summary}？`,
      detail: `已运行 ${cmd.minutes} 分钟（CPU ${cmd.cpu}%）。\n${cmd.command}\n\n将发送 SIGTERM，10 秒后仍在运行则 SIGKILL，并通知该会话。`,
      confirmLabel: '终止'
    })
    if (!ok) return { ok: false, detail: '已取消' }
    const procs = await (this.deps.proc?.scan ?? scanProcesses)()
    const plan = killPlan(procs, rt.pid, pid, procs.find((x) => x.pid === process.pid)?.pgid ?? 0)
    if (plan.kind === 'refuse') throw new Error(`无法终止：${plan.reason}`)
    const send = this.deps.proc?.kill ?? ((p: number, s: NodeJS.Signals) => void process.kill(p, s))
    const signal = (sig: NodeJS.Signals): void => {
      const targets = plan.kind === 'group' ? [-plan.pgid] : plan.pids
      for (const t of targets) {
        try {
          send(t, sig)
        } catch {
          // 进程已退出
        }
      }
    }
    const alive = (): boolean => {
      const targets = plan.kind === 'group' ? [-plan.pgid] : plan.pids
      return targets.some((t) => {
        try {
          send(t, 0 as unknown as NodeJS.Signals)
          return true
        } catch {
          return false
        }
      })
    }
    signal('SIGTERM')
    const timer = setTimeout(() => {
      if (alive()) signal('SIGKILL')
    }, this.deps.proc?.killGraceMs ?? 10_000)
    timer.unref?.()
    this.injectorFor(ctx, rt.name).enqueueOnce(`cmd-killed:${pid}`, `[flagship-event] 你在后台运行的命令 ${cmd.summary} 已被用户终止（运行 ${cmd.minutes} 分钟）`)
    await ctx.events.append({ actor: USER, kind: 'session_status', ref: rt.name, text: `已终止 ${rt.name} 下的命令 ${cmd.summary}（运行 ${cmd.minutes} 分钟）` }).catch(() => undefined)
    return { ok: true }
  }

  // ---- 会话异常巡检（TK-36）与任务状态一致性（TK-49） ----

  private requireContext(slug: string): ProjectContext {
    const ctx = this.contexts.get(slug)
    if (!ctx) throw new Error(`项目 ${slug} 未加载`)
    return ctx
  }

  /** 任务分支上、主工作分支没有的最新提交时间（毫秒）；没有自己的提交或分支不存在返回 undefined（TK-146）。 */
  private async branchCommitAt(slug: string, branch: string): Promise<number | undefined> {
    const ctx = this.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.deps.update?.git ?? defaultGit
    try {
      const out = (await git(ctx.cfg.repoPath, ['log', '-1', '--format=%ct', `${ctx.cfg.mainBranch}..${branch}`])).trim()
      const sec = Number(out)
      return out !== '' && Number.isFinite(sec) ? sec * 1000 : undefined
    } catch {
      return undefined
    }
  }

  /** 分支是否已是项目主工作分支的祖先；分支不存在（或其他 git 错误）返回 undefined。 */
  private async branchMerged(slug: string, branch: string): Promise<boolean | undefined> {
    const ctx = this.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.deps.update?.git ?? defaultGit
    try {
      await git(ctx.cfg.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    } catch {
      return undefined // 分支已不存在：无法判断
    }
    try {
      await git(ctx.cfg.repoPath, ['merge-base', '--is-ancestor', branch, ctx.cfg.mainBranch])
      return true
    } catch (e) {
      // 退出码 1 = 不是祖先；其他（如主工作分支不存在）无法判断
      return (e as { code?: unknown }).code === 1 ? false : undefined
    }
  }

  /** 开始定期巡检（只告警，不自动重启、不修改任何东西）。 */
  /** 每 5 分钟把按来源的子进程创建次数写进日志（debug 级，不弹界面），并清零重新统计（TK-81）。 */
  startExecStatsLog(): void {
    this.execLogTimer ??= setInterval(() => {
      const snap = takeLogWindow()
      if (snap.total > 0) console.debug(`[exec] ${formatExecStats(snap)}`)
    }, EXEC_LOG_MS)
  }

  startWatchdog(): void {
    const sec = { ...DEFAULT_WATCHDOG, ...this.deps.settings.watchdog }.intervalSec
    this.watchdogTimer ??= setInterval(() => void this.runWatchdog(), sec * 1000)
  }

  /** 立即巡检一轮（测试 / 手动触发）。 */
  async runWatchdog(): Promise<void> {
    try {
      await this.watchdog.tick()
    } catch (e) {
      console.error('[巡检] 巡检失败：', errMsg(e))
    }
  }

  /** 巡检发现的问题：写 error 事件（ref 为出问题的会话，TK-8 的 notifier 据此发系统通知）。 */
  private reportWatchdog(r: { slug: string; session: string; label: string; detail: string }): void {
    const ctx = this.contexts.get(r.slug)
    if (!ctx) return
    ctx.events
      .append({ actor: APP_EVENT_ACTOR, kind: 'error', ref: r.session, text: `${WATCHDOG_PREFIX}${r.label}：${r.detail}` })
      .catch((e: unknown) => console.error('[巡检] 写入告警事件失败：', errMsg(e)))
  }

  // ---- task-manager 例行走查（TK-33） ----

  /** 开始定期检查是否该让 task-manager 走查未完成任务。 */
  startTaskReviews(): void {
    // 发布判定：与 Git 段刷新同频（约 15 秒），只检查 merged 任务，开销小。
    this.releasedTimer ??= setInterval(() => void this.checkReleased(), 15_000)
    this.reviewTimer ??= setInterval(() => {
      void this.checkTaskReviews()
      void this.checkSchedules()
      void this.checkDispatch()
      void this.checkAutoFetch()
      void this.checkHibernate()
    }, REVIEW_CHECK_MS)
  }

  /**
   * 执行时段（TK-103）：窗口已结束但仍处于 in_progress 的任务 → 经注入队列让负责人 5 分钟内找安全停点并释放（app 会在下一个窗口再派）；
   * 通知 10 分钟后仍是 in_progress → 写一条告警并通知用户（不强制终止）。review 中的任务不处理（负责人可能正在等合并）。
   * 窗口开始时的派单由 checkDispatch 完成（pendingTasks 会把进入窗口的 todo 纳入待派集合，签名变化立即触发）。
   */
  async checkSchedules(now: number = Date.now()): Promise<void> {
    if (this.checkingSchedules) return
    this.checkingSchedules = true
    try {
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.scheduleOf(ctx, now)
        } catch (e) {
          console.error(`[执行时段] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingSchedules = false
    }
  }

  /** 开始定期检查到期的计划任务（scheduler）；第一次检查就处理 app 关闭期间错过的触发（只补一次）。 */
  startSchedulers(): void {
    if (this.schedulerTimer) return
    this.schedulerTimer = setInterval(() => void this.checkSchedulers(), SCHEDULER_CHECK_MS)
    void this.checkSchedulers()
  }

  /** 检查并触发到期的计划任务；有新任务生成时立即检查派单。 */
  async checkSchedulers(): Promise<void> {
    if (this.checkingSchedulers) return
    this.checkingSchedulers = true
    try {
      let created = false
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        try {
          const fired = await ctx.schedulers.tick()
          if (fired.some((f) => f.result.task)) created = true
        } catch (e) {
          console.error(`[计划任务] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
        }
      }
      if (created) await this.checkDispatch()
    } finally {
      this.checkingSchedulers = false
    }
  }

  // ---- watcher（TK-120）：界面 IPC ----

  listWatchers(windowId: WindowId): Promise<WatcherView[]> {
    return this.requireBound(windowId).watchers.list({ includeArchived: true })
  }

  getWatcher(windowId: WindowId, name: string): Promise<WatcherDetail> {
    return this.requireBound(windowId).watchers.get(name)
  }

  approveWatcher(windowId: WindowId, name: string): Promise<WatcherView> {
    return this.requireBound(windowId).watchers.approve(name, USER)
  }

  revertWatcher(windowId: WindowId, name: string, kind: 'script' | 'instructions', version: string): Promise<WatcherView> {
    return this.requireBound(windowId).watchers.revert(name, USER, kind, version)
  }

  restartWatcher(windowId: WindowId, name: string): Promise<WatcherView> {
    return this.requireBound(windowId).watchers.restart(name, USER)
  }

  /** 用户亲自新建的 watcher 直接视为已批准：创建后立即批准并启动脚本。 */
  async createWatcher(windowId: WindowId, input: WatcherCreateInput): Promise<WatcherView> {
    const ctx = this.requireBound(windowId)
    await ctx.watchers.create(USER, input) // 会话的创建在服务内部已串行进配置队列，这里不能再套 serialConfig（嵌套会死锁）
    return ctx.watchers.approve(input.name, USER)
  }

  updateWatcher(windowId: WindowId, name: string, patch: WatcherUpdateInput): Promise<WatcherView> {
    return this.requireBound(windowId).watchers.update(name, USER, patch)
  }

  archiveWatcher(windowId: WindowId, name: string): Promise<void> {
    return this.requireBound(windowId).watchers.remove(name, USER)
  }

  readWatcherHistory(windowId: WindowId, name: string, kind: 'script' | 'instructions', version: string): Promise<string> {
    return this.requireBound(windowId).watchers.historyText(name, kind, version)
  }

  // ---- 计划任务（scheduler）：界面 IPC ----

  listSchedulers(windowId: WindowId): Promise<Scheduler[]> {
    return this.requireBound(windowId).schedulers.list({ includeArchived: true })
  }

  getScheduler(windowId: WindowId, id: string): Promise<Scheduler> {
    return this.requireBound(windowId).schedulers.get(id)
  }

  setSchedulerEnabled(windowId: WindowId, id: string, enabled: boolean): Promise<Scheduler> {
    return this.requireBound(windowId).schedulers.update(id, USER, { enabled })
  }

  async runSchedulerNow(windowId: WindowId, id: string): Promise<{ taskId?: string; skipped?: string }> {
    const r = await this.requireBound(windowId).schedulers.runNow(id, USER)
    if (r.task) void this.checkDispatch()
    return { taskId: r.task?.id, skipped: r.skipped }
  }

  /** 改名（TK-149）：校验格式 / 唯一 / 不与会话、watcher 重名，由 SchedulerService 负责。 */
  renameScheduler(windowId: WindowId, id: string, name: string): Promise<Scheduler> {
    return this.requireBound(windowId).schedulers.update(id, USER, { name })
  }

  archiveScheduler(windowId: WindowId, id: string): Promise<Scheduler> {
    return this.requireBound(windowId).schedulers.archive(id, USER)
  }

  private async scheduleOf(ctx: ProjectContext, now: number): Promise<void> {
    const slug = ctx.cfg.slug
    const tasks = await ctx.board.listTasks()
    const live = new Set<string>()
    for (const t of tasks) {
      if (!t.schedule || t.status !== 'in_progress' || !t.assignee || inWindow(t.schedule, now)) continue
      const key = `${slug}:${t.id}`
      live.add(key)
      const window = `${formatWindow(t.schedule)}${t.schedule.tz ? ` ${t.schedule.tz}` : ''}`
      const st = this.scheduleState.get(key)
      if (!st) {
        this.scheduleState.set(key, { noticeAt: now, warned: false })
        this.injectorFor(ctx, t.assignee).enqueueOnce(`schedule-end:${t.id}`, scheduleEndMessage(t.id, window))
        ctx.events
          .append({ actor: APP_EVENT_ACTOR, kind: 'task_updated', ref: t.id, text: `${t.id} 的执行时段已结束（${window}），已通知 ${t.assignee} 暂停并释放` })
          .catch((e: unknown) => console.error('[执行时段] 写入事件失败：', errMsg(e)))
      } else if (!st.warned && now - st.noticeAt >= SCHEDULE_GRACE_MS) {
        st.warned = true
        this.reportWatchdog({ slug, session: t.assignee, label: '执行时段已结束仍在执行', detail: `${t.id} 的执行时段（${window}）已结束超过 ${Math.round(SCHEDULE_GRACE_MS / 60_000)} 分钟，${t.assignee} 仍未释放任务；不会强制终止，请查看` })
      }
    }
    // 已释放 / 完成 / 又进入窗口的任务：清除记录（下个窗口结束时重新通知）。
    for (const key of [...this.scheduleState.keys()]) if (key.startsWith(`${slug}:`) && !live.has(key)) this.scheduleState.delete(key)
  }

  /**
   * 调度（TK-58）：存在闲置 worker 且有待认领任务时，向 task-manager 注入调度事件，由它按选卡提示词派单。
   * 状态（闲置名单 + 待认领集合）变化时立即注入（新任务、worker 变闲置、任务被打回 / 取消 / 解除指定都会改变它），
   * 不变则每 10 分钟兜底一次；task-manager 忙时排队，排队中的同类事件不重复。
   */
  async checkDispatch(now: number = Date.now()): Promise<void> {
    if (this.checkingDispatch) return
    this.checkingDispatch = true
    try {
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.dispatchOf(ctx, now)
        } catch (e) {
          console.error(`[调度] 项目 ${ctx.cfg.slug} 触发调度失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingDispatch = false
    }
  }

  private async dispatchOf(ctx: ProjectContext, now: number): Promise<void> {
    const name = ctx.sessionNames['task-manager']
    if (!name) return
    const tasks = await ctx.board.listTasks()
    const workers = ctx.cfg.sessions.filter(isWorker).map((s) => ({ name: ctx.sessionNames[s.role], taskFilter: s.taskFilter }))
    const idle = idleWorkers(workers, ctx.sessions.list(), tasks, this.autoRestartStale())
    const todos = pendingTasks(tasks, now)
    const signature = dispatchSignature(idle, todos)
    const last = this.dispatchState.get(ctx.cfg.slug)
    if (!shouldDispatch({ now, signature, last, idleCount: idle.length, todoCount: todos.length })) {
      // 没有可派的条件：清掉记录，之后条件再次出现时立即触发。
      if (idle.length === 0 || todos.length === 0) this.dispatchState.delete(ctx.cfg.slug)
      return
    }
    this.dispatchState.set(ctx.cfg.slug, { signature, at: now })
    // 派单通知前先唤醒休眠的 worker（它们算闲置，TK-125）
    for (const w of idle) this.wakeSession(ctx, w.name)
    this.injectorFor(ctx, name).enqueueOnce('dispatch', dispatchMessage(idle, todos))
  }

  /**
   * 对正在使用的项目：到了走查间隔、期间看板有任务变化、且存在未完成任务时，
   * 向 task-manager 注入走查事件（它忙碌时排队到空闲再发），并在时间线记一条 task_review 事件。
   */
  async checkTaskReviews(now: number = Date.now()): Promise<void> {
    if (this.checkingReviews) return
    this.checkingReviews = true
    try {
      const intervalMin = this.deps.settings.taskReviewIntervalMin ?? DEFAULT_TASK_REVIEW_INTERVAL_MIN
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.reviewTasksOf(ctx, now, intervalMin)
        } catch (e) {
          console.error(`[走查] 项目 ${ctx.cfg.slug} 触发走查失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingReviews = false
    }
  }

  private async reviewTasksOf(ctx: ProjectContext, now: number, intervalMin: number): Promise<void> {
    // 项目已休眠：例行走查不唤醒任何会话（有新活动时由对应路径唤醒后再走查）
    if (isProjectHibernated(ctx.sessions.list())) return
    const name = ctx.sessionNames['task-manager']
    const events = await ctx.events.list()
    const lastSeq = events.at(-1)?.seq ?? 0
    const state = this.reviewState.get(ctx.cfg.slug)
    if (!state) {
      // 第一次看到该项目：从现在开始计时与计数，不为历史变化触发走查。
      this.reviewState.set(ctx.cfg.slug, { at: now, seq: lastSeq })
      return
    }
    if (!name) return
    const changes = countTaskChanges(events, state.seq)
    const unfinished = countUnfinished(await ctx.board.listTasks())
    if (!shouldReview({ now, lastAt: state.at, intervalMin, changes, unfinished, hasTaskManager: true })) return
    this.reviewState.set(ctx.cfg.slug, { at: now, seq: lastSeq })
    this.injectorFor(ctx, name).enqueueOnce('task-review', reviewMessage(changes))
    await ctx.events.append({
      actor: APP_EVENT_ACTOR,
      kind: 'task_review',
      ref: name,
      text: `已向 ${name} 发送例行走查（上次走查后看板有 ${changes} 处变化，${unfinished} 个未完成任务）`
    })
  }

  // ---- 项目空闲自动休眠（TK-133） ----

  /** 每分钟检查：全部"没活"条件连续满足 idleMin 分钟 → 停止所有空闲会话并标记休眠（唤醒走既有路径）。 */
  async checkHibernate(now: number = Date.now()): Promise<void> {
    if (this.checkingHibernate) return
    this.checkingHibernate = true
    try {
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.hibernateIfIdle(ctx, now)
        } catch (e) {
          console.error(`[休眠] 项目 ${ctx.cfg.slug} 判定失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingHibernate = false
    }
  }

  private async hibernateIfIdle(ctx: ProjectContext, now: number): Promise<void> {
    const slug = ctx.cfg.slug
    if (!hibernateEnabled(ctx.cfg.autoHibernate)) {
      this.hibernateIdleSince.delete(slug)
      return
    }
    const idleMin = hibernateIdleMin(ctx.cfg.autoHibernate)
    const sessions = ctx.sessions.list()
    const own = slug === this.selfProject
    const busyOperations: string[] = []
    if (own && this.releaser.state.phase === 'releasing') busyOperations.push('正在发布')
    if (own && this.updater.state.phase === 'building') busyOperations.push('正在构建自动更新')
    if (ctx.login.view.profiles.length > 0 || ctx.login.authRequired.size > 0) busyOperations.push('登录流程进行中')
    if (ctx.sessions.list().some((r) => r.status === 'starting')) busyOperations.push('会话启动 / worktree 初始化中')
    const discussions = await ctx.board.listDiscussions('answered')
    const blockers = hibernateBlockers({
      now,
      idleMin,
      tasks: await ctx.board.listTasks(),
      sessions,
      pendingInjection: ctx.bridge.pending > 0 || [...ctx.injectors.values()].some((i) => i.pending > 0),
      lastUserInputAt: (name) => this.ptyHub.lastUserInputAt(name),
      interventionActive: (name) => this.interventions.isActive(name),
      busyOperations,
      answeredDiscussions: discussions.length
    })
    if (blockers.length > 0) {
      this.hibernateIdleSince.delete(slug)
      return
    }
    const since = this.hibernateIdleSince.get(slug) ?? now
    this.hibernateIdleSince.set(slug, since)
    if (now - since < idleMin * 60_000) return
    let n = 0
    for (const s of sessions) {
      if (s.status !== 'idle') continue
      if (await ctx.sessions.hibernate(s.role, '项目空闲自动休眠')) n++
    }
    this.hibernateIdleSince.delete(slug)
    if (n > 0) {
      await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `项目空闲 ${idleMin} 分钟，已休眠 ${n} 个会话，有新消息时自动唤醒` })
    }
  }

  // ---- 待发布 / 已发布判定（TK-67） ----

  /**
   * 对设置了发布分支的正在使用的项目：merged 任务的合并提交已进入发布分支时改为 released（批量、一条事件）。
   * 发布分支引用变化（fetch、release.sh 之后）也会立即调用。
   */
  async checkReleased(): Promise<void> {
    if (this.checkingReleased) return
    this.checkingReleased = true
    try {
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        const releaseBranch = effectiveReleaseBranch(ctx.cfg)
        if (!releaseBranch) continue
        try {
          await checkReleases({ repo: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch, releaseBranch, tasks: await ctx.board.listTasks(), board: ctx.board, deps: this.gitDeps() })
        } catch (e) {
          console.error(`[发布判定] 项目 ${ctx.cfg.slug} 失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingReleased = false
    }
  }

  /** 手动把"无法判定合并提交"的 merged 任务标为已完成（released）。 */
  async markTaskReleased(windowId: WindowId, taskId: string): Promise<void> {
    const ctx = this.requireBound(windowId)
    const releaseBranch = effectiveReleaseBranch(ctx.cfg)
    if (!releaseBranch) throw new Error('项目没有设置发布分支')
    const task = await ctx.board.getTask(taskId)
    if (task.status !== 'merged' || !task.mergeUnknown) throw new Error(`任务 ${taskId} 不是"无法判定合并提交"的已合并任务，不能手动标为已完成`)
    await ctx.board.markReleased([taskId], USER, releaseBranch, '手动标记')
  }

  /** 用户在任务详情里修改执行时段 / notBefore（TK-106）：不受角色限制；校验与写进展 / 事件由 BoardStore 负责。 */
  async updateTaskTiming(windowId: WindowId, taskId: string, patch: TaskTimingPatch): Promise<void> {
    const ctx = this.requireBound(windowId)
    await ctx.board.updateTask(taskId, USER, {
      ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
      ...(patch.notBefore !== undefined ? { notBefore: patch.notBefore ?? '' } : {})
    })
  }

  /**
   * 用户在任务详情留言（TK-130）：按任务当前状态路由。
   * claimed / in_progress / rejected 且有负责人 → 立即注入给负责人（休眠由注入队列唤醒）；
   * todo（含已暂停）→ 只记录，认领时在 task_claim 的返回里提示；review 及之后 → 拒绝（留言已关闭）。
   */
  async addTaskComment(windowId: WindowId, taskId: string, body: string): Promise<void> {
    const ctx = this.requireBound(windowId)
    const task = await ctx.board.getTask(taskId)
    const target = task.assignee && (task.status === 'claimed' || task.status === 'in_progress' || task.status === 'rejected') ? task.assignee : undefined
    const { comment } = await ctx.board.addComment(taskId, USER, body, { delivery: target ? deliveredTo(target) : DELIVERY_PENDING })
    if (target) this.injectorFor(ctx, target).enqueueOnce(`task-comment:${taskId}:${comment.n}`, userCommentMessage(taskId, comment))
  }

  // ---- Git 状态段（TK-66，只读；唯一会写的是 fetch 更新远端跟踪引用） ----

  private gitDeps(): GitDeps | undefined {
    return this.deps.gitDeps
  }

  /** 当前项目的 Git 快照：各会话 worktree、主工作分支与远端、与 git 主分支的差异。 */
  async getGitSnapshot(windowId: WindowId): Promise<GitSnapshot> {
    const ctx = this.requireBound(windowId)
    const sessions = ctx.cfg.sessions
      .filter((s) => s.cwd === 'worktree' || s.cwd === 'integration')
      .map((s) => ({
        session: ctx.sessionNames[s.role] ?? s.role,
        role: s.role,
        cwdKind: s.cwd as 'worktree' | 'integration',
        cwd: ctx.sessions.list().find((r) => r.role === s.role)?.cwd ?? ''
      }))
    return snapshotProject({ repoPath: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch, releaseBranch: ctx.cfg.releaseBranch, sessions, cacheMs: GIT_CACHE_MS }, this.gitDeps())
  }

  async listRepoBranches(repoPath: string): Promise<string[]> {
    return listBranches(repoPath, this.gitDeps())
  }

  /** dir 必须是项目仓库、或某个会话 worktree（含其子目录）。 */
  private gitDirOf(ctx: ProjectContext, dir: string | null): string {
    if (dir === null) return ctx.cfg.repoPath
    const allowed = [ctx.cfg.repoPath, ...ctx.sessions.list().map((r) => r.cwd).filter((p) => p !== '')]
    const resolved = path.resolve(dir)
    if (!allowed.some((a) => resolved === path.resolve(a) || !path.relative(path.resolve(a), resolved).startsWith('..'))) throw new Error(`目录不属于当前项目：${dir}`)
    return resolved
  }

  async compareGitBranches(windowId: WindowId, dir: string | null, a: string, b: string): Promise<BranchCompare> {
    const ctx = this.requireBound(windowId)
    return compareBranches(this.gitDirOf(ctx, dir), a, b, this.gitDeps())
  }

  /** `git fetch --prune`：只更新远端跟踪引用。 */
  async gitFetch(windowId: WindowId): Promise<void> {
    const ctx = this.requireBound(windowId)
    await fetchRemote(ctx.cfg.repoPath, 'origin', this.gitDeps())
    void this.checkReleased()
  }

  /** 设置 gitAutoFetchMin > 0 时，对正在使用的项目按间隔自动 fetch；失败只记日志。 */
  async checkAutoFetch(now: number = Date.now()): Promise<void> {
    const min = this.deps.settings.gitAutoFetchMin ?? 0
    if (min <= 0) return
    for (const ctx of this.contexts.values()) {
      if (!ctx.activated) continue
      const last = this.lastAutoFetch.get(ctx.cfg.slug)
      if (last !== undefined && now - last < min * 60_000) continue
      this.lastAutoFetch.set(ctx.cfg.slug, now)
      try {
        await fetchRemote(ctx.cfg.repoPath, 'origin', this.gitDeps())
        void this.checkReleased()
      } catch (e) {
        console.error(`[Git] 项目 ${ctx.cfg.slug} 自动 fetch 失败：`, errMsg(e))
      }
    }
  }

  // ---- 用户输入丢失检测与重发（TK-31） ----

  /** 开始定期检查"用户输入长时间没被转发"。 */
  startUndeliveredChecks(): void {
    this.undeliveredTimer ??= setInterval(() => void this.checkUndelivered(), UNDELIVERED_CHECK_MS)
  }

  /**
   * 正在使用的项目里，user_input 超过 2 分钟没有关联的 routed（原始发送或重发之后）时，
   * 写一条带 inputSeq 的 error 事件：界面据此把消息气泡标为"未送达"。每次发送只告警一次。
   */
  async checkUndelivered(now: number = Date.now()): Promise<void> {
    if (this.checkingUndelivered) return
    this.checkingUndelivered = true
    try {
      for (const ctx of this.contexts.values()) {
        if (!ctx.activated) continue
        try {
          for (const e of findUndelivered(await ctx.events.list(), now)) {
            await ctx.events.append({
              actor: APP_EVENT_ACTOR,
              kind: 'error',
              inputSeq: e.seq,
              text: `用户输入 #${e.seq} 超过 ${UNDELIVERED_MS / 60_000} 分钟没有被转发（triage 可能没有处理），可在消息气泡上点"重新发送"`
            })
          }
        } catch (e) {
          console.error(`[投递] 检查项目 ${ctx.cfg.slug} 的未送达输入失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingUndelivered = false
    }
  }

  /** 重新发送一条没有被转发的用户输入：沿用原编号再次注入 triage；已有转发记录的不允许重发。 */
  async resendInput(windowId: WindowId, inputSeq: number): Promise<void> {
    const ctx = this.requireBound(windowId)
    const events = await ctx.events.list()
    const input = events.find((e) => e.seq === inputSeq && e.kind === 'user_input')
    if (!input) throw new Error(`找不到用户输入 #${inputSeq}`)
    if (buildRouting(events).routes.has(inputSeq)) throw new Error(`用户输入 #${inputSeq} 已被转发，不能重发`)
    if (movedInputs(events).has(inputSeq)) throw new Error(`用户输入 #${inputSeq} 已移到其他项目，不能重发`)
    await ctx.events.append({ actor: USER, kind: 'input_resent', inputSeq, text: `重新发送用户输入 #${inputSeq}` })
    // 沿用发送时保存的收件人与调整对象（含回复并入的收件人）；旧事件没有 mentions 时重新解析
    const parsed = input.mentions === undefined ? await this.mentionTargetsOf(ctx, input.text) : undefined
    ctx.bridge.userInput(withReplyPrefix(input.text, input.replyTo), input.seq, input.mentions ?? parsed?.recipients ?? [], input.attachments, input.projectConfirmed === true, input.configTargets ?? parsed?.configTargets ?? [])
  }

  // ---- worker 配置：新增 / 修改 / 删除（C3） ----

  private serialConfig<T>(ctx: ProjectContext, fn: () => Promise<T>): Promise<T> {
    const run = ctx.configChain.then(fn, fn)
    ctx.configChain = run.catch(() => undefined)
    return run
  }

  /** 配置变化后：同步上下文里的配置与会话名单、重写全部角色提示词、通知本项目窗口。 */
  private async applyConfig(ctx: ProjectContext, cfg: ProjectConfig): Promise<void> {
    ctx.cfg = cfg
    ctx.sessionNames = sessionNamesOf(this.deps.paths, cfg)
    await writePromptFiles(
      ctx.dir,
      cfg.sessions.map((s) => s.role),
      this.promptVarsOf(cfg)
    )
    this.pushProject(cfg.slug, IPC_PUSH.projectChanged, cfg)
  }

  /** agent worktree 的分支名按 dev / 正式版区分（I4），与 createProject / SessionManager 一致。 */
  private worktreeBranchOpts(slug: string): { worktreeBranch: (role: string) => string } {
    return { worktreeBranch: (role) => this.deps.paths.worktreeBranch(slug, role) }
  }

  private gitOps(): { resolveSessionCwd: typeof realResolveSessionCwd; ensureWorktree: typeof realEnsureWorktree } {
    return this.deps.session?.git ?? { resolveSessionCwd: realResolveSessionCwd, ensureWorktree: realEnsureWorktree }
  }

  /** 校验会话的 contextLimit：不低于 100k，不超过该会话模型的窗口（TK-92 的推断）。 */
  private checkContextLimit(limit: number | undefined, model: string, envProfile: string): void {
    if (limit === undefined) return
    const windows = { ...DEFAULT_CONTEXT_WINDOWS, ...this.deps.settings.contextWindow }
    let official = true
    try {
      const p = resolveProfile(envProfile)
      if (p) official = p.set['ANTHROPIC_BASE_URL'] === undefined
    } catch {
      official = envProfile === 'claude-official'
    }
    const problem = contextLimitProblem(limit, resolveContextLimit({ configured: model, officialProfile: official }, windows).limit)
    if (problem) throw new Error(problem)
  }

  private checkModelAndProfile(patch: { model?: string; envProfile?: string }): void {
    if (patch.envProfile !== undefined && !isKnownProfile(patch.envProfile)) {
      throw new Error(`未知的 env profile：${patch.envProfile}`)
    }
    if (patch.model !== undefined && patch.model.trim() === '') throw new Error('模型名不能为空')
  }

  /** 新增 worker：名字缺省时分配下一个 worker-N；写配置、刷新提示词、创建 worktree 并启动会话。 */
  async addWorker(
    windowId: WindowId,
    input: { model: string; envProfile: string; name?: string; taskFilter?: string; contextLimit?: number }
  ): Promise<{ role: string }> {
    const ctx = this.requireBound(windowId)
    this.checkModelAndProfile(input)
    this.checkContextLimit(input.contextLimit, input.model, input.envProfile)
    return this.serialConfig(ctx, async () => {
      const roles = ctx.cfg.sessions.map((s) => s.role)
      const name = input.name?.trim()
      if (name) {
        const problem = validateWorkerName(name, roles)
        if (problem) throw new Error(`worker 名字不合法：${problem}`)
      }
      const role = name || nextWorkerRole(roles)
      const filter = input.taskFilter?.trim()
      const session: SessionConfig = {
        role,
        model: input.model,
        cwd: 'worktree',
        envProfile: input.envProfile,
        kind: 'worker',
        ...(filter ? { taskFilter: filter } : {}),
        ...(input.contextLimit !== undefined ? { contextLimit: input.contextLimit } : {})
      }
      await this.addSessionConfig(ctx, session)
      return { role }
    })
  }

  /** 新增一个带 worktree 的会话（worker / watcher 共用）：先渲染提示词并准备 worktree，失败时不改任何配置；调用方须已在 serialConfig 内。 */
  private async addSessionConfig(ctx: ProjectContext, session: SessionConfig): Promise<void> {
    const role = session.role
    const next: ProjectConfig = { ...ctx.cfg, sessions: [...ctx.cfg.sessions, session] }
    // 先渲染一遍提示词并准备 worktree：失败时不改任何配置。
    const vars = this.promptVarsOf(next)
    for (const s of next.sessions) renderPrompt(s.role, vars)
    const git = this.gitOps()
    const resolved = await git.resolveSessionCwd(next, session, this.worktreeBranchOpts(next.slug))
    // 新建 worktree 后执行项目配置的初始化钩子；失败不阻止新增，结果在会话建好后记录。
    const ensured = await this.setup.ensure(git, next, session, resolved)
    await (this.deps.session?.ensureTrusted ?? ((d: string) => realEnsureTrusted(d)))(resolved.dir)
    const saved = await this.store.update(ctx.cfg.slug, (cfg) => {
      if (cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 已存在`)
      return { ...cfg, sessions: [...cfg.sessions, session] }
    })
    ctx.sessions.addSession(session)
    if (ensured.setup) await ctx.sessions.reportSetup(role, ensured.setup)
    await this.applyConfig(ctx, saved)
    // 启动失败（如 claude 异常）体现在会话状态上，不回滚配置：用户可在界面重启或删除。
    await ctx.sessions.start(role)
  }

  /** 手动重新运行 worktree 初始化（对已存在的 worktree 执行同一命令；会话忙时也允许）。失败以结果返回，不抛出。 */
  async rerunWorktreeSetup(windowId: WindowId, role: string): Promise<{ ok: boolean; error?: string }> {
    const ctx = this.requireBound(windowId)
    const r = await ctx.sessions.rerunSetup(role)
    return r.ok ? { ok: true } : { ok: false, error: r.error }
  }

  /** 修改项目的非破坏性设置：名称、目标、worktree 初始化命令（null 清除）。只影响之后新建的 worktree。 */
  async updateProjectSettings(
    windowId: WindowId,
    patch: { name?: string; goal?: string; releaseBranch?: string | null; icon?: ProjectIcon | null; themeColor?: string | null; keywords?: string[] | null; worktreeSetup?: WorktreeSetup | null; extraPrompts?: ExtraPrompts | null; autoHibernate?: AutoHibernate | null }
  ): Promise<ProjectConfig> {
    const ctx = this.requireBound(windowId)
    return this.serialConfig(ctx, async () => {
      const saved = await this.store.update(ctx.cfg.slug, (cfg) => {
        const next: ProjectConfig = { ...cfg }
        if (patch.name !== undefined) next.name = patch.name
        if (patch.goal !== undefined) next.goal = patch.goal
        if (patch.icon === null) delete next.icon
        else if (patch.icon !== undefined) next.icon = patch.icon
        if (patch.keywords !== undefined) {
          const keywords = patch.keywords === null ? [] : normalizeKeywords(patch.keywords)
          if (keywords.length > 0) next.keywords = keywords
          else delete next.keywords
        }
        if (patch.themeColor === null) delete next.themeColor
        else if (patch.themeColor !== undefined) next.themeColor = patch.themeColor
        if (patch.releaseBranch === null || patch.releaseBranch === '') delete next.releaseBranch
        else if (patch.releaseBranch !== undefined) next.releaseBranch = patch.releaseBranch
        if (patch.worktreeSetup === null) delete next.worktreeSetup
        else if (patch.worktreeSetup !== undefined) next.worktreeSetup = patch.worktreeSetup
        if (patch.extraPrompts !== undefined) {
          const normalized = normalizeExtraPrompts(patch.extraPrompts)
          if (normalized) next.extraPrompts = normalized
          else delete next.extraPrompts
        }
        if (patch.autoHibernate === null) delete next.autoHibernate
        else if (patch.autoHibernate !== undefined) next.autoHibernate = patch.autoHibernate
        return next
      })
      ctx.sessions.setProjectSettings(saved)
      await this.applyConfig(ctx, saved)
      return saved
    })
  }

  /** 修改会话的模型 / env profile / 取任务过滤；运行中的会话需重启后生效（running 告知界面）。名字不可改。 */
  async updateSession(windowId: WindowId, role: string, patch: SessionPatch): Promise<{ running: boolean }> {
    const ctx = this.requireBound(windowId)
    this.checkModelAndProfile(patch)
    return this.serialConfig(ctx, async () => {
      const target = ctx.cfg.sessions.find((s) => s.role === role)
      if (!target) throw new Error(`角色 ${role} 不属于当前项目`)
      if (patch.taskFilter !== undefined && !isWorker(target)) throw new Error(`只有 worker 可以设置取任务过滤，${role} 不是 worker`)
      // 上限按修改后的模型 / profile 校验（只改模型也要保证已有上限不超过新模型的窗口）。
      const nextCfg = applySessionPatch(target, patch)
      this.checkContextLimit(nextCfg.contextLimit, nextCfg.model, nextCfg.envProfile)
      const saved = await this.store.update(ctx.cfg.slug, (cfg) => ({
        ...cfg,
        sessions: cfg.sessions.map((s) => (s.role === role ? applySessionPatch(s, patch) : s))
      }))
      ctx.sessions.updateSessionConfig(role, patch)
      await this.applyConfig(ctx, saved)
      const rt = ctx.sessions.list().find((r) => r.role === role)
      return { running: rt !== undefined && (ALIVE.has(rt.status) || rt.status === 'starting') }
    })
  }

  /**
   * 删除 worker（仅限 worker，含自定义名）：有未完成任务时拒绝；停止会话并从配置删除。
   * worktree 与分支保留，返回其路径供界面提示。
   */
  async removeWorker(windowId: WindowId, role: string): Promise<{ worktree: string }> {
    const ctx = this.requireBound(windowId)
    return this.serialConfig(ctx, async () => {
      const session = ctx.cfg.sessions.find((s) => s.role === role)
      if (!session) throw new Error(`角色 ${role} 不属于当前项目`)
      if (!isWorker(session)) throw new Error(`只能删除 worker，不能删除 ${role}`)
      const name = ctx.sessionNames[role]
      const blocking = unfinishedTasksOf(await ctx.board.listTasks(), name)
      if (blocking.length > 0) {
        throw new Error(`${name} 还有未完成的任务，无法删除：${blocking.map((t) => `${t.id}（${t.status}）`).join('、')}`)
      }
      return { worktree: await this.dropSession(ctx, session) }
    })
  }

  /** 停止并从配置删除一个会话（worker / watcher 共用），worktree 与分支保留；返回 worktree 路径。调用方须已在 serialConfig 内。 */
  private async dropSession(ctx: ProjectContext, session: SessionConfig): Promise<string> {
    const role = session.role
    const name = ctx.sessionNames[role]
    const worktree = (await this.gitOps().resolveSessionCwd(ctx.cfg, session, this.worktreeBranchOpts(ctx.cfg.slug))).dir
    await ctx.sessions.removeSession(role)
    this.ptyHub.detach(name)
    const saved = await this.store.update(ctx.cfg.slug, (cfg) => ({ ...cfg, sessions: cfg.sessions.filter((s) => s.role !== role) }))
    await this.applyConfig(ctx, saved)
    await rm(promptFilePath(ctx.dir, role), { force: true })
    return worktree
  }

  /** 创建 watcher 会话（TK-120）：带 worktree，kind=watcher；默认模型 sonnet、context 上限 200k（窗口不够时不设上限）。 */
  private createWatcherSession(ctx: ProjectContext, role: string, model?: string): Promise<void> {
    return this.serialConfig(ctx, async () => {
      const envProfile = ctx.cfg.sessions.find((s) => s.role === 'architect')?.envProfile ?? ctx.cfg.sessions[0]?.envProfile ?? 'claude-official'
      const useModel = model?.trim() || 'sonnet'
      let contextLimit: number | undefined = 200_000
      try {
        this.checkContextLimit(contextLimit, useModel, envProfile)
      } catch {
        contextLimit = undefined
      }
      await this.addSessionConfig(ctx, { role, model: useModel, cwd: 'worktree', envProfile, kind: 'watcher', ...(contextLimit === undefined ? {} : { contextLimit }) })
    })
  }

  private removeWatcherSession(ctx: ProjectContext, role: string): Promise<void> {
    return this.serialConfig(ctx, async () => {
      const session = ctx.cfg.sessions.find((s) => s.role === role)
      if (session) await this.dropSession(ctx, session)
    })
  }

  /**
   * 批量重启一个项目的会话：按范围 / 角色挑选，onlyIdle 跳过忙碌的，调用者自己排最后；按会话串行，进度推送给窗口，写一条事件。
   * 调用者（MCP 调用）自己的重启推迟到本次调用返回之后，避免在重启自己时中断执行。
   */
  async restartSessionsOf(
    ctx: ProjectContext,
    opts: { scope?: RestartScope; roles?: string[]; onlyIdle?: boolean; callerRole?: string; actor: string; /** 以新会话重启（不恢复对话历史，TK-129） */ fresh?: boolean }
  ): Promise<RestartReport> {
    const candidates = ctx.sessions.list().map((s) => ({ role: s.role, name: s.name, status: s.status, promptStale: s.promptStale }))
    const { restart, skippedBusy } = planRestart(candidates, opts)
    const deferred = opts.callerRole && restart[restart.length - 1] === opts.callerRole ? opts.callerRole : undefined
    const now = deferred ? restart.slice(0, -1) : restart
    const report: RestartReport = { restarted: [], skippedBusy, failed: [], ...(deferred ? { deferred } : {}) }
    const progress = (p: RestartProgress): void => this.pushProject(ctx.cfg.slug, IPC_PUSH.restartProgress, p)
    progress({ active: now.length > 0, total: now.length, done: 0 })
    for (const [i, role] of now.entries()) {
      progress({ active: true, total: now.length, done: i, current: role })
      try {
        await ctx.sessions.restart(role, { fresh: opts.fresh })
        report.restarted.push(role)
      } catch (e) {
        report.failed.push({ role, error: errMsg(e) })
      }
    }
    progress({ active: false, total: now.length, done: now.length })
    if (deferred) setTimeout(() => void ctx.sessions.restart(deferred, { fresh: opts.fresh }).catch((e: unknown) => console.error(`[重启] 重启调用者 ${deferred} 失败：`, errMsg(e))), 300)
    await ctx.events
      .append({ actor: opts.actor, kind: 'session_restart', text: `批量${opts.fresh ? '以新会话' : ''}重启会话：${describeReport(report)}` })
      .catch((e: unknown) => console.error('[重启] 写入事件失败：', errMsg(e)))
    return report
  }

  // ---- 提示词落后的会话自动重启（TK-65；worker 改为任务边界 TK-107） ----

  /** 自动重启落后会话是否开启（设置 autoRestartStaleSessions，默认开）。 */
  private autoRestartStale(): boolean {
    return this.deps.settings.autoRestartStaleSessions ?? true
  }

  private staleTimer: ReturnType<typeof setInterval> | undefined

  /** 开始定期检查：提示词落后的会话在空闲时自动重启（设置 autoRestartStaleSessions，默认开）。 */
  startStaleRestarts(): void {
    this.staleTimer ??= setInterval(() => void this.runStaleRestarts(), STALE_CHECK_MS)
  }

  /** 立即检查一轮（测试 / 手动触发）：对正在使用的项目各自串行地自动重启至多一个会话。 */
  async runStaleRestarts(): Promise<void> {
    for (const ctx of this.contexts.values()) {
      if (!ctx.activated) continue
      try {
        await ctx.stale.tick()
      } catch (e) {
        console.error(`[自动重启] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
      }
    }
  }

  /** 处理游离会话（同名但不受 app 管理的后台会话）：停止 / 改由 app 管理 / 忽略（TK-70）。 */
  async strayAction(windowId: WindowId, role: string, action: 'stop' | 'adopt' | 'ignore'): Promise<void> {
    const ctx = this.requireBound(windowId)
    if (!ctx.sessions.list().some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
    await ctx.sessions.handleStray(role, action)
  }

  // ---- agent 需要重新登录（TK-63） ----

  /** 用该 profile 的环境探测凭据是否有效；CLI 没有实现探测（测试替身）时视为有效。 */
  private async probeProfile(profile: string): Promise<{ ok: boolean; detail?: string }> {
    const cli = this.cli()
    if (!cli.probe) return { ok: true }
    const resolved = resolveProfile(profile)
    if (!resolved) return { ok: false, detail: `未知的 env profile：${profile}` }
    return cli.probe(resolved)
  }

  async getLoginState(windowId: WindowId): Promise<LoginView> {
    return this.requireBound(windowId).login.view
  }

  /** 界面对登录流程的操作（确认框 / 顶部条的按钮）。 */
  async loginAction(windowId: WindowId, action: LoginAction): Promise<void> {
    await this.requireBound(windowId).login.act(action)
  }

  /** 界面发起的批量重启（左栏项目菜单 / 分组菜单 / 应用菜单）。 */
  async restartSessionsOfWindow(windowId: WindowId, opts: { scope: RestartScope; onlyIdle?: boolean }): Promise<RestartReport> {
    return this.restartSessionsOf(this.requireBound(windowId), { ...opts, actor: USER })
  }

  /** 逐个重启本项目全部会话（用于名单 / 提示词变化后让每个会话读到新提示词）。 */
  async restartAllSessions(windowId: WindowId): Promise<void> {
    const ctx = this.requireBound(windowId)
    const failures: string[] = []
    for (const s of ctx.cfg.sessions) {
      try {
        await ctx.sessions.restart(s.role)
      } catch (e) {
        failures.push(`${s.role}：${errMsg(e)}`)
      }
    }
    if (failures.length > 0) throw new Error(`部分会话重启失败：${failures.join('；')}`)
  }

  // ---- 自更新（A1） ----

  /** 开始定期检查新版本（仅 enabled 时生效）。 */
  startUpdateChecks(): void {
    // 待发布内容（develop 领先 main）的检查不区分打包 / 开发模式。
    void this.releaser.refresh()
    this.releaseTimer ??= setInterval(() => void this.releaser.refresh(), RELEASE_CHECK_MS)

    void this.updater.start().catch((e: unknown) => console.error('[更新] 启动更新检查失败：', errMsg(e)))
  }

  getAppLocation(): AppLocationInfo {
    const loc = this.deps.update?.location
    if (!loc) return { official: true }
    const message = describeLocation(loc)
    return { official: loc.official, ...(message ? { message } : {}), ...(loc.installedPath ? { installedPath: loc.installedPath } : {}) }
  }

  async switchToInstalled(): Promise<void> {
    const path = this.deps.update?.location?.installedPath
    if (!path) throw new Error('没有找到已安装的正式版本')
    if (!this.deps.host.switchTo) throw new Error('当前环境不支持切换')
    this.deps.host.switchTo(path)
  }

  async getUpdateStatus(windowId: WindowId): Promise<UpdateState> {
    return this.bindings.get(windowId) === this.selfProject ? this.updater.state : IDLE_UPDATE
  }

  private async confirmInstall(state: Extract<UpdateState, { phase: 'available' | 'failed' }>): Promise<boolean> {
    const windowId = this.windowsOf(this.selfProject)[0]
    if (windowId === undefined) return false
    return this.deps.host.confirm(windowId, {
      message:
        state.phase === 'available'
          ? `${state.branch} 有 ${state.behind} 个新提交，确认安装新版本？`
          : `重试构建提交 ${state.head.slice(0, 7)}？`,
      detail: '将在仓库目录运行 scripts/install-local.sh 构建并覆盖安装，输出写入数据目录的 logs/ 下；安装完成后需重启 app 生效。',
      confirmLabel: '安装'
    })
  }

  // ---- 一键发布（D-2） ----

  async getReleaseStatus(windowId: WindowId): Promise<ReleaseState> {
    return this.bindings.get(windowId) === this.selfProject ? this.releaser.state : { phase: 'idle' }
  }

  async listUnreleased(windowId: WindowId): Promise<string[]> {
    this.requireSelfWindow(windowId)
    return this.releaser.list()
  }

  async startRelease(windowId: WindowId, level: ReleaseLevel): Promise<ReleaseOutcome> {
    this.requireSelfWindow(windowId)
    return this.releaser.release(level)
  }

  async dismissRelease(windowId: WindowId): Promise<void> {
    this.requireSelfWindow(windowId)
    await this.releaser.dismiss()
  }

  private requireSelfWindow(windowId: WindowId): void {
    if (this.bindings.get(windowId) !== this.selfProject) throw new Error('此窗口不是 app 自身项目，无法发布')
  }

  private async confirmRelease(info: { level: ReleaseLevel; ahead: number; branch: string; releaseBranch: string }): Promise<boolean> {
    const windowId = this.windowsOf(this.selfProject)[0]
    if (windowId === undefined) return false
    return this.deps.host.confirm(windowId, {
      message: `确认发布（${info.level}）？${info.branch} 有 ${info.ahead} 个提交不在 ${info.releaseBranch} 中。`,
      detail: `将运行 scripts/release.sh ${info.level}：从 ${info.releaseBranch} 建发布分支、合并 ${info.branch}、升版本号、运行全部检查，通过后 ${info.releaseBranch} 快进到发布分支并打本地 tag（不 push）。成功后 app 会自动更新；失败时 ${info.releaseBranch} 不会改动。`,
      confirmLabel: '发布'
    })
  }

  /** 发布成功：在 app 自身项目的时间线上记一条 release 事件。 */
  private recordRelease(info: { version: string; level: ReleaseLevel; ahead: number; releaseBranch: string }): void {
    const ctx = this.contexts.get(this.selfProject)
    if (!ctx) return
    ctx.events
      .append({
        actor: APP_EVENT_ACTOR,
        kind: 'release',
        text: `已发布 v${info.version}（${info.level}，合入 ${info.ahead} 个提交），${info.releaseBranch} 已快进；app 随后自动更新`
      })
      .catch((e: unknown) => console.error('[发布] 写入 release 事件失败：', errMsg(e)))
  }

  /**
   * 通知点击：聚焦该项目的窗口并打开详情；项目没有窗口时新建窗口并打开项目，
   * 详情引用先暂存，待窗口里的 renderer 项目就绪后取走（getPendingDetail）。
   */
  async revealProject(slug: string, ref: string): Promise<void> {
    const open = this.windowsOf(slug).find((id) => this.deps.host.exists(id))
    if (open !== undefined) {
      this.deps.host.focus(open)
      this.deps.host.send(open, IPC_PUSH.openDetail, ref)
      return
    }
    const windowId = this.deps.host.createWindow()
    this.pendingDetail.set(windowId, ref)
    try {
      await this.openProject(windowId, slug)
    } catch (e) {
      this.pendingDetail.delete(windowId)
      this.reportAppError(`打开项目 ${slug} 失败：${errMsg(e)}`)
    }
  }

  /** 取走并清除本窗口暂存的详情引用。 */
  async getPendingDetail(windowId: WindowId): Promise<string | null> {
    const ref = this.pendingDetail.get(windowId) ?? null
    this.pendingDetail.delete(windowId)
    return ref
  }

  async installUpdate(windowId: WindowId): Promise<InstallOutcome> {
    if (this.bindings.get(windowId) !== this.selfProject) throw new Error('此窗口不是 app 自身项目，无法安装更新')
    return this.updater.install()
  }

  /** 立即重启；有待切换的新版本时先启动回滚守护。 */
  async relaunchApp(): Promise<void> {
    await this.updater.restartNow()
  }

  async dismissUpdateNotice(): Promise<void> {
    await this.updater.dismissNotice()
  }

  /** 窗口上报是否有未提交输入 / 进行中提交；全部干净时，等待中的自动重启立即执行。 */
  async reportRestartBlocked(windowId: WindowId, blocked: boolean): Promise<void> {
    if (blocked) this.restartBlocked.add(windowId)
    else this.restartBlocked.delete(windowId)
    // 无论是出现还是解除阻塞都重新判定：blocked / countdown / restart 的迁移与窗口提示都由闸门统一处理。
    this.restartGate.evaluate()
    await this.updater.recheck()
  }

  /** 当前重启闸门状态（新开的窗口启动时拉取）。 */
  async getRestartGate(): Promise<GateView> {
    return this.restartGate.view
  }

  // ---- 设置页（D5） ----

  private settingsChain: Promise<unknown> = Promise.resolve()

  private envLocalPath(): string {
    return join(this.deps.paths.dataDir, '.env.local')
  }

  /** 读数据目录下的 .env.local（token 类变量的存放处）；不存在视为空。 */
  private readEnvLocal(): Record<string, string> {
    try {
      return parseEnvLocal(readFileSync(this.envLocalPath(), 'utf8'))
    } catch {
      return {}
    }
  }

  /** profile 名 → 正在使用它的会话（`<项目标识>/<角色>`），遍历磁盘上的全部项目。 */
  private async profileUsage(): Promise<Record<string, string[]>> {
    const usage: Record<string, string[]> = {}
    for (const p of await this.store.list()) {
      for (const s of p.sessions) (usage[s.envProfile] ??= []).push(`${p.slug}/${s.role}`)
    }
    return usage
  }

  async getSettings(): Promise<SettingsView> {
    return {
      settings: structuredClone(this.deps.settings),
      defaults: {
        mcpPort: this.deps.paths.mcpPort,
        selfProject: DEFAULT_SELF_PROJECT,
        releaseBranch: DEFAULT_RELEASE_BRANCH,
        taskReviewIntervalMin: DEFAULT_TASK_REVIEW_INTERVAL_MIN,
        gitAutoFetchMin: 0,
        watchdog: { ...DEFAULT_WATCHDOG },
        terminal: { ...DEFAULT_TERMINAL },
        defaultModel: 'sonnet'
      },
      limits: { terminal: TERMINAL_LIMITS },
      effects: SETTING_EFFECTS,
      dataDir: this.deps.paths.dataDir,
      envLocalPath: this.envLocalPath(),
      envLocalKeys: Object.keys(this.readEnvLocal()).sort(),
      builtinProfiles: Object.keys(BUILTIN_PROFILES),
      profileUsage: await this.profileUsage()
    }
  }

  /**
   * 合并补丁并保存到 settings.json（null = 恢复默认）。整体校验通过才写入；被会话使用中的自定义 profile 不能删除。
   * 保存后就地更新内存里的设置（惰性读取的项立即生效，其余见 SETTING_EFFECTS），并推送给所有窗口。
   */
  updateSettings(patch: SettingsPatch): Promise<SettingsView> {
    const run = async (): Promise<SettingsView> => {
      if (patch.envProfiles !== undefined) {
        const next = patch.envProfiles ?? {}
        const usage = await this.profileUsage()
        for (const name of Object.keys(customProfiles())) {
          if (Object.hasOwn(next, name)) continue
          const users = usage[name] ?? []
          if (users.length > 0) throw new Error(`env profile ${name} 正被会话使用，不能删除：${users.join('、')}`)
        }
      }
      const saved = await saveSettings(this.deps.paths.dataDir, patch)
      const live = this.deps.settings as Record<string, unknown>
      for (const k of Object.keys(live)) delete live[k]
      Object.assign(live, saved)
      configureProfiles({ custom: saved.envProfiles ?? {} })
      const view = await this.getSettings()
      this.deps.host.broadcast(IPC_PUSH.settingsChanged, view)
      void this.sleepGuard.refresh() // 开关 / 阈值可能变了
      return view
    }
    const result = this.settingsChain.then(run, run)
    this.settingsChain = result.catch(() => undefined)
    return result
  }

  listEnvProfiles(): string[] {
    return profileNames()
  }

  // ---- MCP 鉴权（R3） ----

  /**
   * 不依赖窗口：ProjectStore 中存在的任意项目都能解析。项目没有上下文（从未打开，或窗口已关闭后仍被引用）时
   * 按需构建并保留一个不轮询、不推送的上下文，只服务 MCP。
   */
  async resolveMcp(project: string, session: string, token: string): Promise<ToolContext | undefined> {
    let ctx = this.contexts.get(project)
    if (!ctx) {
      try {
        validateSlug(project)
        const cfg = await this.store.get(project)
        if (!cfg) return undefined
        // 并发的另一次解析/打开可能已先建好上下文：以先登记的为准，避免同一项目出现两份。
        ctx = this.contexts.get(project) ?? this.buildContext(cfg)
        this.contexts.set(project, ctx)
      } catch {
        return undefined
      }
    }
    if (!Object.values(ctx.sessionNames).includes(session)) return undefined
    try {
      await ctx.sessions.loadRecords()
    } catch (e) {
      console.error(`[MCP] 读取项目 ${project} 的会话记录失败：`, errMsg(e))
      return undefined
    }
    const expected = ctx.sessions.tokenFor(session)
    if (!expected || !tokenMatches(expected, token)) return undefined
    return {
      project: ctx.cfg,
      session,
      sessionNames: ctx.sessionNames,
      board: ctx.board,
      schedulers: ctx.schedulers,
      watchers: ctx.watchers,
      onSchedulerFired: () => void this.checkDispatch(),
      events: ctx.events,
      sessions: ctx.sessions,
      memory: ctx.memory,
      onMemoryChanged: (role) => void this.refreshPromptOf(ctx, role),
      resolveMergeCommit: () => commitOf(ctx.cfg.repoPath, ctx.cfg.mainBranch, this.gitDeps()),
      autoRestartStale: () => this.autoRestartStale(),
      restartSessions: (o) => this.restartSessionsOf(ctx, { ...o, actor: session }),
      wakeSessions: (roles, waitMs) => this.wakeAndWait(ctx, roles, waitMs),
      projectPeers: () => this.peersOf(ctx),
      moveInput: async (inputSeq, targetSlug) => {
        const windowId = this.windowsOf(ctx.cfg.slug).find((w) => this.deps.host.exists(w))
        if (windowId === undefined) throw new Error('当前项目没有打开的窗口，无法移动')
        await this.moveUserInput(windowId, inputSeq, targetSlug)
        return `用户输入 #${inputSeq} 已移到项目 ${targetSlug}`
      }
    }
  }

  /** 退出时：停止全部项目的轮询、结束全部 attach 进程（不停止 claude 后台会话）。 */
  dispose(): void {
    this.updater.stop()
    this.restartGate.dispose()
    for (const ctx of this.contexts.values()) ctx.login.dispose()
    if (this.undeliveredTimer) clearInterval(this.undeliveredTimer)
    this.undeliveredTimer = undefined
    if (this.releasedTimer) clearInterval(this.releasedTimer)
    this.releasedTimer = undefined
    if (this.reviewTimer) clearInterval(this.reviewTimer)
    this.reviewTimer = undefined
    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.watchdogTimer = undefined
    if (this.staleTimer) clearInterval(this.staleTimer)
    this.staleTimer = undefined
    if (this.schedulerTimer) clearInterval(this.schedulerTimer)
    this.schedulerTimer = undefined
    if (this.attachTimer) clearInterval(this.attachTimer)
    this.attachTimer = undefined
    this.cost.dispose()
    this.sleepGuard.dispose()
    if (this.sleepTimer) clearInterval(this.sleepTimer)
    this.sleepTimer = undefined
    this.agentsPoller?.dispose()
    if (this.execLogTimer) clearInterval(this.execLogTimer)
    this.execLogTimer = undefined
    if (this.contextTimer) clearInterval(this.contextTimer)
    this.contextTimer = undefined
    if (this.releaseTimer) clearInterval(this.releaseTimer)
    this.releaseTimer = undefined
    for (const ctx of this.contexts.values()) this.deactivate(ctx)
    this.ptyHub.dispose()
  }

  /** dispose 之后再等后台还没结束的加锁写入（events 追加等）收尾：测试删除数据目录前必须等它（TK-142）。 */
  async disposeAsync(): Promise<void> {
    this.dispose()
    await whenLocksIdle()
  }
}
