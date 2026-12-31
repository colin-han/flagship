import type { IntegrationSetupView } from '../integrationSetup'
import type { WorkerTier } from '../dispatchRules'
import type { IconDataResult } from '../projectIcon'
import type { MonitorCreateInput, MonitorDetail, MonitorUpdateInput, MonitorView } from '../monitor'
import type { SchedulerUpdateInput } from '../scheduler'
import type { RunStats, RunStatsQuery } from '../runStats'
import type { CostByTask, CostRange, CostRealtime, CostRealtimeQuery, CostSummary, CostTimeline, CostTimelineQuery } from '../cost'
import type { SigningInfo } from '../signing'
import type { AppLocationInfo, ConfigTarget, SleepGuardInfo, Attachment, Discussion, DiscussionStatus, FlagshipEvent, ProjectConfig, ProjectSettingsPatch, SessionConfig, SessionRuntime, ScreenSnapshot, SettingsPatch, Task, ExecStatsView, SystemLoadInfo, Scheduler, Phase } from '../types'
import type { DiscussionReads, PhaseSummaryStats, QuestionVersion } from '@flagship/board-core'
import type { ReviewAction, ReviewAnchor, ReviewMode, ReviewView } from '../review/types'
import type { DiscussionTopicInfo } from '../discussionTopic'
import type { IntegrationDirInfo } from '../integrationDir'
import type { ArchiveInfo, ArchivePreview, ArchiveProgress, ArchiveResult, UnarchiveResult } from '../projectArchive'
import type { ArchiveConfirmPush, ArchivePlanView, ArchiveRequest, ArchiveStartResult } from '../archiveRequest'
import type { RepoFileSearch } from '../discussionRepo'
import type { DirListing, FilePreview, FileTreeStatus, RepoTreeResult } from '../fileRefs'
import type { AgentDecision, AgentGrant, AgentRequest } from '../agentControl'
import type { SearchHit, SearchResult, SearchTab } from '../search'
import type { OverviewSnapshot } from '../overview'
import type { CoordinatorPush, CoordinatorView } from '../coordinator'
import type { SkillEntry } from '../skills'
import type { ProjectCloseResult, ProjectDeleteOptions, ProjectDeleteResult } from '../projectRemoval'
import type { MentionObjectKind } from '../mentionObject'
import type { GateView } from '../restartGate'
import type { XThread } from '../crossProject'
import type { TimelineCriteria, TimelineCursor, TimelinePage, TimelinePageRequest, TimelineQuery, TimelineUpdate } from '../timeline'
import type { LoginAction, LoginView } from '../login'
import type { RestartProgress, RestartReport, RestartScope } from '../restartPlan'
import type { LoadingState } from '../loading'
import type { IntegrationDirtyView, QuarantineBatch, QuarantineResult } from '../integrationDirty'
import type { BranchCompare, GitSnapshot, TaskChanges } from '../git'
import type { SettingsView } from './settings'
import type { ModelSlot } from '../modelProfiles'
import type { ConnectionResult, CoserProfileInfo } from './thirdParty'
import type { NetworkStateView } from './network'
import type { UpdateState, ReleaseLevel, ReleaseState, ReleaseOutcome, InstallOutcome } from './update'
import type { MemoryView, ClaudeMemoryView, SaveMemoryResult } from './memory'
import type { DispatchWait } from '../taskWait'
import type { StartNowResult, DispatchWaitsPush, PhaseCreateInput, PhaseUpdatePatch, TaskDispatchPatch, TaskTimingPatch, CreateProjectOptions, CreateProjectResult, PreflightRequest, ApplyFixesRequest, SessionAction, Unsubscribe, RepoSettingsApplyResult, RepoSettingsCompareView, RepoSettingsSaveResult, RepoSettingsReadView, RepoBranchRequest } from './project'

/** renderer → main 的全部能力；preload 以 `window.flagship` 暴露。 */
/** 已打开的项目（绑定了窗口的）：本窗口的项目与其他项目。 */
export interface OpenProjects {
  current: { slug: string; name: string }
  others: Array<{ slug: string; name: string }>
}

