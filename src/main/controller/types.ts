import type { AgentMessageCollector } from '../project/agentMessages'
import type { TimelineLinks } from '../project/timelineLinks'
import type { ArchitectWaits } from '../project/architectWait'
import type { RunLogWriter } from '../runStats/runLog'
import type { RepoDocService } from '../discussionRepo/repoDocService'
import type { ReviewService } from '../review/reviewService'
import type { QuickChangeService } from '../review/quickChangeService'
import type { ArtifactMigrationResult } from '../discussionRepo/artifactMigration'
import type { ArchiveOps } from '../git/projectArchive'
import type { IntegrationLocation } from '../git/integrationDir'
import type { AgentControlService } from '../agentControl/agentControlService'
import type { ArtifactGitDeps } from '../artifacts/artifactGit'
import type { JevFetch } from '../project/jevRouter'
import type { Activity } from '../activity/extract'
import type { Summarize } from '../activity/summarizer'


import type { QuotaUsageProvider } from '../../shared/quotaUsage'
import type { FlagshipEvent, ProjectConfig } from '../../shared/types'
import type { MutexCheckResult } from '../../shared/mutexResources'
import type { ConditionCheckResult } from '../../shared/conditionResources'
import type { AppPaths } from '../paths'
import { PendingInjectionStore } from '../project/pendingInjections'
import type { MergeDeferTracker } from '../project/mergeNotice'
import type { FullTestService } from '../fullTest/fullTestService'
import type { AppMerger } from '../review/appMerger'
import type { BranchPush } from '../project/branchPush'
import type { CheckSetupService } from '../checkSetup/checkSetupService'
import type { SubRepoService } from '../project/subRepoService'
import type { SubRepoRegistry } from '../project/subRepoRegistry'
import type { ResearchService } from '../research/researchService'
import type { MainTasks } from '../review/mainTasks'
import type { DiscussionTaskSync } from '../project/discussionTaskSync'
import type { TaskDiscussionSync } from '../project/taskDiscussionSync'
import { TriageBridge } from '../project/triageBridge'
import type { ClaudeCli } from '../session/claudeCli'
import type { SecretCipher } from '../session/secretStore'
import { WorktreeSetupService } from '../git/worktreeSetup'
import type { PtyProcess } from '../session/ptyHub'
import { SessionManager, type SessionManagerDeps } from '../session/sessionManager'
import type { AppSettings } from '../settings'
import type { TranscriptApiError, TranscriptUsage } from '../session/contextUsage'
import type { QuotaDeps } from '../quota'
import { MemoryStore, type MemorySnapshot } from '../store/memoryStore'
import { SessionInjector } from '../project/taskReview'
import type { GitDeps } from '../git/gitStatus'

import type { AppLocation } from '../update/appLocation'
import type { CodesignRunner } from '../update/signing'
import type { StartupMarks } from '../startupLog'
import type { RestoreScene } from './restoreWatchdog'
import type { GitRunner, SpawnFn, SpawnWatchdog } from '../update/selfUpdate'
import type { WindowRecord } from '../store/appState'
import type { RestartGateDeps } from '../restartGate'
import type { ProcInfo } from '../procScan'
import { LoginFlow } from '../loginFlow'
import { StaleRestarter } from '../staleRestart'
import type { OfflineRecoverer } from '../offlineRecover'
import { BoardStore } from '../store/boardStore'
import { SchedulerService } from '../scheduler/schedulerService'
import { type ScriptProc, type ScriptSpawnRequest } from '../monitor/scriptProc'
import { MonitorService } from '../monitor/monitorService'
import { EventLog } from '../store/eventLog'
import type { IssuesService } from './issues'
import type { SleepBlocker } from '../sleepGuard'
import type { GatewayInfo } from '../../shared/smartProfiles'

/** 窗口编号：webContents.id。 */
export type WindowId = number

/** 窗口的位置 / 大小 / 显示状态（不含项目，项目取自窗口绑定）。 */
export type WindowGeometry = Omit<WindowRecord, 'slug'>

