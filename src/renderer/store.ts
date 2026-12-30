import type { DispatchWait } from '@shared/taskWait'
import { create } from 'zustand'
import { AGENT_NOTIFY_REF_PREFIX } from '@shared/agentControl'
import { boundDiscussionOf } from '@shared/fileRefs'
import type { MonitorView } from '@shared/monitor'
import type { SigningInfo } from '@shared/signing'
import type { DiscussionReads, FormAnswers } from '@flagship/board-core'
import type { SleepGuardInfo, AppLocationInfo, Attachment, Discussion, FlagshipEvent, ProjectConfig, Phase, Scheduler, SessionRuntime, Task } from '@shared/types'
import { IDLE_GATE, type GateView } from '@shared/restartGate'
import type { RestartProgress, RestartScope } from '@shared/restartPlan'
import { EMPTY_LOGIN_VIEW, type LoginView } from '@shared/login'
import type { SystemLoadInfo } from '@shared/types'
import type { SectionId } from './settingsLayout'
import { IDLE_UPDATE, type ReleaseLevel, type ReleaseState, type SessionAction, type SettingsView, type UpdateState } from '@shared/ipc'
import type { BranchCompare, GitSnapshot } from '@shared/git'
import type { HeldMods } from './shortcuts'
import { EMPTY_DETAIL_IMAGES, type DetailImages } from './detailAttachments'
import { isAppPage, escFocusTarget, reduceIntervention, terminalFocusRef, type InterventionState } from './interventionLogic'
import { minShowRemaining, type LoadingState } from '@shared/loading'
import { loadSeen, saveSeen, seenKey } from './commentLogic'
import { applyStartupIntent } from './newProjectLogic'
import { helpRef, monitorRef, PHASE_REF_RE, ROADMAP_REF } from './components/labels'
import { feedBoardChanged, feedEvent, resetFeeds } from './timelineFeed'
import { wantsPanelEvent } from '@shared/timeline'
import { applyEvents, withDraftBlockers, upsertProject } from './storeLogic'
import { EMPTY_MAIN_DRAFT, loadDraft, PERSIST_DEBOUNCE_MS, persistDraft, withMainDraftBlockers, type MainDraft } from './mainDraft'
import { terminalRef, type SearchTab } from '@shared/search'
import { DRAWER_PINNED_KEY, EMPTY_DETAIL_NAV, detailPinTarget, isFocusInDrawer, loadDrawerPinned, pushDetailNav, stepDetailNav, type DetailNav } from './drawerLogic'
import { loadPanelTabFor, resolvePanelTabShortcut, loadMainFoldsFor, saveMainFoldsFor, savePanelTabFor, type PanelTab } from './rightPanelLogic'
import { focusLeaves } from './focusLeave'
import { applyLayoutShortcut, loadPanelsCollapsed, savePanelsCollapsed, type LayoutShortcut, type PanelsCollapsed } from './layoutLogic'

/** 计入「最近访问」的详情引用（TK-320）：任务 / 讨论 / scheduler / 阶段 / worker 设置 / Monitor 设置。 */
const RECENT_REF_RE = /^(?:(?:TK|D|S|P)-\d+|session:.+|monitor:.+)$/
/** 记一次访问（主进程按项目保存、跨窗口共享）；失败只记日志，不打扰用户。 */
function recordRecent(ref: string): void {
  window.flagship.searchRecordRecent(ref).catch((e: unknown) => console.warn('[搜索] 记录最近访问失败：', e))
}

/** 'main' 表示主入口，否则为会话名。 */
export type Selected = 'main' | string