export interface FlagshipApi {
  listProjects(): Promise<ProjectConfig[]>
  createProject(cfg: ProjectConfig, opts?: CreateProjectOptions): Promise<CreateProjectResult>
  openProject(slug: string): Promise<void>
  /** 左上角 / ⌃数字 / 提示跳转切换项目（TK-253）：就是当前项目 → 不做事；已在别的窗口打开 → 聚焦；本窗口还没有项目 → 本窗口打开；否则新开窗口打开，本窗口保持原项目 */
  switchProject(slug: string): Promise<void>
  /** 跨项目总览快照（TK-211，只读） */
  getOverview(): Promise<OverviewSnapshot>
  /** 从总览窗口跳到项目详情：项目已在某个主窗口打开 → 聚焦它（'focused'）；否则新开该项目的主窗口（'opened'） */
  overviewJump(slug: string, ref: string): Promise<'focused' | 'opened'>
  /** 打开（或聚焦）总览独立窗口。 */
  /** ⌘P 执行应用菜单里的操作（新建 / 关闭窗口、重启应用），走菜单的同一套处理函数 */
  runMenuCommand(id: import('../commandCatalog').MenuCommandId): Promise<void>
  openOverviewWindow(): Promise<void>
  /** 跨项目协调者（docs/requirements/coordinator.md）：对话与状态 */
  coordinatorView(): Promise<CoordinatorView>
  /** 发一条消息；id 是界面生成的 UUID，重复发同一个只算一次。落盘后才返回 */
  coordinatorSend(id: string, text: string): Promise<void>
  /** 重试没答成的消息 */
  coordinatorRetry(id: string): Promise<void>
  /** 协调者给用户的留言看过了 */
  coordinatorMarkRead(): Promise<void>
  /** 停止正在进行的回答 */
  coordinatorStop(): Promise<void>
  /** 点开回答里的编号：核对存在后跳到对应项目 */
  coordinatorOpenRef(slug: string, ref: string): Promise<void>
  coordinatorMemory(): Promise<MemoryView>
  coordinatorSaveMemory(content: string, version: string): Promise<SaveMemoryResult>
  /** 新开一个窗口并直接进入新建项目表单（与 ⇧⌘N 相同，TK-299）。 */
  openNewProjectWindow(): Promise<void>
  /** 归档（先关闭）/ 取消归档 */
  setProjectArchived(slug: string, archived: boolean): Promise<ProjectCloseResult>
  /** 归档预检（D-69，只读）：worktree、未提交改动、大小、压缩包位置；空间不足时报错 */
  archivePreview(slug: string): Promise<ArchivePreview>
  /** 已归档项目的归档记录（archive.json：归档时间、释放空间、压缩包路径…）；旧式归档（没有压缩包）为 null */
  archiveInfo(slug: string): Promise<ArchiveInfo | null>
  /** 归档（D-69）：停止项目、打包数据目录、删除 worktree；cancelled = 有忙碌会话时用户取消 */
  archiveProject(slug: string, discard?: string[]): Promise<ArchiveResult | { cancelled: true }>
  /** 恢复已归档的项目（D-69）：解包数据、重建 worktree；不打开项目 */
  unarchiveProject(slug: string): Promise<UnarchiveResult>
  /** 恢复并打开（TK-523）：reopen = 聚焦已有窗口或新开窗口（总览）；switch = 在发起窗口里切换（侧栏） */
  restoreAndOpenProject(slug: string, openAs: 'reopen' | 'switch'): Promise<UnarchiveResult>
  /** 点「归档」（归档前沟通 §11）：没有 architect → direct（走原来的预检 + 确认）；否则新建或返回进行中的归档请求 */
  archiveRequestStart(slug: string): Promise<ArchiveStartResult>
  /** 取消归档请求：讨论关闭并写明原因 */
  archiveRequestCancel(id: string): Promise<void>
  /** 确认框数据：预检 + 清单各项大小 + 预计压缩包大小与释放空间 */
  archivePlanView(id: string): Promise<ArchivePlanView>
  /** 确认按清单归档 */
  archiveRequestConfirm(id: string, discard?: string[]): Promise<ArchiveResult | { cancelled: true }>
  /** 进行中的归档请求 */
  listArchiveRequests(): Promise<ArchiveRequest[]>
  /** 总览窗口取走待弹的确认框（发起窗口已关闭时）；没有为 null */
  takeArchiveConfirm(): Promise<ArchiveConfirmPush | null>
  /** 删除各 worktree 会丢的子仓库内容（TK-665） */
  deletePreview(slug: string): Promise<import('../nestedRisk').NestedRisk[]>
  /** 删除项目：confirmName 须与项目名一致；opts 两项默认不勾 */
  deleteProject(slug: string, confirmName: string, opts: ProjectDeleteOptions): Promise<ProjectDeleteResult>
  /** 新建项目预检（只读）：逐项 ✓/⚠/✗ 与修复建议（TK-210） */
  projectPreflight(req: PreflightRequest): Promise<import('../projectPreflight').PreflightItem[]>
  /** 执行用户勾选的修复（建分支 / 补 .gitignore / 生成 CLAUDE.md），不提交不推送；返回逐项结果 */
  projectApplyFixes(req: ApplyFixesRequest): Promise<string[]>
  /** 新建项目预填（D-6 / TK-23）：读仓库里该主工作分支的设置文件（只读；检出在别的分支时走 git show） */
  readRepoProjectSettings(repoPath: string, mainBranch: string): Promise<RepoSettingsReadView>
  /** 「去信任」（TK-254）：在仓库里拉起交互式 claude 的临时终端；已信任则直接返回 trusted、不拉起 */
  trustTerminalStart(repoPath: string, cols: number, rows: number): Promise<import('../types').TrustTerminalStart>
  trustTerminalWrite(id: string, data: string): Promise<void>
  trustTerminalResize(id: string, cols: number, rows: number): Promise<void>
  /** 关闭临时终端（结束进程）；结果经 onTrustTerminalEnd 推送 */
  trustTerminalStop(id: string): Promise<void>
  /** 建项目助手（D-96 / TK-472 / TK-478）：在仓库里拉起临时、只读的 claude 聊天会话，返回会话 id、初始草案与聊天记录 */
  setupAssistantStart(repoPath: string): Promise<import('../setupDraft').SetupAssistantStartResult>
  /** 给助手发一条消息（回复经 onSetupAssistantChat 推送） */
  setupAssistantSend(id: string, text: string): Promise<void>
  /** 用预览草案创建项目（与助手的 setup_create 同一条路径）；成功后经 onProjectChanged 切到新项目 */
  setupAssistantCreate(id: string, opts?: Omit<CreateProjectOptions, 'setupAssistantId'>): Promise<CreateProjectResult>
  /** 用户在预览里修改草案，返回新草案；不合法时抛错 */
  setupAssistantApply(id: string, op: import('../setupDraft').DraftOp): Promise<import('../setupDraft').SetupDraft>
  /** 取消：结束助手、丢弃草案 */
  setupAssistantStop(id: string): Promise<void>
  /** 重新检查仓库是否被 Claude Code 信任（TK-490，与预检同一判断；结果同时经 onSetupAssistantTrust 推送） */
  setupAssistantCheckTrust(id: string): Promise<{ trusted: boolean; detail?: string }>
  getSessions(): Promise<SessionRuntime[]>
  sessionAction(role: string, action: SessionAction): Promise<void>
  /** 限额徽标「额度已恢复，立即解除」（TK-64）：手动解除当前项目该会话所属账号的限额（等同到点自动恢复）；该账号没有限额时返回 false */
  quotaResume(role: string): Promise<boolean>
  ptySnapshot(name: string): Promise<ScreenSnapshot | undefined>
  ptyWrite(name: string, data: string): Promise<void>
  /** 进入 / 结束对某会话终端的干预（null = 结束）；只有干预中的窗口 + 会话，ptyWrite 才接受用户输入 */
  setIntervention(name: string | null): Promise<void>
  ptyResize(name: string, cols: number, rows: number): Promise<void>
  /** 本窗口正在看哪个会话的终端（null = 没有）：只有可见的终端才会建立 claude attach（TK-116） */
  setTerminalViewed(name: string | null): Promise<void>
  /** 右栏、memory、Roadmap 面板要用的少数事件（讨论状态、memory 变化、Roadmap 往来） */
  panelEvents(): Promise<FlagshipEvent[]>
  /** 时间线的一段：主时间线，或某个对象的（docs/requirements/unified-timeline.md §12） */
  timelinePage(req: TimelinePageRequest): Promise<TimelinePage>
  /** 主时间线某个对象的组里，before 之前的消息 */
  timelineGroup(where: TimelineCriteria, object: string, before: TimelineCursor, limit: number): Promise<TimelinePage>
  /** 编号 after 之后新增的，加上 changed 指定的最新内容 */
  timelineUpdate(q: TimelineQuery, after: number, changed: number[]): Promise<TimelineUpdate>
  /** 搜索命中的编号，按时间升序 */
  timelineSearch(where: TimelineCriteria, query: string): Promise<number[]>
  /** 编号 after 之后别人发来的有几条，第一条是哪条 */
  timelineUnread(after: number): Promise<{ count: number; firstSeq?: number }>
  /** 时间线里出现过的发送者 */
  timelineActors(): Promise<string[]>
  listDiscussions(): Promise<Discussion[]>
  /** 讨论问题陈述被改掉的历史版本（TK-131），按版本号升序 */
  discussionQuestionHistory(id: string): Promise<QuestionVersion[]>
  /** html 主题的预览地址（flagship-artifact://…/index.html，沙箱 iframe 加载）；version 缺省 = 当前版本，给了历史版本号则指向该版本的 topic 副本；主题不是 html / 版本不存在时为 null */
  discussionTopicInfo(id: string, version?: number): Promise<DiscussionTopicInfo | null>
  /** html 主题主文件的源码（TK-569，复制页面文字用）；取不到返回 null */
  discussionTopicHtml(id: string, version?: number): Promise<string | null>
  /** 讨论已读状态快照（TK-306）：讨论 id → 已读到的最新 agent 消息序号；首次读取时按迁移规则初始化 */
  discussionReads(): Promise<DiscussionReads>
  /** 标为已读 / 未读；状态变化时推送 boardChanged 给该项目的所有窗口 */
  discussionMarkRead(id: string): Promise<void>
  discussionMarkUnread(id: string): Promise<void>
  listTasks(): Promise<Task[]>
  replyDiscussion(id: string, body: string, status?: DiscussionStatus): Promise<void>
  /** 审查讨论（D-122）的内容：version 缺省 = 最新版；mode = prev 时文件只含相对上一版的改动 */
  reviewView(id: string, version?: number, mode?: ReviewMode): Promise<ReviewView>
  /** 存一条没提交的意见（按 draft.id 覆盖）：新意见带 anchor，回复 / 重新打开带 threadId */
  reviewSaveDraft(id: string, draft: { id: string; body: string; threadId?: string; anchor?: Omit<ReviewAnchor, 'code'> }): Promise<void>
  reviewDeleteDraft(id: string, draftId: string): Promise<void>
  /** 存整体意见的草稿 */
  reviewSaveOverall(id: string, text: string): Promise<void>
  /** 全部草稿和整体意见一次提交给 Architect */
  reviewSubmit(id: string, overall: string): Promise<void>
  /** 合入 / 转为任务 / 放弃；version 是用户正在看的版本，不是最新版会被拒绝。返回结果说明 */
  reviewAction(id: string, action: ReviewAction, version: number): Promise<string>
  /** closed（作废）必须带 reason */
  setDiscussionStatus(id: string, status: DiscussionStatus, reason?: string): Promise<void>
  /** Pin / 取消 Pin 讨论（只有用户可以改；被 Pin 的讨论不归档并置顶） */
  setDiscussionPinned(id: string, pinned: boolean): Promise<void>
  /** replyToSeq：回复主入口里的某条消息（TK-147），默认送给原消息发送者 */
  sendUserInput(text: string, attachments?: Attachment[], replyToSeq?: number): Promise<void>
  /** 主入口 @ 讨论 / 任务 / 阶段后发送（TK-230）：讨论 = 以用户身份回复；任务 = 留言；阶段 = 交 architect（首行 `[关于阶段 P-n]`） */
  /** Roadmap 面板输入框发送（TK-233）：phase 缺省 = 针对整个路线图，交 architect */
  sendToRoadmap(phase: string | undefined, text: string, attachments?: Attachment[]): Promise<void>
  /** viaMention：用 @ 选中对象发的传 true；点「回复」、在详情里发的不传 */
  sendToObject(kind: MentionObjectKind | ConfigTarget['kind'], id: string, text: string, attachments?: Attachment[], viaMention?: boolean): Promise<void>
  /**
   * 主入口 @ 文件后发送（D-74 §4）：paths 是相对仓库根目录的文件路径（只能是 md / html 文档）。已绑定讨论的文件 → 追加回复（已定论的重新打开）；
   * 没有绑定的（含还不存在的）→ 新建绑定该文件的讨论，用户的话是第一条评论。返回涉及的讨论号（与 paths 去重后的顺序一致）
   */
  sendToFiles(paths: string[], text: string, attachments?: Attachment[]): Promise<string[]>
  /** @ 文件补全（D-74 §4）：主工作分支上被 git 跟踪、可以绑定讨论的 md / html 文档（项里带 kind）按路径模糊匹配；输入像一个新文件的路径但文件不存在时带「新建文档」项 */
  repoFileSearch(query: string): Promise<RepoFileSearch>
  /** 批量检查哪些相对路径是项目主工作目录里真实存在的文件（TK-488，只读；越界 / 符号链接逃逸的当作不存在） */
  fileRefsCheck(paths: string[]): Promise<Record<string, boolean>>
  /** 文件预览（TK-488，只读）：不存在 / 越界返回 null */
  filePreview(path: string): Promise<FilePreview | null>
  /** 右栏「文件」页的主工作目录文件树（TK-32，只读；不接受参数——路径只能是当前窗口绑定项目的主工作目录） */
  repoTree(): Promise<RepoTreeResult>
  /** 一个子仓库的文件（路径带子仓库前缀） */
  repoSubTree(repo: string): Promise<RepoTreeResult>
  /** 批量读主工作目录下的若干目录（各一层，读磁盘） */
  fileTreeList(dirs: string[]): Promise<DirListing[]>
  /** 主仓库与子仓库的未提交状态 */
  fileTreeStatus(): Promise<FileTreeStatus>
  /**
   * 文件页正在浏览的目录：主工作目录（检出主工作分支的目录，本机看板 TK-47）与主工作分支。
   * 主工作目录不一定等于项目的仓库目录 repoPath；界面不自己拼这个路径，一律从这里取。主工作目录还没创建时 exists = false。
   */
  integrationDirInfo(): Promise<IntegrationDirInfo>
  /** 在系统文件管理器中显示该文件 */
  fileReveal(path: string): Promise<void>
  /**
   * 文件预览下的输入（TK-488 / 本机看板 D-7）：文件已绑定讨论 → 追加回复；md / html → 新建并绑定该文件的讨论；其他文件 → 新建普通讨论（主题引用文件路径与行号）。
   * 含不可见字符的文件、超过 1MB 的文件不能转为讨论：报错「该文件不能转为讨论：<原因>」。返回讨论号（界面据此切到该讨论）
   */
  sendToFilePreview(path: string, line: number | undefined, text: string, attachments?: Attachment[]): Promise<string>
  /** 讨论绑定仓库文件 / 改路径（文件存在时 app 执行 git mv 并提交）/ 解除绑定（path = null）；返回结果说明 */
  discussionBind(id: string, path: string | null): Promise<string>
  /** 放弃草稿：主题回到仓库文件 */
  discussionDiscardDraft(id: string): Promise<void>
  /** 绑定文件在仓库里的当前版本（「与仓库文件对比」）：md 全文 / text 原文 / html 预览地址；没有绑定或文件不在为 null */
  discussionRepoVersion(id: string): Promise<{ kind: 'md'; content: string } | { kind: 'html'; url: string } | null>
  /**
   * 旧的 text 主题（D-151 起只读）的原文全文：version 缺省 = 当前版本，给了历史版本号则读该版本；
   * 该版本不是 text 格式、或副本不存在时为 null
   */
  discussionTextTopic(id: string, version?: number): Promise<string | null>
  /** 成本统计（TK-72）：按项目 → agent 汇总；金额是按 API 价格估算。 */
  costSummary(query: { range: CostRange; projects?: string[] }): Promise<CostSummary>
  /** 按任务汇总，附调度开销 / 需求与架构 / 未归属。 */
  costByTask(query: { range: CostRange; project?: string }): Promise<CostByTask>
  costTimeline(query: CostTimelineQuery): Promise<CostTimeline>
  /** 订阅 / 取消订阅成本更新（有订阅窗口时后台每 60 秒增量扫描，有新增就推送 costUpdated）。 */
  costRealtime(query: CostRealtimeQuery): Promise<CostRealtime>
  costSubscribe(active: boolean): Promise<void>
  /** 全量重建成本索引（可只重建一个项目）。 */
  costRebuild(project?: string): Promise<void>
  onCostUpdated(cb: () => void): Unsubscribe
  /** 项目图标文件（TK-99）：读取项目仓库中被指定为图标的文件（data URL，按 mtime 缓存）；不是文件图标时返回失败原因 */
  projectIconData(slug: string): Promise<IconDataResult>
  /** 与本项目有关的跨项目话题（界面展示用，只读） */
  crossProjectThreads(slug: string): Promise<XThread[]>
  /**
   * 预览仓库里的某个图片文件（选择器 / 项目设置页）。slug 是已有项目且 repoPath 是它的仓库目录时，在它的主工作目录里找；
   * 项目还不存在（新建项目表单 / 建项目助手，slug 可为空串）时在 repoPath 里找。
   */
  previewIconFile(slug: string, repoPath: string, path: string): Promise<IconDataResult>
  /** 仓库里常见的图标候选（根目录与 resources / assets / public / docs 下文件名含 icon / logo 的图片，最多 20 个）；目录口径同 previewIconFile */
  listIconCandidates(slug: string, repoPath: string): Promise<string[]>
  /** 文件选择对话框（默认目录同 previewIconFile 的目录口径）；选中的文件必须在仓库内。取消返回 undefined */
  pickIconFile(slug: string, repoPath: string): Promise<{ path: string } | { error: string } | undefined>
  /** 打开（或聚焦）状态窗口独立窗口 */
  openCostWindow(): Promise<void>
  /** 状态窗口「运行状态」页的数据（TK-558） */
  getRunStats(q: RunStatsQuery): Promise<RunStats>
  /** 打开某条消息：ref 为 TK-n / D-n / `#seq`（主入口） */
  openRunStatMessage(project: string, ref: string): Promise<void>
  /** 在对应项目的窗口中打开任务详情（项目窗口未打开就先打开） */
  openTaskInProject(project: string, taskId: string): Promise<void>
  /** 保存粘贴的图片（png / jpeg / gif / webp，≤10MB）到项目附件目录，返回绝对路径 */
  saveAttachment(data: Uint8Array, mime: string): Promise<{ path: string; mime: string }>
  /** 读取附件图片为 data URL（时间线缩略图 / 放大预览） */
  readAttachment(path: string): Promise<string>
  /** 用户开始输入（草稿从空变非空）：主进程预唤醒休眠中的 triage / architect / task-manager（TK-295；节流在主进程） */
  userTyping(): Promise<void>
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
  /** 解析路径输入框的原文（~、环境变量、转义，TK-595） */
  resolvePathInput(input: string): Promise<import('../pathInput').PathResolution>
  defaultSessions(): Promise<SessionConfig[]>
  defaultWorktreeRoot(slug: string): Promise<string>
  /** 不属于某个项目事件流的应用级错误（如启动时打开上次项目失败）；先取已有的，再订阅新增。 */
  listAppErrors(): Promise<string[]>
  /** 本窗口打开的项目（每个窗口至多一个项目）；本窗口尚未打开项目时为 null。 */
  getCurrentProject(): Promise<ProjectConfig | null>
  /** 本窗口当前的启动加载状态；没有（无项目窗口 / 已就绪）为 null */
  getLoadingState(): Promise<LoadingState | null>
  /** Git 状态段（只读）；发布分支取自项目配置 */
  getGitSnapshot(): Promise<GitSnapshot>
  /** 任务详情"改动"区块（TK-213）：打开详情时按需取，主进程缓存到分支 / 提交变化；不显示时返回 null */
  getTaskChanges(taskId: string): Promise<TaskChanges | null>
  /** 仓库的本地与远端分支名（新项目表单 / 项目设置里选择发布分支） */
  listRepoBranches(repoPath: string): Promise<string[]>
  /** dir 为 null 时在项目仓库里比较；否则必须是项目的会话 worktree */
  compareGitBranches(dir: string | null, a: string, b: string): Promise<BranchCompare>
  /** git fetch --prune origin（只更新远端跟踪引用） */
  gitFetch(): Promise<void>
  /** 把"无法判定合并提交"的已合并任务手动标为已完成 */
  markTaskReleased(taskId: string): Promise<void>
  /** 用户在任务详情里修改每天时段 / notBefore（TK-106）：schedule 为 null 清除，notBefore 为 null 清除（仅 todo 状态可改 notBefore）；写进展与事件 */
  updateTaskTiming(taskId: string, patch: TaskTimingPatch): Promise<void>
  /** 用户在任务详情修改难度级别（D-40）：不受角色限制；后端写进展与事件，并触发一轮派单 */
  updateTaskDispatch(taskId: string, patch: TaskDispatchPatch): Promise<void>
  /** 派单引擎当前对各项目 todo 任务的等待原因（slug → 任务号 → 原因）；之后的变化经 onDispatchWaits 推送 */
  getDispatchWaits(): Promise<Record<string, Record<string, DispatchWait>>>
  /** 用户让任务先等着（TK-159）：记录要等的讨论 / 原因 */
  setTaskBlocked(taskId: string, waitFor: { discussions?: string[]; reason?: string; note?: string }): Promise<void>
  /** 「现在就做」（D-150）：跳过可以跳过的等待。seen = 用户确认过要跳过的事（WaitItem.key）；按提交时的最新状态核对 */
  startTaskNow(taskId: string, seen: string[]): Promise<StartNowResult>
  /** 路线图阶段（TK-182）：列表 / 阶段统计（计划内完成 vs 计划外插入）/ 创建 / 修改 / 开始阶段（已有 active 阶段时拒绝）/ 设置任务所属阶段（null=回到"随时"通道） */
  listPhases(): Promise<Phase[]>
  /** ⌘P 全局搜索（TK-320）：查当前项目的内存索引；最近访问按项目存在主进程（跨窗口共享），ref 为详情 ref 或 `term:<会话名>` */
  search(query: string, tab: SearchTab): Promise<SearchResult>
  searchRecent(): Promise<SearchHit[]>
  searchRecordRecent(ref: string): Promise<void>
  getPhaseStats(id: string): Promise<PhaseSummaryStats>
  createPhase(input: PhaseCreateInput): Promise<Phase>
  updatePhase(id: string, patch: PhaseUpdatePatch): Promise<Phase>
  startPhase(id: string): Promise<Phase>
  setTaskPhase(taskId: string, phase: string | null): Promise<void>
  /** 用户在任务详情留言（TK-130）：按任务状态路由投递；review 及之后拒绝 */
  addTaskComment(taskId: string, body: string): Promise<void>
  /** monitor（TK-120）：列表（含已归档）/ 详情（脚本、处理要求、历史版本、最近批次）/ 批准 / 回退到历史版本 / 立即重启脚本 */
  listMonitors(): Promise<MonitorView[]>
  getMonitor(name: string): Promise<MonitorDetail>
  approveMonitor(name: string): Promise<MonitorView>
  revertMonitor(name: string, kind: 'script' | 'instructions', version: string): Promise<MonitorView>
  restartMonitor(name: string): Promise<MonitorView>
  /** 用户新建 Monitor（TK-121）：直接视为已批准并启动 */
  createMonitor(input: MonitorCreateInput): Promise<MonitorView>
  /** 修改脚本 / 处理要求 / 启停 / 节流参数（来源记为用户，进历史版本与时间线） */
  updateMonitor(name: string, patch: MonitorUpdateInput): Promise<MonitorView>
  /** 归档（停止脚本与会话，文件保留） */
  archiveMonitor(name: string): Promise<void>
  /** 读取某个历史版本的全文（界面做 diff 预览） */
  readMonitorHistory(name: string, kind: 'script' | 'instructions', version: string): Promise<string>
  /** 计划任务（scheduler）：列表（含已归档）/ 详情 / 启用·停用 / 立即运行 / 归档 */
  listSchedulers(): Promise<Scheduler[]>
  getScheduler(id: string): Promise<Scheduler>
  setSchedulerEnabled(id: string, enabled: boolean): Promise<Scheduler>
  runSchedulerNow(id: string): Promise<{ taskId?: string; skipped?: string }>
  renameScheduler(id: string, name: string): Promise<Scheduler>
  /** 修改触发规则（cron / 时区 / 跳过）与任务模板（标题 / 优先级 / 级别 / 正文），cron 非法时抛错；返回更新后的计划任务（含重算的下次触发） */
  updateScheduler(id: string, patch: SchedulerUpdateInput): Promise<Scheduler>
  archiveScheduler(id: string): Promise<Scheduler>
  /** 加载失败后重试 */
  retryLoading(): Promise<void>
  /** 放弃加载（失败页【打开其他项目】）：清除加载状态，回到项目选择界面 */
  dismissLoading(): Promise<void>
  /** 打开日志目录（加载页【查看日志】） */
  openLogs(): Promise<void>
  onLoadingStage(cb: (state: LoadingState) => void): Unsubscribe
  /** 新增 worker：分配下一个 worker-N，写配置、创建 worktree、启动会话。 */
  /** name：显示名（D-56；缺省按槽位 / 模型自动生成），内部角色名由 app 分配为 w-<编号> */
  addWorker(input: { model: string; modelProvider: string; name?: string; tier?: WorkerTier; contextLimit?: number; profileSlot?: ModelSlot }): Promise<{ role: string }>
  /** 修改会话的模型 / Model Provider；running 为 true 表示会话正在运行，需重启后生效。 */
  /** displayName：带编号会话的显示名（D-56，项目内唯一） */
  updateSession(role: string, patch: { model?: string; modelProvider?: string; tier?: WorkerTier | null; contextLimit?: number | null; profileSlot?: ModelSlot | null; displayName?: string }): Promise<{ running: boolean }>
  /** 临时禁用 / 启用 worker（TK-215）：禁用后不再接受派单，手上任务做完后下线；until（ISO）到点自动恢复，缺省手动启用。 */
  setWorkerDisabled(role: string, input: { disabled: boolean; until?: string; reason?: string }): Promise<void>
  /** 删除 worker-N（有未完成任务时拒绝）；worktree 与分支保留，返回 worktree 路径。 */
  removeWorker(role: string): Promise<{ worktree: string }>
  getSettings(): Promise<SettingsView>
  /** 已启动项目的 slug 集合（TK-180 / TK-186，无序；编号顺序按显示名排） */
  listStartedProjects(): Promise<string[]>
  /** 后台运行中（已启动、没有窗口，D-57）的项目 slug */
  listBackgroundProjects(): Promise<string[]>
  /** 停止项目（D-57；总览与后台项目菜单同此）：有忙碌会话时主进程弹窗确认；停止全部 agent、kill Monitor、关闭该项目的窗口 */
  stopProjectAndClose(slug: string): Promise<ProjectCloseResult>
  /** 打开后台运行中的项目：已有窗口则聚焦，否则新开窗口直接挂回（会话不重启） */
  reopenProject(slug: string): Promise<void>
  /** 合并补丁并保存（值为 null 表示恢复默认）；非法值整体拒绝。返回最新设置 */
  updateSettings(patch: SettingsPatch): Promise<SettingsView>
  /** 手动重新运行 worktree 初始化；失败以 ok=false 返回 */
  rerunWorktreeSetup(role: string): Promise<{ ok: boolean; error?: string }>
  /** 主工作目录的 worktree 初始化状态 */
  integrationSetupView(): Promise<IntegrationSetupView>
  /** 对主工作目录重新运行 worktree 初始化；失败以 ok=false 返回 */
  rerunIntegrationSetup(): Promise<{ ok: boolean; error?: string }>
  /** 在文件管理器里定位主工作目录上次初始化的日志 */
  revealIntegrationSetupLog(): Promise<void>
  /** 修改项目名称 / 目标 / worktree 初始化命令（null 清除）；只影响之后新建的 worktree */
  updateProjectSettings(patch: ProjectSettingsPatch): Promise<ProjectConfig>
  /** 「保存到仓库」状态：读仓库设置文件并与本地比较（D-6 / TK-21） */
  compareRepoProjectSettings(): Promise<RepoSettingsCompareView>
  /** 「保存到仓库」：序列化当前可移植字段写入主工作目录并提交；内容一致返回 commit=null */
  saveRepoProjectSettings(): Promise<RepoSettingsSaveResult>
  /** 「从仓库读取」：应用仓库设置文件的可移植字段；返回应用后的配置与未应用的项 */
  applyRepoProjectSettings(): Promise<RepoSettingsApplyResult>
  /** 「知道了」（本机看板 TK-27）：标记某个问题（issueKey）已知晓，之后它的重复报告不再标红，直到问题解除后再次出现 */
  acknowledgeIssue(issueKey: string): Promise<void>
  /** 把一张 PNG 写进剪贴板（TK-738） */
  copyImage(png: Uint8Array): Promise<void>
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
  listModelProviders(): Promise<string[]>
  /** 把引用某模型 Profile 的项目一键改为使用默认 Profile（TK-332），返回迁移的项目 slug */
  migrateProfileRefsToDefault(name: string): Promise<string[]>
  /** 把密钥变量加密写进密钥库（TK-189 / D-31）：值不落明文，之后界面只显示"已配置" */
  setEnvSecret(key: string, value: string): Promise<void>
  /** 检测 ~/.config/coser/profiles/*.toml（只含文件名、端点与密钥变量名，没有值） */
  listCoserProfiles(): Promise<CoserProfileInfo[]>
  /** 从 coser profile 导入：非敏感项进 profile，密钥值只写密钥库；密钥库已有不同的同名密钥时需 overwriteSecrets */
  importCoserProfile(file: string, opts?: { name?: string; overwriteSecrets?: boolean }): Promise<{ name: string; secretKeys: string[] }>
  /** 测试连接：用该 profile 的 env 向 <BASE_URL>/v1/messages 发一次最小请求 */
  testProfileConnection(name: string): Promise<ConnectionResult>
  /** 智能 Profile（TK-333）：当前网络与确认状态 */
  networkState(): Promise<NetworkStateView>
  /** 主入口 `/` 的可用 skill 列表（TK-337）：项目级 / 用户级 / .agents / 启用的插件；结果在 main 缓存约 30 秒 */
  listSkills(slug: string): Promise<SkillEntry[]>
  /** 用 setup 助手创建的项目当初的创建对话（TK-520）；没有留档返回 null */
  readSetupChat(slug: string): Promise<import('../setupChat').SetupChatLog | null>
  /** 回答 onCloseWindowRequest：handled=true 表示渲染进程已处理（窗口不关）；false 则主进程关闭窗口 */
  windowCloseReply(handled: boolean): Promise<void>
  /** 打开系统设置的「本地网络」隐私页（TK-334） */
  openLocalNetworkSettings(): Promise<void>
  /** 确认某个智能 Profile 在当前网络使用 staticProfile（没有映射 / 改选时保存映射），恢复暂停的会话 */
  networkConfirm(smart: string, staticProfile: string): Promise<NetworkStateView>
  /** 取消确认：终止全部 agent 并退出 app，下次启动时重新确认 */
  networkCancel(): Promise<void>
  /** 浏览器 online / offline 事件：提示主进程立即检测一次网络 */
  networkHint(reason: string): Promise<void>
  onNetworkState(cb: (s: NetworkStateView) => void): Unsubscribe
  /** 外部程序的消息（D-117）：本机级，所有窗口共用一份来源名单 */
  externalSnapshot(): Promise<import('../externalMessages').ExternalSnapshot>
  /** 新来源的确认卡：允许（补发还没过期的那条）/ 拒绝 */
  externalDecide(source: string, allow: boolean): Promise<void>
  externalSetSource(source: string, decision: import('../externalMessages').SourceDecision): Promise<void>
  /** 移除来源：它下次发消息会重新弹确认卡 */
  externalRemoveSource(source: string): Promise<void>
  onExternalChanged(cb: (snap: import('../externalMessages').ExternalSnapshot) => void): Unsubscribe
  /** `flagship` 命令行工具：~/.local/bin/flagship 的状态、安装、移除（不是我们建的一律不动） */
  cliState(): Promise<import('../externalMessages').CliInstallState>
  cliInstall(): Promise<import('../externalMessages').CliInstallState>
  cliUninstall(): Promise<import('../externalMessages').CliInstallState>
  /** 资源与独占锁（TK-492）：本机级，所有项目共用一份 */
  resourceSnapshot(): Promise<import('../resources').ResourceSnapshot>
  /** 待确认的独占申请（每批一张确认卡） */
  resourcePendingList(): Promise<import('../resources').ResourcePendingCard[]>
  /** 确认卡：允许 / 拒绝 / 允许但从明晚开始（对同一批申请整体生效；每次都要确认） */
  resourceDecide(batch: string, decision: import('../resources').ExclusiveDecision): Promise<import('../resources').ExclusiveRequest[]>
  /** 取消一条申请（设置页的队列） */
  resourceCancel(id: string): Promise<import('../resources').ExclusiveRequest>
  /** 切到「随时」前的预览（界面确认用） */
  resourcePreviewAlways(): Promise<import('../resources').AlwaysPreview>
  /** 修改资源定义：独占时段模式、可独占期、让出宽限、到期提醒 */
  resourceUpdateDef(resource: string, patch: { availability?: import('../resources').Availability; exclusiveWindows?: import('../resources').ExclusiveWindow[]; preemptGraceMin?: number; expiryWarnMin?: number }): Promise<import('../resources').ResourceDef>
  /** 调整独占队列顺序（ids 为队列全部申请的新顺序） */
  resourceReorder(resource: string, ids: string[]): Promise<void>
  /** 立即结束独占（二次确认由界面负责）：持锁申请挂起，队列顺延到下一个可独占期；「随时」下改为切到「禁止」 */
  resourceEndNow(resource: string): Promise<void>
  /** 「现在就给」：不等协调者决定（key 见 resourceSnapshot().grants）；硬条件不满足时抛出原因 */
  resourceGrantNow(key: string): Promise<void>
  /** 互斥资源（TK-544）：新建；占用与队列在 resourceSnapshot().mutexes，变化经 onResourceChanged 推送 */
  mutexCreate(input: import('../mutexResources').MutexDefInput): Promise<import('../mutexResources').MutexResourceDef>
  /** 修改；checkCommand 传空字符串清除 */
  mutexUpdate(id: string, patch: Partial<import('../mutexResources').MutexDefInput>): Promise<import('../mutexResources').MutexResourceDef>
  /** 删除；被占用或有任务在等时拒绝 */
  mutexRemove(id: string): Promise<void>
  /** 调整等待顺序：keys 为 `<项目 slug>:<TK-n>`（waiterKey），须包含队列全部任务 */
  mutexReorder(id: string, keys: string[]): Promise<void>
  /** 强制释放（界面二次确认后调用）；没有人使用时报错 */
  mutexForceRelease(id: string): Promise<void>
  /** 试运行占用检查命令（可以是还没保存的）：只返回结果，不改变锁状态与 lastCheck */
  mutexTestCheck(command: string): Promise<import('../mutexResources').MutexCheckResult>
  /** 条件资源（D-136）：定义与状态在 resourceSnapshot().conditions */
  conditionCreate(input: import('../conditionResources').ConditionInput): Promise<import('../conditionResources').ConditionDef>
  conditionUpdate(id: string, patch: Partial<import('../conditionResources').ConditionInput>): Promise<import('../conditionResources').ConditionDef>
  /** 删除；还有未完成的任务依赖时拒绝 */
  conditionRemove(id: string): Promise<void>
  /** 批准 / 拒绝 Architect 提交的脚本；seen 是界面上展示的那份内容 */
  conditionApprove(id: string, seen: import('../conditionResources').ConditionSeen): Promise<void>
  conditionReject(id: string, seen: import('../conditionResources').ConditionSeen): Promise<void>
  /** 试运行（可以是还没保存的脚本）：只返回结果 */
  conditionTest(script: string): Promise<import('../conditionResources').ConditionCheckResult>
  conditionCheckNow(id: string): Promise<void>
  /** app 自动合并（TK-557）：当前项目的合并状态；没有打开项目时返回 null */
  /** 进行中的调研（当前项目）；没有打开项目时为 null */
  researchView(): Promise<import('../research').ResearchView | null>
  researchCancel(id: string): Promise<void>
  onResearch(cb: (view: import('../research').ResearchView) => void): Unsubscribe
  /** 创建项目前：仓库目录里自动找到的子仓库 */
  repoSubRepos(repoPath: string, worktreeRoot?: string): Promise<string[]>
  /** 手工添加前核对；input 是绝对路径或相对仓库目录的路径 */
  subRepoAddCheck(req: { repoPath: string; worktreeRoot?: string; input: string; listed: string[] }): Promise<import('../subRepos').SubRepoAddCheck>
  /** 创建项目前：联网查一个仓库的工作分支，只查不建 */
  repoBranchCheck(req: RepoBranchRequest): Promise<import('../repoBranch').RepoBranchCheck>
  /** 当前项目的子仓库：远端检查、缺不缺、等用户决定的原工作分支，以及列表外新出现的 */
  subReposView(): Promise<import('../subRepos').SubReposView>
  /** 重新扫描：多了的直接加进列表，少了的列出来等确认 */
  subReposRescan(): Promise<import('../subRepos').SubRepoRescan>
  /** 确认后把仓库目录里已经没有的移出列表；不删文件 */
  subReposRemoveGone(paths: string[]): Promise<void>
  /** 重新检查一个子仓库的远端；可以改用别的远端，或按上次拉取的结果继续 */
  subRepoRetry(path: string, opts: { remote?: string; lastFetch?: boolean }): Promise<void>
  /** 以前单独填的工作分支：create = 从它建出和主工作分支同名的分支；否则直接用同名分支 */
  subRepoLegacy(path: string, create: boolean): Promise<void>
  /** 用户确认后：把某个会话目录里的独立克隆换成 worktree，工作区的文件不动 */
  subRepoConvert(path: string, role: string): Promise<void>
  /** 任务改过的子仓库，以及各自是否已合入 */
  taskSubRepos(taskId: string): Promise<import('../subRepos').SubRepoChangeView[]>
  /** 合入后推送工作分支：正在推和最近一次的结果；没有打开项目时为 null */
  branchPushView(): Promise<import('../branchPush').BranchPushView | null>
  branchPushRetry(): Promise<void>
  /** 「合并检查」各开关的配置进度（TK-723） */
  checkSetupView(): Promise<import('../checkSetup').CheckSetupView | null>
  /** 打开 / 关闭；没配置过的交给 Architect 配置。appMerge = 一起打开「app 自动合并」 */
  checkSetupSwitch(key: import('../checkSetup').CheckKey, on: boolean, opts?: { appMerge?: boolean }): Promise<void>
  /** 让 Architect（重新）配置，可以附一句要求 */
  checkSetupConfigure(key: import('../checkSetup').CheckKey, ask?: string): Promise<void>
  checkSetupAct(key: import('../checkSetup').CheckKey, action: import('../checkSetup').CheckAction): Promise<void>
  onCheckSetup(cb: (view: import('../checkSetup').CheckSetupView) => void): Unsubscribe
  onBranchPush(cb: (view: import('../branchPush').BranchPushView) => void): Unsubscribe
  appMergeView(): Promise<import('../appMerge').AppMergeView | null>
  /** 正在执行（或最近一次）的命令输出 */
  appMergeLog(): Promise<import('../appMerge').AppMergeLog | null>
  /** 取消当前合并：任务留在待合并，等手动重试 */
  /** 最近一次合并前验证的输出 */
  verifyLog(): Promise<import('../appMerge').AppMergeLog | null>
  /** 某个任务的合并前验证：正在做的、上次的结果 */
  taskVerify(taskId: string): Promise<import('../verify').TaskVerifyView>
  /** 验证 agent 最近 30 天的考核、漏选和 memory 修改 */
  verifyScore(): Promise<import('../verifyReview').VerifyScoreView>
  /** 退回 app 对验证 agent memory 的一次修改 */
  verifyMemoryRevert(changeId: number): Promise<void>
  appMergeCancel(taskId: string): Promise<void>
  appMergeRetry(taskId: string): Promise<void>
  /** 当前项目的全量测试；没有打开项目时为 null */
  fullTestView(): Promise<import('../fullTest').FullTestView | null>
  /** 正在跑的（或最近一次）命令输出 */
  fullTestLog(): Promise<import('../appMerge').AppMergeLog | null>
  fullTestStart(): Promise<void>
  fullTestCancel(): Promise<void>
  onFullTest(cb: (view: import('../fullTest').FullTestView) => void): Unsubscribe
  onAppMerge(cb: (view: import('../appMerge').AppMergeView) => void): Unsubscribe
  onResourceChanged(cb: (snap: import('../resources').ResourceSnapshot) => void): Unsubscribe
  onResourcePending(cb: (card: import('../resources').ResourcePendingCard) => void): Unsubscribe
  /** agent 操控（TK-356）：本窗口项目的写入类请求（新的在后，含已结束的） */
  agentRequestList(): Promise<AgentRequest[]>
  /** 用户允许 / 拒绝一个待确认请求；允许时由 app 执行，返回处理后的请求 */
  agentRequestDecide(id: string, decision: AgentDecision): Promise<AgentRequest>
  /** 本窗口项目当前有效的 R1 免确认授权 */
  agentGrantList(): Promise<AgentGrant[]>
  agentGrantRevoke(session: string, tool: string): Promise<void>
  /** 请求或授权有变化（本窗口项目） */
  onAgentRequestsChanged(cb: () => void): Unsubscribe
  /** app 自身更新状态；本窗口不是 app 自身项目时为 idle。 */
  /** 当前已打开的项目（含本窗口的）：「移到其他项目…」列出目标（TK-137） */
  listOpenProjects(): Promise<OpenProjects>
  /** 把已发出的用户消息移到另一个已打开项目（TK-137）：原项目标记已移走并通知原收件人作废 */
  moveUserInput(inputSeq: number, targetSlug: string): Promise<void>
  /** 把标记为「接着上一条说」的消息移出那个会话（TK-609），之后不会再被归进去 */
  detachFollowUp(inputSeq: number): Promise<void>
  getUpdateStatus(): Promise<UpdateState>
  /** 手动安装（autoUpdate=false，或构建失败后重试）：弹窗确认后运行安装脚本；取消返回 cancelled。 */
  installUpdate(): Promise<InstallOutcome>
  /** 立即重启 app（安装完成后使新版本生效；有待切换的新版本时同时启动回滚守护）。 */
  relaunchApp(): Promise<void>
  /** 取消本次自动重启 / 刷新（TK-444）：新版本保持待手动重启，横幅仍有立即重启 */
  cancelAutoRestart(): Promise<void>
  /** 阻止系统空闲休眠的当前状态（TK-98）。 */
  getSleepGuard(): Promise<SleepGuardInfo>
  onSleepGuard(cb: (info: SleepGuardInfo) => void): Unsubscribe
  /** 当前运行位置；非正式位置时带警告文案与可切换的已安装版本。 */
  getAppLocation(): Promise<AppLocationInfo>
  /** 当前 app 的代码签名状态（ad-hoc 时界面提醒；TK-220）。 */
  getSigningStatus(): Promise<SigningInfo>
  /** 不再提醒“ad-hoc 签名”。 */
  dismissSigningNotice(): Promise<SigningInfo>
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
  onStartedProjects(cb: (slugs: string[]) => void): Unsubscribe
  /** 后台运行中的项目变化（D-57） */
  onBackgroundProjects(cb: (slugs: string[]) => void): Unsubscribe
  onDispatchWaits(cb: (m: DispatchWaitsPush) => void): Unsubscribe
  onSettingsChanged(cb: (view: SettingsView) => void): Unsubscribe
  /** 重启闸门状态（被输入阻塞 / 倒计时）；所有窗口同步 */
  onRestartGate(cb: (view: GateView) => void): Unsubscribe
  getRestartGate(): Promise<GateView>
  /** 系统过载状态（null = 正常） */
  onSystemLoad(cb: (info: SystemLoadInfo | null) => void): Unsubscribe
  getSystemLoad(): Promise<SystemLoadInfo | null>
  /** 主进程创建子进程次数统计（设置页「高级」查看）；reset=true 时返回后清零 */
  getExecStats(reset?: boolean): Promise<ExecStatsView>
  /** 主工作目录不干净的明细 + 隔离区批次（TK-487）；干净时 detail 为空 */
  integrationDirtyView(): Promise<IntegrationDirtyView>
  /** 把主工作目录的未跟踪文件移到隔离区（界面确认后调用；agent 没有对应工具） */
  integrationQuarantine(): Promise<QuarantineResult>
  /** 恢复隔离区的一个批次（原处有同名文件则拒绝） */
  integrationRestore(batchId: string): Promise<QuarantineBatch>
  /** 首次启动欢迎页（TK-453）：是否该显示（没有「已看过」标记且还没有项目）；看完 / 跳过后写标记 */
  welcomeShouldShow(): Promise<boolean>
  welcomeDismiss(): Promise<void>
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
  /** 帮助菜单「欢迎指南」：重新打开欢迎页（TK-453） */
  onShowWelcome(cb: () => void): Unsubscribe
  /** 应用菜单「帮助 → 帮助面板」：在详情面板打开帮助（TK-458） */
  onShowHelp(cb: () => void): Unsubscribe
  /** 菜单 / 按键 ⌘/：显示 / 关闭快捷键列表 */
  onToggleShortcuts(cb: () => void): Unsubscribe
  /** ⌘. / 菜单「项目设置…」：打开 / 关闭本窗口项目的设置（TK-392） */
  onToggleProjectSettings(cb: () => void): Unsubscribe
  onOpenSearch(cb: () => void): Unsubscribe
  /** 本窗口进入 / 退出全屏（TK-494） */
  onWindowFullScreen(cb: (fullScreen: boolean) => void): Unsubscribe
  /** 主进程请求关闭本窗口（⌘W）：渲染进程决定自己处理（关详情面板）还是让主进程关窗口，必须用 windowCloseReply 回答（TK-341） */
  onCloseWindowRequest(cb: () => void): Unsubscribe
  onUpdateStatus(cb: (state: UpdateState) => void): Unsubscribe
  onSessions(cb: (sessions: SessionRuntime[]) => void): Unsubscribe
  onEvent(cb: (event: FlagshipEvent) => void): Unsubscribe
  onPtyData(cb: (name: string, chunk: string) => void): Unsubscribe
  onTrustTerminalData(cb: (id: string, chunk: string) => void): Unsubscribe
  /** 临时终端结束（检测到信任 / 进程退出 / 用户关闭），进程已清理 */
  onTrustTerminalEnd(cb: (id: string, end: import('../types').TrustTerminalEnd) => void): Unsubscribe
  onSetupAssistantChat(cb: (id: string, ev: import('../setupChat').ChatEvent) => void): Unsubscribe
  onSetupAssistantEnd(cb: (id: string, reason: import('../setupDraft').SetupAssistantEndReason) => void): Unsubscribe
  onSetupAssistantDraft(cb: (id: string, draft: import('../setupDraft').SetupDraft) => void): Unsubscribe
  /** 信任状态变化（创建被未信任拦下时推送，界面显示信任卡片，TK-490） */
  onSetupAssistantTrust(cb: (id: string, status: { trusted: boolean; detail?: string }) => void): Unsubscribe
  onBoardChanged(cb: () => void): Unsubscribe
  onAppError(cb: (message: string) => void): Unsubscribe
  /** 本窗口打开（或切换到）项目后推送；不会推送其他窗口的项目变化。 */
  onProjectChanged(cb: (project: ProjectConfig) => void): Unsubscribe
  /** 本窗口的项目被关闭 / 归档 / 删除（TK-209） */
  onProjectClosed(cb: (slug: string) => void): Unsubscribe
  /** 项目列表变化（TK-209）：重新拉取 listProjects */
  onProjectsChanged(cb: () => void): Unsubscribe
  /** 归档 / 恢复进度（D-69） */
  onArchiveProgress(cb: (p: ArchiveProgress) => void): Unsubscribe
  /** 进行中的归档请求变化（§11） */
  onArchiveRequests(cb: (list: ArchiveRequest[]) => void): Unsubscribe
  /** 归档清单已定论，弹确认框（§11） */
  onArchiveConfirm(cb: (p: ArchiveConfirmPush) => void): Unsubscribe
  /** 跨项目总览有变化（TK-211） */
  onOverviewChanged(cb: () => void): Unsubscribe
  onCoordinator(cb: (ev: CoordinatorPush) => void): Unsubscribe
}
