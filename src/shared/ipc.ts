import type { AutoHibernate } from './hibernate'
import type { IconDataResult, ProjectIcon } from './projectIcon'
import type { WatcherCreateInput, WatcherDetail, WatcherUpdateInput, WatcherView } from './watcher'
import type { CostByTask, CostRange, CostSummary, CostTimeline, CostTimelineQuery } from './cost'
import type {
  AppLocationInfo,
  SleepGuardInfo,
  AppSettings,
  Attachment,
  Discussion,
  DiscussionStatus,
  ExtraPrompts,
  FlagshipEvent,
  ProjectConfig,
  TaskSchedule,
  SessionConfig,
  SessionRuntime,
  SettingsPatch,
  Task,
  ExecStatsView,
  SystemLoadInfo,
  WatchdogThresholds,
  Scheduler,
  WorktreeSetup
} from './types'
import type { GateView } from './restartGate'
import type { ProjectTerms } from './crossProject'
import type { QuestionVersion } from './discussionLog'
import type { LoginAction, LoginView } from './login'
import type { RestartProgress, RestartReport, RestartScope } from './restartPlan'
import type { LoadingState } from './loading'
import type { BranchCompare, GitSnapshot } from './git'

/**
 * app 自身更新状态（A1 / 自动更新）：
 * - available：有新提交，等用户点安装（autoUpdate=false）；
 * - building：正在构建并安装新版本；
 * - installed：已安装；autoRestart 时等所有窗口的输入框都提交完（没有未提交内容、没有进行中的请求）后自动重启，否则等用户重启；
 * - failed：该提交构建失败（不再自动重试，直到发布分支再前进）；
 * - rolledBack：新版本启动失败，已自动回滚到上一版。
 */
/** 设置项修改后何时生效：immediate 立即；sessions 之后新启动 / 重启的会话；restart-app 需重启 app。 */
export type SettingEffect = 'immediate' | 'sessions' | 'restart-app'

/** 设置页所需的全部信息（不含任何密钥值）。 */
export interface SettingsView {
  settings: AppSettings
  /** 各项缺省值（未设置时的实际取值） */
  defaults: {
    mcpPort: number
    selfProject: string
    releaseBranch: string
    taskReviewIntervalMin: number
    gitAutoFetchMin: number
    watchdog: WatchdogThresholds
    terminal: { fontSize: number; lineHeight: number }
    defaultModel: string
  }
  limits: { terminal: { fontSize: { min: number; max: number }; lineHeight: { min: number; max: number } } }
  /** 各设置项的生效方式（键为顶层设置名） */
  effects: Record<string, SettingEffect>
  dataDir: string
  /** 数据目录下 .env.local 的路径；token 类变量放这里 */
  envLocalPath: string
  /** .env.local 中已配置的变量名（不含值） */
  envLocalKeys: string[]
  builtinProfiles: string[]
  /** profile 名 → 正在使用它的会话（`<项目标识>/<角色>`） */
  profileUsage: Record<string, string[]>
}

export type UpdateState =
  | { phase: 'idle' }
  | { phase: 'available'; behind: number; branch: string; head: string }
  | { phase: 'building'; branch: string; head: string; logFile?: string }
  | { phase: 'installed'; head: string; logFile: string; autoRestart?: boolean }
  | { phase: 'failed'; head: string; error: string; logFile?: string }
  | { phase: 'rolledBack'; commit: string; reason: string }

export const IDLE_UPDATE: UpdateState = { phase: 'idle' }

/** 某角色的 memory：正文、版本（内容哈希）与最后修改者 / 时间。 */
export interface MemoryView {
  content: string
  version: string
  updatedBy?: string
  updatedAt?: string
}

/** Claude Code 自动 memory 的一条（只读）：frontmatter 的 name / description / metadata.type + 正文。 */
export interface ClaudeMemoryFile {
  file: string
  name: string
  description?: string
  type?: string
  body: string
  mtime: number
}

/** 会话所在仓库的 Claude Code 自动 memory（目录由 git 主仓库根决定，所有会话共用）；目录不存在时 files 为空。 */
export interface ClaudeMemoryView {
  dir: string
  index?: string
  files: ClaudeMemoryFile[]
}

/** 保存 memory：ok=false 表示 version 与当前内容不符（agent 刚改过），带回当前内容。 */
export type SaveMemoryResult = { ok: true; memory: MemoryView } | { ok: false; current: MemoryView }