/** 启动时要恢复的一个窗口：项目（null = 空窗口）与位置。 */
export interface RestoreWindow {
  slug: string | null
  geometry?: WindowGeometry
}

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
  /** 在系统文件管理器中显示文件（Finder 里选中它，TK-488） */
  revealPath?: (path: string) => void
  /** 窗口绑定的项目变化（null 表示未绑定），用于更新窗口标题 */
  onWindowProject: (windowId: number, project: ProjectConfig | null) => void
  /** 弹窗让用户确认（返回 false 表示取消）；windowId 为 undefined 或窗口不存在时弹应用级对话框 */
  confirm: (windowId: number | undefined, opts: { message: string; detail: string; confirmLabel: string }) => Promise<boolean>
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
  /** 打开（或聚焦）状态窗口独立窗口（单例，不绑定项目） */
  openCostWindow?: () => void
  /** 打开（或聚焦）跨项目总览独立窗口（单例，不绑定项目，TK-252） */
  openOverviewWindow?: () => void
  /** 执行应用菜单里的操作 */
  runMenuCommand?: (id: import('../../shared/commandCatalog').MenuCommandId) => void
  /** 打开系统设置 → 隐私与安全性 → 本地网络（智能 Profile 取不到网关 MAC 时的入口，TK-334） */
  openLocalNetworkSettings?: () => void
  /** 新开一个窗口并直接进入新建项目表单（与 ⇧⌘N 相同，TK-299） */
  openNewProjectWindow?: () => void
  /** 渲染进程回答「⌘W 关闭窗口」请求（TK-341）：handled=false 时关闭该窗口；true 表示渲染进程已处理 */
  closeReply?: (windowId: number, handled: boolean) => void
  /** 关闭窗口（「停止项目」在项目停止后关闭它的窗口，D-57） */
  closeWindow?: (windowId: number) => void
  /** 后台运行中（已启动、没有窗口）的项目变化（D-57）：main 据此更新 Dock 菜单与应用菜单 */
  onBackgroundProjects?: (projects: Array<{ slug: string; name: string }>) => void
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
  /** 更新脚本所在的目录（缺省：app 自身项目的主工作目录；测试注入） */
  scriptDir?: (project: ProjectConfig) => Promise<string>
  /** 当前运行的 Flagship.app 路径（回滚守护用） */
  appBundlePath?: string
  /** 启动时判定的运行位置 */
  location?: AppLocation
  /** 执行 codesign 检查签名（测试注入；缺省真实执行） */
  codesign?: CodesignRunner
  intervalMs?: number
}

/** 一键发布（D-2）相关依赖（测试注入）。 */
export interface ReleaseDeps {
  spawn?: SpawnFn
}