interface UiState {
  projects: ProjectConfig[]
  /** 已启动项目的 slug 集合（TK-180 / TK-186；编号顺序用 orderStartedProjects 按显示名排） */
  startedProjects: string[]
  /** 后台运行中（已启动、没有窗口，D-57）的项目 slug */
  backgroundProjects: string[]
  /** 派单引擎对 todo 任务的等待原因：项目 slug → 任务号 → 原因（D-32） */
  dispatchWaits: Record<string, Record<string, DispatchWait>>
  currentSlug: string | null
  sessions: SessionRuntime[]
  /** 右栏、memory、Roadmap 面板要用的少数事件（@shared/timeline 的 wantsPanelEvent）；时间线的内容见 timelineFeed */
  events: FlagshipEvent[]
  discussions: Discussion[]
  /** 讨论已读状态（TK-306）：讨论 id → 已读到的最新 agent 消息序号 */
  discussionReads: DiscussionReads
  tasks: Task[]
  /** 当前项目的计划任务（含已归档，界面按需过滤） */
  schedulers: Scheduler[]
  /** 路线图阶段（TK-183） */
  phases: Phase[]
  /** 当前项目的 Monitor（含已归档，界面按需过滤） */
  monitors: MonitorView[]
  /** 每次看板数据变化 +1，供看板组件（Task 13）触发重新拉取。 */
  boardRev: number
  selected: Selected
  /** 详情抽屉当前展示的引用：讨论 `D-n`、任务 `TK-n`、Worker `session:<会话名>`。 */
  detailRef: string | null
  /** 详情面板的浏览历史（TK-459）：stack 为依次打开的对象，index 指向当前；restore = 本次是后退 / 前进到达（恢复滚动位置） */
  detailNav: DetailNav
  /** 详情面板钉住（分屏模式，TK-341）：钉住后面板与中栏左右并排，不因点击面板外收起；持久化，重启后恢复 */
  detailPinned: boolean
  /** 快捷键请求的聚焦（TK-154）：'main' 为主入口输入框，否则为详情引用（聚焦其回复 / 留言框）；输入框聚焦后清除。 */
  focusRequest: { ref: string; seq: number } | null
  /** 快捷键列表弹层是否打开（TK-170） */
  shortcutsOpen: boolean
  closeShortcuts(): void
  /** 首次启动欢迎页（TK-453）：首次启动自动打开，帮助菜单「欢迎指南」可重新打开；关闭时写「已看过」标记 */
  welcomeOpen: boolean
  closeWelcome(): void
  /** 在详情面板打开帮助（TK-458）；anchor = 定位到的条目锚点 */
  openHelp(anchor?: string): void
  /** ⌘P 全局搜索浮层（TK-320）：null 为关闭，否则为打开时预选的页签；seq 每次打开 +1（已打开时再按 ⌘P 重新聚焦） */
  search: { tab: SearchTab; seq: number } | null
  openSearch(tab?: SearchTab): void
  closeSearch(): void
  /** 正在按住的修饰键（超过 400ms 才有值，用于显示快捷键提示）；null 为不显示。 */
  heldMods: HeldMods | null
  /** 快捷键的一句话提示（如 ⌘D 没有等待回答的讨论），约 2.5 秒后由提醒条清除；null 为不显示 */
  questionHint: string | null
  setQuestionHint(text: string | null): void
  /** 讨论回复框 / 任务留言框待发送的图片（TK-168），键同 drafts；随草稿保留在内存里，发送后清除。 */
  detailImages: Record<string, DetailImages>
  /** 讨论回复草稿（按讨论 id），面板收起后仍保留；未发送的草稿计为未提交内容。 */
  drafts: Record<string, string>
  /** 任务留言已读水位（键见 commentLogic.seenKey） */
  commentSeen: Record<string, number>
  markCommentsSeen(taskId: string, n: number): void
  /** 主入口输入框草稿（按项目 slug）：切换页面、重启后恢复，有内容时计入「未提交内容」 */
  mainDrafts: Record<string, MainDraft>
  newProjectOpen: boolean
  /** 项目设置面板（中间区域）是否打开 */
  projectSettingsOpen: boolean
  /** 应用设置（Cmd+,）：设置页是否打开 + 最近一次从主进程取到的设置视图 */
  settingsOpen: boolean
  /** 打开设置时指定的分区；seq 每次递增，设置页据此切页（TK-493） */
  settingsGoto: { section: SectionId; seq: number; itemId?: string } | null
  settings: SettingsView | null
  /** 关闭窗口 / 退出时正在停止 agent */
  stopping: boolean
  /** 系统过载（null = 正常）：界面顶部提示，由 main 推送 */
  systemLoad: SystemLoadInfo | null
  /** agent 需要重新登录的流程状态（确认框 / 顶部条），由 main 推送 */
  login: LoginView
  /** 批量重启确认框的范围（null = 未打开） */
  restartDialog: RestartScope | null
  /** 临时禁用 worker 对话框（TK-215）：目标 worker 的角色；null = 关闭 */
  disableDialog: string | null
  /** 删除项目对话框（TK-209）：要删除的项目 slug；null 为关闭 */
  deleteDialog: string | null
  /** 主工作目录隔离区对话框（TK-487）：是否打开 */
  quarantineDialog: boolean
  /** 归档 / 恢复弹窗（D-69，TK-372）：archive = 预检确认并归档，restore = 已归档项目的恢复 */
  archiveDialog: { slug: string; mode: 'archive' | 'restore' } | null
  /** 批量重启进度（左栏显示） */
  restartProgress: RestartProgress | null
  /** 重启闸门（被输入阻塞 / 倒计时），由 main 判定、所有窗口同步 */
  restartGate: GateView
  /** 阻止系统空闲休眠的状态（TK-98）；未取到为 null */
  sleepGuard: SleepGuardInfo | null
  appErrors: string[]
  /** 启动加载状态（main 按窗口推送）；null = 不显示加载页 */
  loading: LoadingState | null
  /** 加载页首次显示的时间（用于最短显示 / 超时判断） */
  loadingShownAt: number | undefined
  /** 用户点了【跳过等待】 */
  loadingSkipped: boolean
  /** 当前项目的看板数据（事件 / 讨论 / 任务）是否已载入；未载入时时间线显示骨架屏 */
  boardLoaded: boolean
  /** Git 状态段 */
  git: { snapshot: GitSnapshot | null; error: string | null; refreshing: boolean; fetching: boolean }
  refreshGit(): Promise<void>
  fetchGit(): Promise<void>
  compareGit(dir: string | null, a: string, b: string): Promise<BranchCompare>
  /** 终端干预（TK-87）：正在干预的会话名；null = 全部只读。不持久化。 */
  intervening: InterventionState
  startIntervene(name: string): Promise<void>
  endIntervene(): void
  skipLoading(): void
  retryLoading(): Promise<void>
  dismissLoading(): Promise<void>
  openLogs(): Promise<void>
  /** 增删 worker 后的提示（其他会话需重启才能看到新名单），可一键重启全部会话。 */
  /** app 自身有新版本（仅 app 自身项目的窗口会收到）。 */
  updateState: UpdateState
  /** app 运行位置（非正式位置时显示警告横幅）；未取到为 null */
  appLocation: AppLocationInfo | null
  /** app 代码签名状态（TK-220）；取不到为 null */
  signing: SigningInfo | null
  dismissSigningNotice(): Promise<void>
  switchToInstalled(): Promise<void>
  /** 发布状态（develop 有未发布的提交 / 发布中 / 完成 / 失败），仅 app 自身项目的窗口会收到。 */
  releaseState: ReleaseState
  startRelease(level: ReleaseLevel): Promise<void>
  dismissRelease(): Promise<void>
  /** 有未提交输入或进行中提交的输入框（键 → 占用）；非空时 app 自动重启会等待。 */
  restartBlockers: ReadonlySet<string>
  setRestartBlocker(key: string, active: boolean): void