export type ReleaseLevel = 'patch' | 'minor' | 'major'

/**
 * 发布（D-2）：develop 有不在 main 中的提交时可一键发布，运行 scripts/release.sh：
 * - available：有 ahead 个提交未发布；releasing：发布脚本运行中；
 * - done：已发布 version（之后由自动更新接手）；failed：发布失败（main 未动）。
 */
/** 发布后 develop 是否快进到 main（release.sh 的 FLAGSHIP_DEVELOP_SYNC 输出）：synced 已一致；unsynced 未同步（reason 说明原因）；skipped 被跳过 */
export interface DevelopSyncResult {
  status: 'synced' | 'unsynced' | 'skipped'
  reason?: string
}

/** 发布后推送 main 与 tag 的结果（release.sh 的 FLAGSHIP_PUSH 输出）：pushed 已推送；skipped 跳过（--no-push / 无远端）；failed 失败（本地发布已完成，reason 说明原因） */
export interface PushResult {
  status: 'pushed' | 'skipped' | 'failed'
  reason?: string
}

/** 任务详情里对执行时段 / notBefore 的修改：不传不变；null 清除 */
export interface TaskTimingPatch {
  schedule?: TaskSchedule | null
  /** ISO 时间 */
  notBefore?: string | null
}

export type ReleaseState =
  | { phase: 'idle' }
  | { phase: 'available'; ahead: number; branch: string; releaseBranch: string }
  | { phase: 'releasing'; level: ReleaseLevel; logFile?: string }
  | { phase: 'done'; version: string; logFile: string; developSync?: DevelopSyncResult; push?: PushResult }
  | { phase: 'failed'; error: string; logFile?: string }

export type ReleaseOutcome =
  | { status: 'cancelled' }
  | { status: 'done'; logFile: string; version: string; developSync?: DevelopSyncResult; push?: PushResult }
  | { status: 'failed'; error: string; logFile?: string }

export type InstallOutcome =
  | { status: 'cancelled' }
  | { status: 'done'; logFile: string }
  | { status: 'failed'; error: string; logFile?: string }

export interface CreateProjectOptions {
  /** 主工作分支不存在且用户已确认时，从该分支创建。 */
  createMainBranchFrom?: string
}
export type CreateProjectResult = { ok: true } | { ok: false; code?: string; branch?: string; message: string }

/** restart-fresh：以新会话重启（丢弃对话历史，不带 --resume；TK-129） */
export type SessionAction = 'start' | 'stop' | 'restart' | 'restart-fresh'
export type Unsubscribe = () => void