export interface AppControllerDeps {
  /** 项目归档的 I/O（D-69）：打包、目录大小、剩余空间；缺省用系统 tar / du / statfs（测试注入纯 fs 实现） */
  archiveIo?: Pick<ArchiveOps, 'tar' | 'dirBytes' | 'freeBytes'>
  /** 密钥加密（Electron safeStorage）；缺省 = 不可用，设置页无法保存密钥（测试注入假实现） */
  secretCipher?: SecretCipher
  /** Jev 路由用的 fetch（TK-432 / TK-467）；缺省用全局 fetch（测试注入） */
  jevFetch?: JevFetch
  /** Jev 路由超时用的定时器（TK-467）；缺省 setTimeout（测试注入手动时钟）：到点回调，返回取消函数 */
  jevSchedule?: (fn: () => void, ms: number) => () => void
  paths: AppPaths
  settings: AppSettings
  host: WindowHost
  /** node-pty 的 spawn（只在 main 中加载 node-pty） */
  spawnPty: PtySpawner
  /** 设置保存后调用（卡死守护的开关立即生效） */
  onSettingsChanged?: () => void
  /** 测试注入：替代真实 claude CLI */
  cli?: ClaudeCli
  update?: UpdateDeps
  release?: ReleaseDeps
  /** 测试注入：读取会话 transcript 得到 context 占用（缺省读 ~/.claude/projects） */
  readContext?: (cwd: string, sessionId: string) => Promise<TranscriptUsage | undefined>
  /** 本机是否联网（Electron net.isOnline）；缺省视为联网（TK-540：断网时不做活动总结） */
  isOnline?: () => boolean
  /** 测试注入：读最近活动 / 总结活动（TK-540） */
  readActivity?: (cwd: string, sessionId: string) => Promise<Activity | undefined>
  summarizeActivity?: Summarize
  /** 测试注入：读 transcript 末尾最新的 API 错误（token 限额检测，TK-224） */
  readApiError?: (cwd: string, sessionId: string) => Promise<TranscriptApiError | undefined>
  /** 测试注入：限额引擎的时钟 / 定时器（缺省为真实时间），让到点唤醒的用例不依赖真实耗时 */
  /** Claude 额度数据来源（TK-266）；缺省没有接入：显示「额度未接入」 */
  quotaUsageProvider?: QuotaUsageProvider
  quotaClock?: Pick<QuotaDeps, 'now' | 'setTimer' | 'clearTimer'>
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
  /** 启动耗时记录（TK-227）：main 创建，各阶段打点；缺省不记录 */
  startup?: StartupMarks
  /** 测试注入：SessionManager 的 git / 信任 / 轮询间隔 */
  session?: Pick<SessionManagerDeps, 'git' | 'ensureTrusted' | 'pollMs' | 'readDaemonLog'>
  /** 更新重启前的倒计时（毫秒），默认 10 秒；测试里缩短 */
  restartCountdownMs?: number
  /** 测试注入：重启闸门使用的时钟与定时器（缺省为真实时间），让倒计时用例不依赖真实耗时 */
  restartClock?: Pick<RestartGateDeps, 'now' | 'setTimer' | 'clearTimer'>
  /** 测试注入：后台项目自动关闭（TK-331）的定时器与宽限期，缺省为真实定时器与 60 秒 */
  /** 资源锁管理器的定时器（TK-492）：测试注入手动时钟 */
  /** 测试注入：替代真正执行互斥资源的占用检查命令（TK-544） */
  mutexCheck?: (command: string) => Promise<MutexCheckResult>
  /** 测试注入：替代真正执行条件资源的检查脚本（D-136） */
  conditionCheck?: (script: string) => Promise<ConditionCheckResult>
  resourceClock?: { setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (t: unknown) => void }
  backgroundIdleClock?: { setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (t: unknown) => void; graceMs?: number }
  /** 测试注入：派单 / 每天时段 / 任务走查使用的当前时间（毫秒），缺省为 Date.now；让依赖时段（schedule.window / notBefore）的用例不受真实时钟影响（TK-234） */
  now?: () => number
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
  /** Artifact 提交用的 git（TK-339，测试注入；缺省真实 git + 真实 sleep） */
  artifactGit?: ArtifactGitDeps
  /** 联网查远端工作分支用的 git（测试注入；缺省有超时、不弹认证输入） */
  netGit?: import('../git/integrationDir').GitResultFn
  /** 智能 Profile 的网关检测（TK-333）：测试注入读取函数与间隔；缺省读真实默认网关（或 FLAGSHIP_GATEWAY_FILE），轮询 60 秒 */
  gateway?: { read?: () => Promise<GatewayInfo | undefined>; pollMs?: number; confirmDelayMs?: number; allowFastPoll?: boolean; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void }
  /** 读会话记录末尾（TK-555：重启后核对用户消息是否已送达）；测试注入，缺省读真实 transcript */
  readTranscriptTail?: (cwd: string, sessionId: string, maxBytes: number) => Promise<string | undefined>
  /** 会话记录文件的位置（TK-560：读 agent 之间的消息）；测试注入，缺省在 ~/.claude/projects 里找 */
  locateTranscript?: (cwd: string, sessionId: string) => Promise<string | undefined>
  /** 终止全部 agent 并退出 app（TK-333 智能 Profile 确认被取消时）；main 接到关闭协调器 */
  quitStopAll?: () => void
  /** 恢复看门狗（TK-24）：超时阈值（默认 60 秒）、现场收集（缺省扫锁文件 + lsof / ps）与定时器；测试注入以免跑真实命令、依赖真实耗时 */
  restoreWatchdog?: { timeoutMs?: number; collect?: (stage: string) => RestoreScene | Promise<RestoreScene>; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void }
}