  init(): () => void
  switchProject(slug: string): Promise<void>
  select(selected: Selected): void
  /** 打开详情并把焦点移到详情面板：协调者浮动窗口随之关闭（TK-650）。程序自动打开用 openDetailSilently */
  openDetail(ref: string): void
  /** 打开详情但不动协调者浮动窗口（程序自动打开或刷新详情，不是用户操作） */
  openDetailSilently(ref: string): void
  /** 打开某个对象（D-n / TK-n / S-n / M-n / P-n）的详情；给了 seq 则定位到那条消息 */
  openObject(object: string, seq?: number): void
  /** 详情要定位到的消息；详情处理后清空 */
  detailJump: { object: string; seq: number } | null
  clearDetailJump(): void
  /** 没提交的选择题答案（键 = 讨论编号:题目位置）：主时间线和讨论详情共用 */
  formDrafts: Record<string, FormDraft>
  setFormDraft(key: string, draft: FormDraft | undefined): void
  /** 要滚动到的主入口消息 seq（状态窗口点开某条消息，TK-558）；主入口处理后清空 */
  mainJump: number | null
  clearMainJump(): void
  /** 详情面板后退 / 前进一步（不能走时什么也不做） */
  detailGo(dir: 'back' | 'forward'): void
  closeDetail(): void
  /** 异步操作返回后跳到 to（null = 关闭）；面板已经不在发起时的 from 上就不动（TK-690） */
  followDetail(from: string | null, to: string | null): void
  setDetailPinned(on: boolean): void
  /** 切换当前详情面板的 Pin（讨论 / 文档，TK-354）；没有 Pin 功能时返回 false、什么也不做。 */
  toggleDetailPin(): boolean
  /** 关闭详情面板并取消钉住，按 Esc 的规则把焦点放回（主入口输入框 / 干预中的终端 / 只读终端回主入口；TK-322、TK-341 的 ⌘W） */
  closeDetailRestoringFocus(): void
  /** 分屏模式下把焦点移到左栏（主入口输入框 / 终端）或右栏（详情面板），TK-341 */
  focusPane(side: 'left' | 'right'): void
  /** 请求聚焦输入框（'main' 或详情引用）；对应输入框挂载 / 变化后会聚焦并调用 {@link clearFocus}。 */
  requestFocus(ref: string): void
  clearFocus(ref: string): void
  setHeldMods(held: HeldMods | null): void
  /** 左右侧栏是否收起（TK-405）；持久化到 localStorage */
  panelsCollapsed: PanelsCollapsed
  /** 收放左栏 / 右栏 / 两边（⌘J / ⌘K / ⇧F12 与栏顶部按钮） */
  togglePanels(action: LayoutShortcut): void
  /** 右栏当前页签（TK-512）：按项目记忆，没有取过的项目读 localStorage；切换时写回 */
  rightTabs: Record<string, PanelTab>
  setRightTab(slug: string, tab: PanelTab): void
  /** 父任务分组的折叠记录，按项目（任务号 → 是否收起）；没取过的项目读 localStorage */
  mainFolds: Record<string, Record<string, boolean>>
  setMainFold(slug: string, taskId: string, collapsed: boolean): void
  /** 页签快捷键（⇧⌘B / G / F）：当前页签且右栏展开 → 收起右栏；否则展开右栏并切到该页签 */
  pressPanelTab(tab: PanelTab): void
  setDraft(id: string, text: string): void
  /** 以最新的图片状态为准修改某输入框的待发送图片（粘贴是异步的，不能用渲染时的快照） */
  patchDetailImages(key: string, fn: (cur: DetailImages) => DetailImages): void
  clearDetailImages(key: string): void
  /** 修改某项目的主入口草稿（合并字段），防抖写入 localStorage */
  patchMainDraft(slug: string, patch: Partial<MainDraft>): void
  /** 发送成功后清空该项目的主入口草稿（内存与 localStorage） */
  clearMainDraft(slug: string): void
  /** 从 localStorage 载入该项目的草稿（内存里已有则不动）；返回载入的草稿 */
  loadMainDraft(slug: string): MainDraft | undefined
  /** 立即写出所有待写的草稿（窗口关闭 / 重启前） */
  flushMainDrafts(): void
  /** 回复/改状态后主动重新拉取看板（不等推送）。 */
  refreshBoard(): Promise<void>
  /** Pin / 取消 Pin 讨论（TK-91）：写入后立即刷新看板 */
  setDiscussionPinned(id: string, pinned: boolean): Promise<void>
  /** 显示新项目表单。 */
  openNewProject(): void
  openProjectSettings(): void
  openSettings(): void
  /** 打开全局设置并落在指定分区（顶部资源状态条等入口，TK-493） */
  openSettingsAt(section: SectionId, itemId?: string): void
  /** 项目设置页要定位到的项（⌘P 选中设置时） */
  projectSettingsGoto: { itemId: string; seq: number } | null
  openProjectSettingsAt(itemId: string): void
  openRestartDialog(scope: RestartScope): void
  closeRestartDialog(): void
  openDisableDialog(role: string): void
  closeDisableDialog(): void
  openArchiveDialog(slug: string, mode: 'archive' | 'restore'): void
  closeArchiveDialog(): void
  openQuarantineDialog(): void
  closeQuarantineDialog(): void
  openDeleteDialog(slug: string): void
  closeDeleteDialog(): void
  /** 停止项目（D-57）：有忙碌会话时主进程弹窗确认；本窗口随后被主进程关闭 */
  stopProjectAndClose(slug: string): Promise<void>
  closeSettings(): void
  closeProjectSettings(): void
  closeNewProject(): void
  reportError(message: string): void
  dismissAppError(message: string): void
  restartAllSessions(): Promise<void>
  installUpdate(): Promise<void>
  relaunchApp(): Promise<void>
  cancelAutoRestart(): Promise<void>
  dismissUpdateNotice(): Promise<void>
  sessionAction(role: string, action: SessionAction): Promise<void>
  sendUserInput(text: string, attachments?: Attachment[], replyToSeq?: number): Promise<void>
  resendInput(inputSeq: number): Promise<void>
  refreshProjects(): Promise<void>
}