/** renderer → main 的全部能力；preload 以 `window.flagship` 暴露。 */
export interface FlagshipApi {
  listProjects(): Promise<ProjectConfig[]>
  createProject(cfg: ProjectConfig, opts?: CreateProjectOptions): Promise<CreateProjectResult>
  openProject(slug: string): Promise<void>
  getSessions(): Promise<SessionRuntime[]>
  sessionAction(role: string, action: SessionAction): Promise<void>
  ptySnapshot(name: string): Promise<string>
  ptyWrite(name: string, data: string): Promise<void>
  /** 进入 / 结束对某会话终端的干预（null = 结束）；只有干预中的窗口 + 会话，ptyWrite 才接受用户输入 */
  setIntervention(name: string | null): Promise<void>
  ptyResize(name: string, cols: number, rows: number): Promise<void>
  /** 本窗口正在看哪个会话的终端（null = 没有）：只有可见的终端才会建立 claude attach（TK-116） */
  setTerminalViewed(name: string | null): Promise<void>
  listEvents(afterSeq?: number): Promise<FlagshipEvent[]>
  listDiscussions(): Promise<Discussion[]>
  /** 讨论问题陈述被改掉的历史版本（TK-131），按版本号升序 */
  discussionQuestionHistory(id: string): Promise<QuestionVersion[]>
  listTasks(): Promise<Task[]>
  replyDiscussion(id: string, body: string, status?: DiscussionStatus): Promise<void>
  setDiscussionStatus(id: string, status: DiscussionStatus): Promise<void>
  /** Pin / 取消 Pin 讨论（只有用户可以改；被 Pin 的讨论不归档并置顶） */
  setDiscussionPinned(id: string, pinned: boolean): Promise<void>
  /** projectConfirmed：用户已确认目标项目；replyToSeq：回复主入口里的某条消息（TK-147），默认送给原消息发送者 */
  sendUserInput(text: string, attachments?: Attachment[], projectConfirmed?: boolean, replyToSeq?: number): Promise<void>
  /** 成本统计（TK-72）：按项目 → agent 汇总；金额是按 API 价格估算。 */
  costSummary(query: { range: CostRange; projects?: string[] }): Promise<CostSummary>
  /** 按任务汇总，附调度开销 / 需求与架构 / 未归属。 */
  costByTask(query: { range: CostRange; project?: string }): Promise<CostByTask>
  costTimeline(query: CostTimelineQuery): Promise<CostTimeline>
  /** 订阅 / 取消订阅成本更新（有订阅窗口时后台每 60 秒增量扫描，有新增就推送 costUpdated）。 */
  costSubscribe(active: boolean): Promise<void>
  /** 全量重建成本索引（可只重建一个项目）。 */
  costRebuild(project?: string): Promise<void>
  onCostUpdated(cb: () => void): Unsubscribe
  /** 项目图标文件（TK-99）：读取项目仓库中被指定为图标的文件（data URL，按 mtime 缓存）；不是文件图标时返回失败原因 */
  projectIconData(slug: string): Promise<IconDataResult>
  /** 预览仓库里的某个图片文件（选择器 / 新项目表单：此时项目还没有保存） */
  previewIconFile(repoPath: string, path: string): Promise<IconDataResult>
  /** 仓库里常见的图标候选（根目录与 resources / assets / public / docs 下文件名含 icon / logo 的图片，最多 20 个） */
  listIconCandidates(repoPath: string): Promise<string[]>
  /** 文件选择对话框（默认目录为仓库根目录）；选中的文件必须在仓库内。取消返回 undefined */
  pickIconFile(repoPath: string): Promise<{ path: string } | { error: string } | undefined>
  /** 打开（或聚焦）成本面板独立窗口 */
  openCostWindow(): Promise<void>
  /** 在对应项目的窗口中打开任务详情（项目窗口未打开就先打开） */
  openTaskInProject(project: string, taskId: string): Promise<void>
  /** 保存粘贴的图片（png / jpeg / gif / webp，≤10MB）到项目附件目录，返回绝对路径 */
  saveAttachment(data: Uint8Array, mime: string): Promise<{ path: string; mime: string }>
  /** 读取附件图片为 data URL（时间线缩略图 / 放大预览） */
  readAttachment(path: string): Promise<string>
  /** 复制的文件在磁盘上的绝对路径（Electron webUtils.getPathForFile）；剪贴板里的截图等没有路径，返回空串 */
  pathForFile(file: File): string
  /** 重新发送一条没有被转发（未送达）的用户输入；已有转发记录的拒绝。 */
  resendInput(inputSeq: number): Promise<void>
  /** 读取某角色（本项目的会话）的 memory。 */
  getMemory(role: string): Promise<MemoryView>
  /** 只读：该会话所在仓库的 Claude Code 自动 memory（TK-109）。 */
  readClaudeMemory(role: string): Promise<ClaudeMemoryView>
  /** 在 Finder 中打开该仓库的自动 memory 目录（不存在则忽略）。 */
  openClaudeMemoryDir(role: string): Promise<void>
  /** 保存 memory（带读取时的 version）；成功后向该会话注入"请重新读取"的通知。 */
  saveMemory(role: string, content: string, version: string): Promise<SaveMemoryResult>
  pickDirectory(): Promise<string | undefined>
  defaultSessions(): Promise<SessionConfig[]>
  defaultWorktreeRoot(repo: string): Promise<string>
  /** 不属于某个项目事件流的应用级错误（如启动时打开上次项目失败）；先取已有的，再订阅新增。 */
  listAppErrors(): Promise<string[]>
  /** 本窗口打开的项目（每个窗口至多一个项目）；本窗口尚未打开项目时为 null。 */
  getCurrentProject(): Promise<ProjectConfig | null>
  /** 本窗口当前的启动加载状态；没有（无项目窗口 / 已就绪）为 null */
  getLoadingState(): Promise<LoadingState | null>
  /** Git 状态段（只读）；发布分支取自项目配置 */
  getGitSnapshot(): Promise<GitSnapshot>
  /** 仓库的本地与远端分支名（新项目表单 / 项目设置里选择发布分支） */
  listRepoBranches(repoPath: string): Promise<string[]>
  /** dir 为 null 时在项目仓库里比较；否则必须是项目的会话 worktree */
  compareGitBranches(dir: string | null, a: string, b: string): Promise<BranchCompare>
  /** git fetch --prune origin（只更新远端跟踪引用） */
  gitFetch(): Promise<void>
  /** 把"无法判定合并提交"的已合并任务手动标为已完成 */
  markTaskReleased(taskId: string): Promise<void>
  /** 用户在任务详情里修改执行时段 / notBefore（TK-106）：schedule 为 null 清除，notBefore 为 null 清除（仅 todo 状态可改 notBefore）；写进展与事件 */
  updateTaskTiming(taskId: string, patch: TaskTimingPatch): Promise<void>
  /** 用户在任务详情留言（TK-130）：按任务状态路由投递；review 及之后拒绝 */
  addTaskComment(taskId: string, body: string): Promise<void>
  /** watcher（TK-120）：列表（含已归档）/ 详情（脚本、处理要求、历史版本、最近批次）/ 批准 / 回退到历史版本 / 立即重启脚本 */
  listWatchers(): Promise<WatcherView[]>
  getWatcher(name: string): Promise<WatcherDetail>
  approveWatcher(name: string): Promise<WatcherView>
  revertWatcher(name: string, kind: 'script' | 'instructions', version: string): Promise<WatcherView>
  restartWatcher(name: string): Promise<WatcherView>
  /** 用户新建 watcher（TK-121）：直接视为已批准并启动 */
  createWatcher(input: WatcherCreateInput): Promise<WatcherView>
  /** 修改脚本 / 处理要求 / 启停 / 节流参数（来源记为用户，进历史版本与时间线） */
  updateWatcher(name: string, patch: WatcherUpdateInput): Promise<WatcherView>
  /** 归档（停止脚本与会话，文件保留） */
  archiveWatcher(name: string): Promise<void>
  /** 读取某个历史版本的全文（界面做 diff 预览） */
  readWatcherHistory(name: string, kind: 'script' | 'instructions', version: string): Promise<string>
  /** 计划任务（scheduler）：列表（含已归档）/ 详情 / 启用·停用 / 立即运行 / 归档 */
  listSchedulers(): Promise<Scheduler[]>
  getScheduler(id: string): Promise<Scheduler>
  setSchedulerEnabled(id: string, enabled: boolean): Promise<Scheduler>
  runSchedulerNow(id: string): Promise<{ taskId?: string; skipped?: string }>
  renameScheduler(id: string, name: string): Promise<Scheduler>
  archiveScheduler(id: string): Promise<Scheduler>
  /** 加载失败后重试 */
  retryLoading(): Promise<void>
  /** 放弃加载（失败页【打开其他项目】）：清除加载状态，回到项目选择界面 */
  dismissLoading(): Promise<void>
  /** 打开日志目录（加载页【查看日志】） */
  openLogs(): Promise<void>
  onLoadingStage(cb: (state: LoadingState) => void): Unsubscribe
  /** 新增 worker：分配下一个 worker-N，写配置、创建 worktree、启动会话。 */
  addWorker(input: { model: string; envProfile: string; name?: string; taskFilter?: string; contextLimit?: number }): Promise<{ role: string }>
  /** 修改会话的模型 / env profile；running 为 true 表示会话正在运行，需重启后生效。 */
  updateSession(role: string, patch: { model?: string; envProfile?: string; taskFilter?: string; contextLimit?: number | null }): Promise<{ running: boolean }>
  /** 删除 worker-N（有未完成任务时拒绝）；worktree 与分支保留，返回 worktree 路径。 */
  removeWorker(role: string): Promise<{ worktree: string }>
  getSettings(): Promise<SettingsView>
  /** 合并补丁并保存（值为 null 表示恢复默认）；非法值整体拒绝。返回最新设置 */
  updateSettings(patch: SettingsPatch): Promise<SettingsView>
  /** 手动重新运行 worktree 初始化；失败以 ok=false 返回 */
  rerunWorktreeSetup(role: string): Promise<{ ok: boolean; error?: string }>
  /** 修改项目名称 / 目标 / worktree 初始化命令（null 清除）；只影响之后新建的 worktree */
  updateProjectSettings(patch: { name?: string; goal?: string; releaseBranch?: string | null; icon?: ProjectIcon | null; themeColor?: string | null; keywords?: string[] | null; worktreeSetup?: WorktreeSetup | null; extraPrompts?: ExtraPrompts | null; autoHibernate?: AutoHibernate | null }): Promise<ProjectConfig>
  /** 逐个重启本项目全部会话。 */
  restartAllSessions(): Promise<void>
  /** 批量重启（范围：全部 / 分组 / 提示词落后的）；onlyIdle 时跳过忙碌会话。按会话串行，进度经 onRestartProgress 推送 */
  /** 当前登录流程状态（新打开窗口时拉取） */
  getLoginState(): Promise<LoginView>
  /** 登录流程的用户操作：登录 / 稍后 / 取消 / 重新登录 / 重启失败会话 / 忽略 */
  loginAction(action: LoginAction): Promise<void>
  /** 处理同名游离会话：stop 停止 / adopt 改由 app 管理并停止当前受管会话 / ignore 本次运行不再提示 */
  strayAction(role: string, action: 'stop' | 'adopt' | 'ignore'): Promise<void>
  restartSessions(opts: { scope: RestartScope; onlyIdle?: boolean }): Promise<RestartReport>
  listEnvProfiles(): Promise<string[]>
  /** app 自身更新状态；本窗口不是 app 自身项目时为 idle。 */
  /** 当前已打开的项目（含本窗口的）及其匹配词：发送前检查是否提到了别的项目（TK-136） */
  listOpenProjectTerms(): Promise<{ current: ProjectTerms; others: ProjectTerms[] }>
  /** 把一条用户输入改发到另一个已打开的项目的主入口（原文作为用户输入），并聚焦那个窗口（TK-136，TK-137 复用） */
  forwardUserInput(targetSlug: string, text: string, attachments?: Attachment[]): Promise<void>
  /** 把已发出的用户消息移到另一个已打开项目（TK-137）：原项目标记已移走并通知原收件人作废 */
  moveUserInput(inputSeq: number, targetSlug: string): Promise<void>
  getUpdateStatus(): Promise<UpdateState>
  /** 手动安装（autoUpdate=false，或构建失败后重试）：弹窗确认后运行安装脚本；取消返回 cancelled。 */
  installUpdate(): Promise<InstallOutcome>
  /** 立即重启 app（安装完成后使新版本生效；有待切换的新版本时同时启动回滚守护）。 */
  relaunchApp(): Promise<void>
  /** 阻止系统空闲休眠的当前状态（TK-98）。 */
  getSleepGuard(): Promise<SleepGuardInfo>
  onSleepGuard(cb: (info: SleepGuardInfo) => void): Unsubscribe
  /** 当前运行位置；非正式位置时带警告文案与可切换的已安装版本。 */
  getAppLocation(): Promise<AppLocationInfo>
  /** 退出当前实例并启动已安装的正式版本（没有已安装版本时抛错）。 */
  switchToInstalled(): Promise<void>
  /** 关闭 failed / rolledBack 提示。 */
  dismissUpdateNotice(): Promise<void>
  /** 本窗口是否有未提交的输入或进行中的提交：任一窗口为 true，自动重启就等待；变为 false 时重新判定。 */
  reportRestartBlocked(blocked: boolean): Promise<void>
  /** 通知点击新建窗口后暂存的详情引用（讨论 D-n、任务 TK-n、`session:<名>`）；取走即清除。 */
  getPendingDetail(): Promise<string | null>
  /** 通知点击：在已打开的项目窗口里打开详情。 */
  onOpenDetail(cb: (ref: string) => void): Unsubscribe
  /** 发布状态；本窗口不是 app 自身项目时为 idle。 */
  getReleaseStatus(): Promise<ReleaseState>
  /** 待发布的合并提交（[查看]）。 */
  listUnreleased(): Promise<string[]>
  /** 确认后一键发布；取消返回 cancelled。 */
  startRelease(level: ReleaseLevel): Promise<ReleaseOutcome>
  /** 关闭 done / failed 提示。 */
  dismissRelease(): Promise<void>
  onReleaseStatus(cb: (state: ReleaseState) => void): Unsubscribe
  /** 设置变化（来自任一窗口的保存） */
  onSettingsChanged(cb: (view: SettingsView) => void): Unsubscribe
  /** 重启闸门状态（被输入阻塞 / 倒计时）；所有窗口同步 */
  onRestartGate(cb: (view: GateView) => void): Unsubscribe
  getRestartGate(): Promise<GateView>
  /** 系统过载状态（null = 正常） */
  onSystemLoad(cb: (info: SystemLoadInfo | null) => void): Unsubscribe
  getSystemLoad(): Promise<SystemLoadInfo | null>
  /** 主进程创建子进程次数统计（设置页「高级」查看）；reset=true 时返回后清零 */
  getExecStats(reset?: boolean): Promise<ExecStatsView>
  /** 终止会话下一个长时间运行的命令（确认框在主进程弹出）；用户取消返回 ok=false */
  killCommand(role: string, pid: number): Promise<{ ok: boolean; detail?: string }>
  /** 登录流程状态变化 */
  onLoginState(cb: (v: LoginView) => void): Unsubscribe
  /** 批量重启的进度 */
  onRestartProgress(cb: (p: RestartProgress) => void): Unsubscribe
  /** 应用菜单“会话 → 重启全部会话”触发：打开重启确认框 */
  onOpenRestartDialog(cb: () => void): Unsubscribe
  /** 关闭窗口 / 退出时正在停止 agent（true）或已结束（false） */
  onStopping(cb: (stopping: boolean) => void): Unsubscribe
  /** 应用菜单“设置…”（Cmd+,）触发 */
  onOpenSettings(cb: () => void): Unsubscribe
  onUpdateStatus(cb: (state: UpdateState) => void): Unsubscribe
  onSessions(cb: (sessions: SessionRuntime[]) => void): Unsubscribe
  onEvent(cb: (event: FlagshipEvent) => void): Unsubscribe
  onPtyData(cb: (name: string, chunk: string) => void): Unsubscribe
  onBoardChanged(cb: () => void): Unsubscribe
  onAppError(cb: (message: string) => void): Unsubscribe
  /** 本窗口打开（或切换到）项目后推送；不会推送其他窗口的项目变化。 */
  onProjectChanged(cb: (project: ProjectConfig) => void): Unsubscribe
}