export interface ProjectContext {
  /** 挂起后等 architect 处理的任务（TK-563） */
  architectWaits: ArchitectWaits
  cfg: ProjectConfig
  dir: string
  sessionNames: Record<string, string>
  triageName: string
  /** 配置修改（增删改 worker）串行执行 */
  configChain: Promise<unknown>
  events: EventLog
  /** 运行状态记录（TK-558）：消息送达时间与会话忙闲 */
  runLog: RunLogWriter
  /** 送达记录与来源追溯（TK-560） */
  links: TimelineLinks
  /** agent 之间的消息：从会话记录增量读取（TK-560） */
  agentMessages: AgentMessageCollector
  agentMessageTimer?: ReturnType<typeof setInterval>
  /** 统一告警出口（本机看板 TK-27）：问题上报按规则定级与合并 */
  issues: IssuesService
  board: BoardStore
  /** 计划任务（scheduler）：存储与到点生成任务 */
  schedulers: SchedulerService
  /** monitor（监视型会话，TK-120）：配置存储、脚本常驻运行与分批注入 */
  monitors: MonitorService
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
  /** 意外离线的受管会话自动拉起（TK-193） */
  recover: OfflineRecoverer
  /** 向各会话注入 app 事件（走查、memory 更新通知等）：会话名 → 注入队列，按需创建 */
  injectors: Map<string, SessionInjector>
  /** wake:false 的待投递注入落盘（TK-140）：app 重启后由 activate 取回 */
  pending: PendingInjectionStore
  /** 各角色的专属 memory */
  memory: MemoryStore
  /** 讨论入库（D-74）：讨论绑定仓库文件、主题跟随文件、草稿与定论提交、@ 文件 */
  repoDocs: RepoDocService
  /** 「审查」讨论（D-122）：改动的各个版本、检查结果、按行意见与草稿 */
  reviews: ReviewService
  /** 小改动直改（D-122） */
  quick: QuickChangeService
  /** Artifact → 文档讨论的一次性迁移（D-74 §7，可重入）：项目激活时执行 */
  migrateArtifacts: () => Promise<ArtifactMigrationResult>
  /** agent 操控 Flagship（TK-356）：写入类请求的确认、执行与免确认授权 */
  agentControl: AgentControlService
  /** reviewer 暂缓合并的跟踪（TK-422）：条件解除后通知 reviewer 继续，主工作目录长时间不干净通知 architect */
  mergeDefer: MergeDeferTracker
  /** 主工作目录（检出主工作分支的目录，TK-514）：激活时与每次快进后刷新；巡检据此判定「主工作目录不干净」 */
  integrationDir?: string
  /**
   * 主工作目录的位置（检出主工作分支的目录，本机看板 TK-47）：文件树 / 文件预览 / 文件引用的根目录都从这里来，不用仓库目录 repoPath。
   * 每次调用重新解析（不缓存）：主工作分支被检出到别的 worktree 后，下一次调用就跟过去。
   */
  integrationLocation?: () => Promise<IntegrationLocation>
  /** 合并相关的启动整理（TK-514）：刷新 integrationDir、清理遗留的临时分支 review/*；项目激活时执行 */
  reviewHousekeeping?: () => Promise<void>
  /** 子仓库：记录改动、合入核对、补齐各目录 */
  subRepos: SubRepoService
  /** 子仓库列表：转换旧配置、重新扫描、远端检查 */
  subRepoList: SubRepoRegistry
  /** 全量测试：每晚、阶段完成前和手动运行，修复任务与发布拦截标记 */
  fullTest: FullTestService
  /** app 自动合并（TK-557）：开关关闭时不处理队列 */
  appMerge: AppMerger
  /** 合入后推送工作分支 */
  branchPush: BranchPush
  /** 「合并检查」的开关与配置流程（TK-723） */
  checkSetup: CheckSetupService
  /** 验证 agent 的 memory；没写过时先用仓库里的初始内容 */
  verifyMemory: () => Promise<MemorySnapshot>
  /** 验证 agent 的漏选记录、考核和 memory 改进 */
  verifyCoach: import('../verify/memoryCoach').MemoryCoach
  /** 调研助手：开关关闭时不接新的 */
  research: ResearchService
  /** 刚激活，上次没送到的调研报告还没放回队列：先不往会话里写消息 */
  reportsPending?: boolean
  /** 父任务与子任务：派单前同步主线、合回前的用户确认 */
  mainTasks: MainTasks
  /** 合并用的 worktree 当前检出的分支；目录不存在或游离时 undefined */
  mergeWorktreeBranch: () => Promise<string | undefined>
  /** 讨论 → 任务同步（D-95，TK-468）：用户回复与定论结论记进关联任务并通知负责人 */
  discussionSync?: DiscussionTaskSync
  /** 任务 → 讨论同步（本机看板 D-10 / TK-62）：合并 / 标记完成前把关（开着的讨论要有负责人的回复），之后在关联讨论里记录并叫醒 Architect */
  taskDiscussionSync?: TaskDiscussionSync
  /** 激活时挂在 events 上的推送监听（停用时只摘它自己） */
  pushListener?: (e: FlagshipEvent) => void
}