/** 没提交的选择题答案 */
export interface FormDraft {
  answers: FormAnswers
  note: string
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 主入口草稿的防抖写入（每个项目一个定时器）。 */
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
function cancelPersist(slug: string): void {
  const t = persistTimers.get(slug)
  if (t !== undefined) clearTimeout(t)
  persistTimers.delete(slug)
}
function schedulePersist(slug: string, get: () => UiState): void {
  cancelPersist(slug)
  persistTimers.set(
    slug,
    setTimeout(() => {
      persistTimers.delete(slug)
      persistDraft(localStorage, slug, get().mainDrafts[slug])
    }, PERSIST_DEBOUNCE_MS)
  )
}

/** 把钉住偏好写进本地存储（存储不可用时只在本次会话内有效）。 */
function persistDrawerPinned(on: boolean): void {
  try {
    if (on) localStorage.setItem(DRAWER_PINNED_KEY, '1')
    else localStorage.removeItem(DRAWER_PINNED_KEY)
  } catch {
    /* 存储不可用：本次会话内有效 */
  }
}

/** 看板加载的请求序号：refreshBoard 只采纳最后发起的那次结果。 */
let boardLoadSeq = 0

/** 「打开设置并落在某页」请求的序号：每次递增，设置页据此判断是不是新请求 */
let settingsGotoSeq = 0

export const useStore = create<UiState>((set, get) => {
  /** 载入当前项目的事件与讨论；失败要响。 */
  async function loadProjectData(): Promise<void> {
    try {
      const api = window.flagship
      const [events, discussions, discussionReads, tasks, schedulers, monitors, phases] = await Promise.all([api.panelEvents(), api.listDiscussions(), api.discussionReads(), api.listTasks(), api.listSchedulers(), api.listMonitors(), api.listPhases()])
      set((s) => applyEvents(s, events))
      set((s) => ({ discussions, discussionReads, tasks, schedulers, monitors, phases, boardRev: s.boardRev + 1 }))
    } catch (e) {
      get().reportError(`加载项目数据失败：${errMsg(e)}`)
    } finally {
      set({ boardLoaded: true })
    }
  }

  let readyTimer: ReturnType<typeof setTimeout> | undefined
  /** 收到加载状态：首次显示记时；ready 后补足最短显示时间再收起。 */
  function applyLoading(state: LoadingState): void {
    clearTimeout(readyTimer)
    set((s) => ({ loading: state, loadingShownAt: s.loadingShownAt ?? Date.now() }))
    if (state.stage === 'ready' && state.error === undefined) {
      readyTimer = setTimeout(() => set({ loading: null, loadingShownAt: undefined, loadingSkipped: false }), minShowRemaining(get().loadingShownAt, Date.now()))
    }
  }

  return {
    projects: [],
    startedProjects: [],
    backgroundProjects: [],
    dispatchWaits: {},
    currentSlug: null,
    sessions: [],
    events: [],
    discussions: [],
    discussionReads: {},
    tasks: [],
    schedulers: [],
    phases: [],
    monitors: [],
    boardRev: 0,
    selected: 'main',
    detailRef: null,
    detailNav: EMPTY_DETAIL_NAV,
    panelsCollapsed: loadPanelsCollapsed({ getItem: (k) => localStorage.getItem(k) }),
    rightTabs: {},
    mainFolds: {},
    detailPinned: loadDrawerPinned({ getItem: (k) => localStorage.getItem(k) }), // 无 localStorage（单测环境 / 存储被禁）时 loadDrawerPinned 内部捕获并按未钉住处理
    focusRequest: null,
    shortcutsOpen: false,
    closeShortcuts() {
      set({ shortcutsOpen: false })
    },
    welcomeOpen: false,
    openHelp(anchor) {
      get().openDetail(helpRef(anchor))
    },
    closeWelcome() {
      set({ welcomeOpen: false })
      void window.flagship.welcomeDismiss().catch(() => undefined)
    },
    search: null,
    openSearch(tab = 'all') {
      if (get().currentSlug === null) return
      set((s) => ({ search: { tab, seq: (s.search?.seq ?? 0) + 1 }, shortcutsOpen: false }))
    },
    closeSearch() {
      set({ search: null })
    },
    heldMods: null,
    questionHint: null,
    setQuestionHint(questionHint) {
      set({ questionHint })
    },
    drafts: {},
    detailImages: {},
    formDrafts: {},
    detailJump: null,
    commentSeen: loadSeen(),
    mainDrafts: {},
    newProjectOpen: false,
    projectSettingsOpen: false,
    settingsOpen: false,
    settingsGoto: null,
    settings: null,
    stopping: false,
    systemLoad: null,
    login: EMPTY_LOGIN_VIEW,
    restartDialog: null,
    disableDialog: null,
    deleteDialog: null,
    quarantineDialog: false,
    archiveDialog: null,
    restartProgress: null,
    restartGate: { gate: IDLE_GATE },
    sleepGuard: null,
    appErrors: [],
    loading: null,
    loadingShownAt: undefined,
    loadingSkipped: false,
    intervening: null,
    async startIntervene(name) {
      try {
        await window.flagship.setIntervention(name)
        set((st) => ({ intervening: reduceIntervention(st.intervening, { type: 'enter', session: name }) }))
      } catch (e) {
        get().reportError(`进入干预失败（${name}）：${errMsg(e)}`)
      }
    },
    endIntervene() {
      if (get().intervening === null) return
      set((st) => ({ intervening: reduceIntervention(st.intervening, { type: 'end' }) }))
      window.flagship.setIntervention(null).catch((e: unknown) => get().reportError(`结束干预失败：${errMsg(e)}`))
    },
    boardLoaded: true,
    git: { snapshot: null, error: null, refreshing: false, fetching: false },
    async refreshGit() {
      if (get().git.refreshing) return
      set((s) => ({ git: { ...s.git, refreshing: true } }))
      try {
        const snapshot = await window.flagship.getGitSnapshot()
        set((s) => ({ git: { ...s.git, snapshot, error: null, refreshing: false } }))
      } catch (e) {
        set((s) => ({ git: { ...s.git, error: errMsg(e), refreshing: false } }))
      }
    },
    async fetchGit() {
      if (get().git.fetching) return
      set((s) => ({ git: { ...s.git, fetching: true } }))
      try {
        await window.flagship.gitFetch()
        set((s) => ({ git: { ...s.git, fetching: false } }))
      } catch (e) {
        set((s) => ({ git: { ...s.git, fetching: false, error: `fetch 失败：${errMsg(e)}` } }))
        return
      }
      await get().refreshGit()
    },
    compareGit: (dir, a, b) => window.flagship.compareGitBranches(dir, a, b),
    skipLoading() {
      set({ loadingSkipped: true })
    },
    async retryLoading() {
      try {
        set({ loadingSkipped: false })
        await window.flagship.retryLoading()
      } catch (e) {
        get().reportError(`重试失败：${errMsg(e)}`)
      }
    },
    async dismissLoading() {
      try {
        await window.flagship.dismissLoading()
      } catch (e) {
        get().reportError(errMsg(e))
      }
      clearTimeout(readyTimer)
      set({ loading: null, loadingShownAt: undefined, loadingSkipped: false })
    },
    async openLogs() {
      try {
        await window.flagship.openLogs()
      } catch (e) {
        get().reportError(`打开日志目录失败：${errMsg(e)}`)
      }
    },
    updateState: IDLE_UPDATE,
    appLocation: null,
    signing: null,
    async dismissSigningNotice() {
      try {
        set({ signing: await window.flagship.dismissSigningNotice() })
      } catch (e) {
        get().reportError(`保存“不再提醒”失败：${errMsg(e)}`)
      }
    },
    async switchToInstalled() {
      try {
        await window.flagship.switchToInstalled()
      } catch (e) {
        get().reportError(`切换到已安装版本失败：${errMsg(e)}`)
      }
    },
    releaseState: { phase: 'idle' },
    restartBlockers: new Set<string>(),
    setRestartBlocker(key, active) {
      set((s) => {
        if (s.restartBlockers.has(key) === active) return s
        const next = new Set(s.restartBlockers)
        if (active) next.add(key)
        else next.delete(key)
        return { restartBlockers: next }
      })
    },

    init() {
      const api = window.flagship
      // 首次启动（没有「已看过」标记且还没有项目）显示欢迎页；老用户升级后不会弹
      void api
        .welcomeShouldShow()
        .then((show) => show && set({ welcomeOpen: true }))
        .catch(() => undefined)
      /** 本窗口的项目变化（含启动恢复、创建项目、切换项目）：换项目则重置视图并重新载入。 */
      const applyProject = (project: ProjectConfig): void => {
        const changed = get().currentSlug !== project.slug
        // 换项目会收起详情面板：同时取消钉住（TK-363）
        if (changed) {
          persistDrawerPinned(false)
          resetFeeds()
        }
        set((s) => ({
          projects: upsertProject(s.projects, project),
          currentSlug: project.slug,
          ...(changed ? { selected: 'main', detailRef: null, detailNav: EMPTY_DETAIL_NAV, detailPinned: false, focusRequest: null, drafts: {}, detailImages: {}, formDrafts: {}, detailJump: null, restartBlockers: withMainDraftBlockers(withDraftBlockers(s.restartBlockers, {}), s.mainDrafts), events: [], discussions: [], discussionReads: {}, tasks: [], schedulers: [], monitors: [], phases: [], newProjectOpen: false, projectSettingsOpen: false, boardLoaded: false, login: EMPTY_LOGIN_VIEW, git: { snapshot: null, error: null, refreshing: false, fetching: false } } : {})
        }))
        if (changed) {
          get().loadMainDraft(project.slug) // 恢复该项目上次没发出的主入口草稿（切换项目 / 重启后）
          void loadProjectData()
          // 通知点击新建的窗口：项目就绪后取走暂存的详情引用。
          void api
            .getPendingDetail()
            .then((ref) => ref && get().openDetailSilently(ref))
            .catch(() => undefined)
        }
      }
      /** 本窗口的项目被关闭 / 归档 / 删除（TK-209）：回到"未打开项目"并清空该项目的视图数据。 */
      const applyClosed = (slug: string): void => {
        if (get().currentSlug !== slug) return
        resetFeeds()
        persistDrawerPinned(false)
        set((s) => ({ currentSlug: null, selected: 'main', detailRef: null, detailNav: EMPTY_DETAIL_NAV, detailPinned: false, focusRequest: null, drafts: {}, detailImages: {}, formDrafts: {}, detailJump: null, restartBlockers: withMainDraftBlockers(withDraftBlockers(s.restartBlockers, {}), s.mainDrafts), events: [], discussions: [], discussionReads: {}, tasks: [], schedulers: [], monitors: [], phases: [], sessions: [], projectSettingsOpen: false, boardLoaded: false, login: EMPTY_LOGIN_VIEW, git: { snapshot: null, error: null, refreshing: false, fetching: false } }))
      }
      // 窗口（重新）加载：主进程按窗口记录的干预状态不持久化，这里先复位。
      api.setIntervention(null).catch(() => undefined)
      const unsubs = [
        api.onProjectChanged(applyProject),
        api.onProjectClosed((slug) => {
          applyClosed(slug)
          void get().refreshProjects()
        }),
        api.onProjectsChanged(() => void get().refreshProjects()),
        api.onLoadingStage(applyLoading),
        api.onOpenDetail((ref) => {
          // agent 操控的系统通知（TK-356）：只需打开项目窗口，确认弹窗自己会出现
          if (ref && !ref.startsWith(AGENT_NOTIFY_REF_PREFIX)) get().openDetailSilently(ref)
        }),
        api.onUpdateStatus((updateState) => set({ updateState })),
        api.onSettingsChanged((settings) => set({ settings })),
        api.onStopping((stopping) => set({ stopping })),
        api.onRestartProgress((restartProgress) => set({ restartProgress })),
        api.onSystemLoad((systemLoad) => set({ systemLoad })),
        api.onLoginState((login) => {
          // 流程刚进入"等待登录"：中栏切到执行登录的会话终端，用户好直接操作。
          const before = new Set(get().login.profiles.filter((p) => p.phase === 'waiting').map((p) => p.profile))
          const entered = login.profiles.find((p) => p.phase === 'waiting' && !before.has(p.profile))
          set({ login })
          if (entered?.runner) get().select(entered.runner)
        }),
        api.onOpenRestartDialog(() => get().openRestartDialog({ kind: 'all' })),
        api.onRestartGate((restartGate) => set({ restartGate })),
        api.onSleepGuard((sleepGuard) => set({ sleepGuard })),
        api.onStartedProjects((startedProjects) => {
          set({ startedProjects })
          // 别的窗口新建了项目：本窗口的项目列表里还没有它，⌃数字 与项目菜单编号会缺项，刷新一次
          const known = new Set(get().projects.map((p) => p.slug))
          if (startedProjects.some((slug) => !known.has(slug))) void get().refreshProjects()
        }),
        api.onBackgroundProjects((backgroundProjects) => set({ backgroundProjects })),
        api.onDispatchWaits(({ slug, waits }) => set((s) => ({ dispatchWaits: { ...s.dispatchWaits, [slug]: waits } }))),
        api.onOpenSettings(() => get().openSettings()),
        api.onToggleShortcuts(() => set((s) => ({ shortcutsOpen: !s.shortcutsOpen }))),
        api.onShowHelp(() => get().openHelp()),
        api.onShowWelcome(() => set({ welcomeOpen: true, shortcutsOpen: false })),
        // ⌘.：打开 / 关闭当前项目的设置；没有打开项目（项目选择页 / 新建项目页）或全局设置开着时不生效（TK-392）
        api.onToggleProjectSettings(() => {
          const st = get()
          if (st.currentSlug === null || st.settingsOpen) return
          if (st.projectSettingsOpen) st.closeProjectSettings()
          else st.openProjectSettings()
        }),
        api.onOpenSearch(() => get().openSearch()),
        // ⌘W（TK-341）：焦点在详情面板内 → 取消钉住并关闭面板、窗口不关；否则让主进程关窗口
        api.onCloseWindowRequest(() => {
          const inDrawer = get().detailRef !== null && isFocusInDrawer(document.activeElement)
          if (inDrawer) {
            get().closeDetailRestoringFocus()
            focusLeaves() // 焦点回到主入口（TK-650）
          }
          void api.windowCloseReply(inDrawer)
        }),
        api.onReleaseStatus((releaseState) => set({ releaseState })),
        api.onSessions((sessions) => set({ sessions })),
        api.onEvent((event) => {
          feedEvent(event)
          set((s) => (wantsPanelEvent(s.events, event) ? applyEvents(s, [event]) : s))
        }),
        api.onBoardChanged(() => {
          feedBoardChanged()
          void get().refreshBoard()
        }),
        api.onAppError((message) => get().reportError(message))
      ]
      void (async () => {
        try {
          const errors = await api.listAppErrors()
          set((s) => ({ appErrors: [...errors, ...s.appErrors.filter((m) => !errors.includes(m))] }))
          void api
            .getSystemLoad()
            .then((systemLoad) => set({ systemLoad }))
            .catch(() => undefined)
          void api
            .getLoginState()
            .then((login) => set({ login }))
            .catch(() => undefined) // 窗口还没有项目时会报错，忽略
          void api
            .getSleepGuard()
            .then((sleepGuard) => set({ sleepGuard }))
            .catch(() => undefined)
          void api
            .getRestartGate()
            .then((restartGate) => set({ restartGate }))
            .catch(() => undefined)
          void api
            .getAppLocation()
            .then((appLocation) => set({ appLocation }))
            .catch(() => undefined) // 取不到就不显示横幅
          void api
            .getSigningStatus()
            .then((signing) => set({ signing }))
            .catch(() => undefined)
          void api
            .getDispatchWaits()
            .then((dispatchWaits) => set({ dispatchWaits }))
            .catch(() => undefined) // 取不到就先用本地推算，推送到来后会补上
          void api
            .listBackgroundProjects()
            .then((backgroundProjects) => set({ backgroundProjects }))
            .catch(() => undefined) // 取不到就不标“后台运行中”，推送到来后会补上
          void api
            .listStartedProjects()
            .then((startedProjects) => set({ startedProjects }))
            .catch(() => undefined) // 取不到就没有 ⌃数字 编号，推送到来后会补上
          void api
            .getSettings()
            .then((settings) => set({ settings }))
            .catch(() => undefined) // 终端字体等缺省即可，设置页打开时会再取并报错
          const [projects, sessions, current, updateState, releaseState] = await Promise.all([
            api.listProjects(),
            api.getSessions(),
            api.getCurrentProject(),
            api.getUpdateStatus(),
            api.getReleaseStatus()
          ])
          set((s) => ({ projects, sessions: s.sessions.length > 0 ? s.sessions : sessions, updateState, releaseState }))
          void api
            .getLoadingState()
            .then((state) => state && applyLoading(state))
            .catch(() => undefined)
          if (current) applyProject(current)
          // ⌘⇧N 新建的窗口：直接进入新建项目表单；用过即清掉 hash，刷新页面不再重复弹出。
          if (applyStartupIntent(location.hash, current !== null, () => get().openNewProject())) history.replaceState(null, '', location.pathname + location.search)
        } catch (e) {
          get().reportError(`初始化失败：${errMsg(e)}`)
        }
      })()
      // 输入框占用状态变化时告知主进程（任一窗口有未提交输入，自动重启就等待；全部干净后立即重启）。
      let lastBlocked = false
      const stopBlockerSync = useStore.subscribe((s) => {
        const blocked = s.restartBlockers.size > 0
        if (blocked === lastBlocked) return
        lastBlocked = blocked
        api.reportRestartBlocked(blocked).catch(() => undefined)
      })
      // 其他窗口可能新建了项目：本窗口回到前台时刷新项目列表。
      const onFocus = (): void => void get().refreshProjects()
      window.addEventListener('focus', onFocus)
      // 窗口关闭 / app 重启前把防抖中的草稿立即写出（TK-68）。
      const onUnload = (): void => get().flushMainDrafts()
      window.addEventListener('beforeunload', onUnload)
      window.addEventListener('pagehide', onUnload)
      return () => {
        window.removeEventListener('beforeunload', onUnload)
        window.removeEventListener('pagehide', onUnload)
        unsubs.forEach((u) => u())
        stopBlockerSync()
        window.removeEventListener('focus', onFocus)
        clearTimeout(readyTimer)
      }
    },

    async refreshProjects() {
      try {
        set({ projects: await window.flagship.listProjects() })
      } catch (e) {
        get().reportError(`加载项目列表失败：${errMsg(e)}`)
      }
    },

    async switchProject(slug) {
      try {
        await window.flagship.switchProject(slug)
      } catch (e) {
        get().reportError(`打开项目 ${slug} 失败：${errMsg(e)}`)
        return
      }
      // 视图重置与数据载入由 onProjectChanged 推送驱动（TK-253：项目已在其他窗口打开时主进程只聚焦那个窗口；没打开且本窗口已有项目时新开窗口，本窗口不变）；这里只兜底刷新会话。
      try {
        set({ sessions: await window.flagship.getSessions() })
      } catch (e) {
        get().reportError(`加载会话失败：${errMsg(e)}`)
      }
    },

    select(selected) {
      set({ selected, newProjectOpen: false, projectSettingsOpen: false, settingsOpen: false })
      if (selected !== 'main' && !isAppPage(selected)) recordRecent(terminalRef(selected))
    },
    mainJump: null,
    clearMainJump() {
      set({ mainJump: null })
    },
    openObject(object, seq) {
      const m = /^M-(\d+)$/.exec(object)
      const monitor = m ? get().monitors.find((x) => x.config.monitorId === Number(m[1])) : undefined
      if (m && !monitor) return get().reportError(`${object} 不存在或已归档`)
      get().openDetail(monitor ? monitorRef(monitor.name) : PHASE_REF_RE.test(object) ? ROADMAP_REF : object)
      if (seq !== undefined) set({ detailJump: { object, seq } })
    },
    clearDetailJump() {
      set({ detailJump: null })
    },
    setFormDraft(key, draft) {
      set((s) => {
        const formDrafts = { ...s.formDrafts }
        if (draft === undefined) delete formDrafts[key]
        else formDrafts[key] = draft
        return { formDrafts }
      })
    },
    openDetail(ref) {
      focusLeaves()
      get().openDetailSilently(ref)
    },
    openDetailSilently(ref) {
      // `#seq`：主入口里的某条消息，不开详情面板
      if (/^#\d+$/.test(ref)) {
        set({ selected: 'main', mainJump: Number(ref.slice(1)) })
        return
      }
      // 已绑定讨论的文件（TK-489）：点击文件引用直接打开该讨论详情，不经过文件预览
      const target = boundDiscussionOf(ref, get().discussions) ?? ref
      set((s) => ({ detailRef: target, detailNav: pushDetailNav(s.detailNav, s.detailRef, target) }))
      if (RECENT_REF_RE.test(target)) recordRecent(target)
    },
    // 所有关闭详情面板的路径都走这里：关闭即取消钉住（TK-363），下次打开是浮动的
    closeDetail() {
      get().setDetailPinned(false)
      set({ detailRef: null, detailNav: EMPTY_DETAIL_NAV })
    },
    followDetail(from, to) {
      if (get().detailRef !== from) return
      if (to === null) get().closeDetail()
      else get().openDetail(to)
    },
    detailGo(dir) {
      const s = get()
      const next = stepDetailNav(s.detailNav, dir)
      if (next === null) return
      set({ detailNav: next, detailRef: next.stack[next.index] })
      focusLeaves()
    },
    toggleDetailPin() {
      const s = get()
      const target = detailPinTarget(s.detailRef, s.discussions)
      if (target === null) return false
      void s.setDiscussionPinned(target.id, !target.pinned)
      return true
    },
    setDetailPinned(on) {
      set({ detailPinned: on })
      persistDrawerPinned(on)
    },
    closeDetailRestoringFocus() {
      const st = get()
      const target = escFocusTarget({ hasProject: st.currentSlug !== null, selected: st.selected, intervening: st.intervening, overlayOpen: st.settingsOpen || st.newProjectOpen || st.projectSettingsOpen })
      st.closeDetail()
      if (target === 'main-input') st.requestFocus('main')
      else if (target === 'back-to-main') {
        st.select('main')
        st.requestFocus('main')
      } else if (target === 'terminal' && st.selected !== 'main') st.requestFocus(terminalFocusRef(st.selected))
    },
    focusPane(side) {
      const st = get()
      if (side === 'left') {
        if (st.selected === 'main') st.requestFocus('main')
        else if (!isAppPage(st.selected)) st.requestFocus(terminalFocusRef(st.selected))
      } else if (st.detailRef !== null) st.requestFocus(st.detailRef)
    },
    requestFocus(ref) {
      set((s) => ({ focusRequest: { ref, seq: (s.focusRequest?.seq ?? 0) + 1 } }))
    },
    clearFocus(ref) {
      if (get().focusRequest?.ref === ref) set({ focusRequest: null })
    },
    setHeldMods(heldMods) {
      set({ heldMods })
    },
    togglePanels(action) {
      const next = applyLayoutShortcut(get().panelsCollapsed, action)
      set({ panelsCollapsed: next })
      savePanelsCollapsed({ setItem: (k, v) => localStorage.setItem(k, v) }, next)
    },
    setRightTab(slug, tab) {
      set((s) => ({ rightTabs: { ...s.rightTabs, [slug]: tab } }))
      savePanelTabFor({ setItem: (k, v) => localStorage.setItem(k, v) }, slug, tab)
    },
    setMainFold(slug, taskId, collapsed) {
      const next = { ...(get().mainFolds[slug] ?? loadMainFoldsFor({ getItem: (k) => localStorage.getItem(k) }, slug)), [taskId]: collapsed }
      set((s) => ({ mainFolds: { ...s.mainFolds, [slug]: next } }))
      saveMainFoldsFor({ setItem: (k, v) => localStorage.setItem(k, v) }, slug, next)
    },
    pressPanelTab(tab) {
      const s = get()
      const slug = s.currentSlug
      if (slug === null) return
      const current = s.rightTabs[slug] ?? loadPanelTabFor({ getItem: (k) => localStorage.getItem(k) }, slug)
      const r = resolvePanelTabShortcut({ rightCollapsed: s.panelsCollapsed.right, current }, tab)
      if (r.tab !== current) s.setRightTab(slug, r.tab)
      if (r.rightCollapsed !== s.panelsCollapsed.right) s.togglePanels('right')
    },
    markCommentsSeen(taskId, n) {
      const key = seenKey(get().currentSlug, taskId)
      if ((get().commentSeen[key] ?? 0) >= n) return
      const commentSeen = { ...get().commentSeen, [key]: n }
      saveSeen(commentSeen)
      set({ commentSeen })
    },
    patchDetailImages(key, fn) {
      set((s) => {
        const next = fn(s.detailImages[key] ?? EMPTY_DETAIL_IMAGES)
        return { detailImages: { ...s.detailImages, [key]: next } }
      })
    },
    clearDetailImages(key) {
      set((s) => {
        if (!(key in s.detailImages)) return s
        const rest = { ...s.detailImages }
        delete rest[key]
        return { detailImages: rest }
      })
    },
    setDraft(id, text) {
      set((s) => {
        if (text.trim() === '' && !(id in s.drafts)) return s
        const drafts = { ...s.drafts }
        if (text === '') delete drafts[id]
        else drafts[id] = text
        return { drafts, restartBlockers: withDraftBlockers(s.restartBlockers, drafts) }
      })
    },
    patchMainDraft(slug, patch) {
      set((s) => {
        const prev = s.mainDrafts[slug] ?? EMPTY_MAIN_DRAFT
        const mainDrafts = { ...s.mainDrafts, [slug]: { ...prev, ...patch } }
        return { mainDrafts, restartBlockers: withMainDraftBlockers(s.restartBlockers, mainDrafts) }
      })
      schedulePersist(slug, get)
    },
    clearMainDraft(slug) {
      set((s) => {
        const mainDrafts = { ...s.mainDrafts }
        delete mainDrafts[slug]
        return { mainDrafts, restartBlockers: withMainDraftBlockers(s.restartBlockers, mainDrafts) }
      })
      cancelPersist(slug)
      persistDraft(localStorage, slug, undefined)
    },
    loadMainDraft(slug) {
      const existing = get().mainDrafts[slug]
      if (existing) return existing
      const loaded = loadDraft(localStorage, slug)
      if (loaded) {
        set((s) => {
          const mainDrafts = { ...s.mainDrafts, [slug]: loaded }
          return { mainDrafts, restartBlockers: withMainDraftBlockers(s.restartBlockers, mainDrafts) }
        })
      }
      return loaded ?? undefined
    },
    flushMainDrafts() {
      for (const slug of [...persistTimers.keys()]) {
        cancelPersist(slug)
        persistDraft(localStorage, slug, get().mainDrafts[slug])
      }
    },
    async setDiscussionPinned(id, pinned) {
      try {
        await window.flagship.setDiscussionPinned(id, pinned)
        await get().refreshBoard()
      } catch (e) {
        get().reportError(`${pinned ? 'Pin' : '取消 Pin'} 失败（${id}）：${errMsg(e)}`)
      }
    },
    async refreshBoard() {
      // 并发的刷新（变更推送、操作后的手动刷新）可能乱序返回：只采纳最后发起的那次，避免旧数据盖掉新数据（TK-468）
      const seq = ++boardLoadSeq
      try {
        const [discussions, discussionReads, tasks, schedulers, monitors, phases] = await Promise.all([window.flagship.listDiscussions(), window.flagship.discussionReads(), window.flagship.listTasks(), window.flagship.listSchedulers(), window.flagship.listMonitors(), window.flagship.listPhases()])
        if (seq !== boardLoadSeq) return
        set((s) => ({ discussions, discussionReads, tasks, schedulers, monitors, phases, boardRev: s.boardRev + 1 }))
      } catch (e) {
        get().reportError(`刷新看板失败：${errMsg(e)}`)
      }
    },
    openNewProject() {
      set({ newProjectOpen: true, projectSettingsOpen: false })
    },
    openProjectSettings() {
      set({ projectSettingsOpen: true, newProjectOpen: false })
    },
    closeProjectSettings() {
      set({ projectSettingsOpen: false, projectSettingsGoto: null })
    },
    openRestartDialog(scope) {
      set({ restartDialog: scope })
    },
    closeRestartDialog() {
      set({ restartDialog: null })
    },
    openArchiveDialog(slug, mode) {
      set({ archiveDialog: { slug, mode } })
    },
    closeArchiveDialog() {
      set({ archiveDialog: null })
    },
    openQuarantineDialog() {
      set({ quarantineDialog: true })
    },
    closeQuarantineDialog() {
      set({ quarantineDialog: false })
    },
    openDeleteDialog(slug) {
      set({ deleteDialog: slug })
    },
    closeDeleteDialog() {
      set({ deleteDialog: null })
    },
    async stopProjectAndClose(slug) {
      try {
        const r = await window.flagship.stopProjectAndClose(slug)
        if (r.ok && r.failed.length > 0) get().reportError(`项目已停止，但以下会话未能停止，请用 claude agents 检查：${r.failed.join('、')}`)
      } catch (e) {
        get().reportError(`停止项目失败：${errMsg(e)}`)
      }
    },
    openDisableDialog(role) {
      set({ disableDialog: role })
    },
    closeDisableDialog() {
      set({ disableDialog: null })
    },
    openSettings() {
      set({ settingsGoto: null, settingsOpen: true, newProjectOpen: false, projectSettingsOpen: false })
      void window.flagship
        .getSettings()
        .then((settings) => set({ settings }))
        .catch((e: unknown) => get().reportError(`加载设置失败：${errMsg(e)}`))
    },
    openSettingsAt(section, itemId) {
      get().openSettings()
      settingsGotoSeq += 1
      set({ settingsGoto: { section, seq: settingsGotoSeq, ...(itemId ? { itemId } : {}) } })
    },
    projectSettingsGoto: null,
    openProjectSettingsAt(itemId) {
      settingsGotoSeq += 1
      set({ settingsOpen: false, newProjectOpen: false, projectSettingsOpen: true, projectSettingsGoto: { itemId, seq: settingsGotoSeq } })
    },
    closeSettings() {
      set({ settingsOpen: false })
    },
    closeNewProject() {
      set({ newProjectOpen: false })
    },
    reportError(message) {
      set((s) => (s.appErrors.includes(message) ? s : { appErrors: [...s.appErrors, message] }))
    },
    dismissAppError(message) {
      set((s) => ({ appErrors: s.appErrors.filter((m) => m !== message) }))
    },


    async installUpdate() {
      // 状态（building / installed / failed）由主进程推送；这里只触发，并上报调用本身的失败。
      try {
        await window.flagship.installUpdate()
      } catch (e) {
        get().reportError(`安装新版本失败：${errMsg(e)}`)
      }
    },

    async startRelease(level) {
      // 状态（releasing / done / failed）由主进程推送；这里只触发，并上报调用本身的失败。
      try {
        await window.flagship.startRelease(level)
      } catch (e) {
        get().reportError(`发布失败：${errMsg(e)}`)
      }
    },

    async dismissRelease() {
      try {
        await window.flagship.dismissRelease()
      } catch (e) {
        get().reportError(`关闭提示失败：${errMsg(e)}`)
      }
    },

    async dismissUpdateNotice() {
      try {
        await window.flagship.dismissUpdateNotice()
      } catch (e) {
        get().reportError(`关闭提示失败：${errMsg(e)}`)
      }
    },

    async relaunchApp() {
      try {
        await window.flagship.relaunchApp()
      } catch (e) {
        get().reportError(`重启 app 失败：${errMsg(e)}`)
      }
    },

    async cancelAutoRestart() {
      try {
        await window.flagship.cancelAutoRestart()
      } catch (e) {
        get().reportError(`取消自动重启失败：${errMsg(e)}`)
      }
    },

    async restartAllSessions() {
      try {
        await window.flagship.restartAllSessions()
      } catch (e) {
        get().reportError(`重启全部会话失败：${errMsg(e)}`)
      }
    },

    async sessionAction(role, action) {
      try {
        await window.flagship.sessionAction(role, action)
      } catch (e) {
        get().reportError(`会话${action === 'start' ? '启动' : action === 'stop' ? '停止' : action === 'restart-fresh' ? '以新会话重启' : action === 'wake' ? '唤醒' : '重启'}失败（${role}）：${errMsg(e)}`)
      }
    },

    async resendInput(inputSeq) {
      try {
        await window.flagship.resendInput(inputSeq)
      } catch (e) {
        get().reportError(`重新发送失败：${errMsg(e)}`)
      }
    },

    async sendUserInput(text, attachments, replyToSeq) {
      // 失败向调用方抛出，由输入框保留草稿并提示。
      await window.flagship.sendUserInput(text, attachments, replyToSeq)
    }
  }
})