/** invoke 通道（renderer → main，请求/响应）。 */
export const IPC = {
  listProjects: 'flagship:listProjects',
  createProject: 'flagship:createProject',
  openProject: 'flagship:openProject',
  getSessions: 'flagship:getSessions',
  sessionAction: 'flagship:sessionAction',
  ptySnapshot: 'flagship:ptySnapshot',
  ptyWrite: 'flagship:ptyWrite',
  setIntervention: 'flagship:setIntervention',
  ptyResize: 'flagship:ptyResize',
  listEvents: 'flagship:listEvents',
  listDiscussions: 'flagship:listDiscussions',
  discussionQuestionHistory: 'flagship:discussionQuestionHistory',
  listTasks: 'flagship:listTasks',
  replyDiscussion: 'flagship:replyDiscussion',
  setDiscussionStatus: 'flagship:setDiscussionStatus',
  setDiscussionPinned: 'flagship:setDiscussionPinned',
  sendUserInput: 'flagship:sendUserInput',
  saveAttachment: 'flagship:saveAttachment',
  readAttachment: 'flagship:readAttachment',
  resendInput: 'flagship:resendInput',
  getMemory: 'flagship:getMemory',
  readClaudeMemory: 'flagship:readClaudeMemory',
  openClaudeMemoryDir: 'flagship:openClaudeMemoryDir',
  saveMemory: 'flagship:saveMemory',
  pickDirectory: 'flagship:pickDirectory',
  defaultSessions: 'flagship:defaultSessions',
  defaultWorktreeRoot: 'flagship:defaultWorktreeRoot',
  listAppErrors: 'flagship:listAppErrors',
  getCurrentProject: 'flagship:getCurrentProject',
  getLoadingState: 'flagship:getLoadingState',
  getGitSnapshot: 'flagship:getGitSnapshot',
  listRepoBranches: 'flagship:listRepoBranches',
  compareGitBranches: 'flagship:compareGitBranches',
  gitFetch: 'flagship:gitFetch',
  markTaskReleased: 'flagship:markTaskReleased',
  updateTaskTiming: 'flagship:updateTaskTiming',
  addTaskComment: 'flagship:addTaskComment',
  setTerminalViewed: 'flagship:setTerminalViewed',
  listWatchers: 'flagship:listWatchers',
  getWatcher: 'flagship:getWatcher',
  approveWatcher: 'flagship:approveWatcher',
  revertWatcher: 'flagship:revertWatcher',
  restartWatcher: 'flagship:restartWatcher',
  createWatcher: 'flagship:createWatcher',
  updateWatcher: 'flagship:updateWatcher',
  archiveWatcher: 'flagship:archiveWatcher',
  readWatcherHistory: 'flagship:readWatcherHistory',
  listSchedulers: 'flagship:listSchedulers',
  getScheduler: 'flagship:getScheduler',
  setSchedulerEnabled: 'flagship:setSchedulerEnabled',
  runSchedulerNow: 'flagship:runSchedulerNow',
  renameScheduler: 'flagship:renameScheduler',
  archiveScheduler: 'flagship:archiveScheduler',
  retryLoading: 'flagship:retryLoading',
  dismissLoading: 'flagship:dismissLoading',
  openLogs: 'flagship:openLogs',
  addWorker: 'flagship:addWorker',
  updateSession: 'flagship:updateSession',
  removeWorker: 'flagship:removeWorker',
  rerunWorktreeSetup: 'flagship:rerunWorktreeSetup',
  getSettings: 'flagship:getSettings',
  getRestartGate: 'flagship:getRestartGate',
  updateSettings: 'flagship:updateSettings',
  updateProjectSettings: 'flagship:updateProjectSettings',
  restartAllSessions: 'flagship:restartAllSessions',
  restartSessions: 'flagship:restartSessions',
  strayAction: 'flagship:strayAction',
  getLoginState: 'flagship:getLoginState',
  getSystemLoad: 'flagship:getSystemLoad',
  getExecStats: 'flagship:getExecStats',
  killCommand: 'flagship:killCommand',
  loginAction: 'flagship:loginAction',
  listEnvProfiles: 'flagship:listEnvProfiles',
  listOpenProjectTerms: 'flagship:listOpenProjectTerms',
  forwardUserInput: 'flagship:forwardUserInput',
  moveUserInput: 'flagship:moveUserInput',
  getUpdateStatus: 'flagship:getUpdateStatus',
  installUpdate: 'flagship:installUpdate',
  getAppLocation: 'flagship:getAppLocation',
  getSleepGuard: 'flagship:getSleepGuard',
  costSummary: 'flagship:costSummary',
  costByTask: 'flagship:costByTask',
  costTimeline: 'flagship:costTimeline',
  costSubscribe: 'flagship:costSubscribe',
  openCostWindow: 'flagship:openCostWindow',
  projectIconData: 'flagship:projectIconData',
  previewIconFile: 'flagship:previewIconFile',
  listIconCandidates: 'flagship:listIconCandidates',
  pickIconFile: 'flagship:pickIconFile',
  openTaskInProject: 'flagship:openTaskInProject',
  costRebuild: 'flagship:costRebuild',
  switchToInstalled: 'flagship:switchToInstalled',
  relaunchApp: 'flagship:relaunchApp',
  dismissUpdateNotice: 'flagship:dismissUpdateNotice',
  reportRestartBlocked: 'flagship:reportRestartBlocked',
  getPendingDetail: 'flagship:getPendingDetail',
  getReleaseStatus: 'flagship:getReleaseStatus',
  listUnreleased: 'flagship:listUnreleased',
  startRelease: 'flagship:startRelease',
  dismissRelease: 'flagship:dismissRelease'
} as const

/** 推送通道（main → renderer）。 */
export const IPC_PUSH = {
  sessions: 'flagship:push:sessions',
  event: 'flagship:push:event',
  ptyData: 'flagship:push:ptyData',
  boardChanged: 'flagship:push:boardChanged',
  appError: 'flagship:push:appError',
  projectChanged: 'flagship:push:projectChanged',
  updateStatus: 'flagship:push:updateStatus',
  openDetail: 'flagship:push:openDetail',
  releaseStatus: 'flagship:push:releaseStatus',
  sleepGuard: 'flagship:push:sleepGuard',
  costUpdated: 'flagship:push:costUpdated',
  settingsChanged: 'flagship:push:settingsChanged',
  stopping: 'flagship:push:stopping',
  restartProgress: 'flagship:push:restartProgress',
  loginState: 'flagship:push:loginState',
  systemLoad: 'flagship:push:systemLoad',
  openRestartDialog: 'flagship:push:openRestartDialog',
  restartGate: 'flagship:push:restartGate',
  openSettings: 'flagship:push:openSettings',
  loadingStage: 'flagship:push:loadingStage'
} as const
