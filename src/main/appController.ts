import { withoutCheckCommand } from '../shared/mutexResources'
import { withoutScript } from '../shared/conditionResources'
import { cpus, loadavg } from 'node:os'
import { rm, stat } from 'node:fs/promises'
import { watch } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { TrustTerminalService } from './project/trustTerminal'
import { prepareSetupFiles, SetupAssistantService, setupDir } from './project/setupAssistant'
import { resolveSetupRuntime } from './project/setupRuntime'
import { claudeConfigPath, ensureTrusted, trustRoot } from './session/trust'
import { IPC_PUSH } from '../shared/ipc'
import { BUILD_COMMIT } from '../shared/version'

import type { ProjectConfig } from '../shared/types'
import { tokenMatches, type ToolContext } from './mcp/mcpServer'

import { WorktreeSetupService } from './git/worktreeSetup'
import { IntegrationDirtyOps } from './controller/integrationDirtyOps'
import { IntegrationSetupOps } from './controller/integrationSetupOps'
import { collectDirtyDetail, formatDirtyDetail } from './git/integrationDirty'
import { realArtifactGitDeps, realGit } from './artifacts/artifactGit'
import { configureProfiles } from './session/modelProvider'
import { buildSessionEnv } from './session/loginEnv'
import { PtyHub } from './session/ptyHub'
import { Notifier } from './notifier'
import { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, loadSettings, type AppSettings } from './settings'
import { markWelcomeSeen, shouldShowWelcome } from './welcome'
import { probeLocalMcp } from './controller/mcpProbe'
import { buildAgentWriteDeps, type AgentWriteDeps } from './controller/agentControlOps'
import { SecretVault } from './agentControl/miscTools'
import type { AgentControlService } from './agentControl/agentControlService'
import { SmartNetworkService } from './controller/smartNetwork'

import { DEFAULT_WATCHDOG, Watchdog } from './watchdog'

import { commitOf } from './project/releaseTracking'

import { InterventionTracker } from './session/intervention'
import { Releaser } from './update/release'
import { defaultGit, SelfUpdater } from './update/selfUpdate'
import { whenLocksIdle } from './store/atomicFile'
import { setDataFileNotifier } from './store/dataFile'
import { RestartGate } from './restartGate'
import { DEFAULT_LONGRUN_EXCLUDE } from './procScan'
import { BoardStore } from './store/boardStore'
import { EventLog } from './store/eventLog'
import { CostService } from './cost/costService'
import { RunStatsService } from './runStats/runStatsService'
import type { RunStats, RunStatsQuery } from '../shared/runStats'
import { SleepGuard } from './sleepGuard'
import { ProjectStore, validateSlug } from './store/projectStore'
import { CrossProjectService, SWEEP_INTERVAL_MS } from './crossProject/crossProjectService'
import type { XThread } from '../shared/crossProject'
import { APP_EVENT_ACTOR, MAX_APP_ERRORS, USER, errMsg } from './controller/constants'
export type { PtySpawner, WindowHost, UpdateDeps, ReleaseDeps, AppControllerDeps, WindowId, WindowGeometry, RestoreWindow } from './controller/types'
import type { AppControllerDeps, ProjectContext, WindowId } from './controller/types'
import { SessionIoService } from './controller/sessionIo'
import { TimelineOps } from './controller/timelineOps'
import { InjectionService } from './controller/injection'
import { ClaudeRuntimeService } from './controller/claudeRuntime'
import { ProjectIconService } from './controller/projectIcons'
import { ProjectLifecycleService } from './controller/projectLifecycle'

export { probeLocalMcp } from './controller/mcpProbe'
import { WindowStateService } from './controller/windowState'
import { TerminalAttachService } from './controller/terminalAttach'
import { LoadingScreenService } from './controller/loadingScreen'
import { UserInputService } from './controller/userInput'
import { MemoryOpsService } from './controller/memoryOps'
import { SleepCostService } from './controller/sleepCost'
import { SleepLedger } from './proc/awakeClock'
import { ContextMonitorService } from './controller/contextMonitor'
import { ActivitySummaryService } from './controller/activitySummary'
import { QuotaService } from './controller/quota'
import type { ModelDefaults, ModelProfiles } from '../shared/modelProfiles'
import { OverloadService } from './controller/overload'
import { PatrolService } from './controller/patrol'
import { ResourceOps } from './controller/resourceOps'
import { ExternalOps } from './controller/externalOps'
import { TaskCycleService } from './controller/taskCycle'
import { HibernateService } from './controller/hibernate'
import { appMergeHooks, directToArchitectHooks, researchHooks, RoleSwitchService } from './controller/roleSwitch'
import { activeSessionNames, switchOn, visibleRuntimes } from '../shared/roleSwitches'
import type { AssistantToolContext } from './research/assistantTools'
import { fullText } from './research/report'
import type { ResearchView } from '../shared/research'
import type { AppMergeLog, AppMergeView } from '../shared/appMerge'
import type { BranchPushView } from '../shared/branchPush'
import type { CheckAction, CheckKey, CheckSetupView } from '../shared/checkSetup'
import type { TaskVerifyView } from '../shared/verify'
import type { VerifyScoreView } from '../shared/verifyReview'
import { mountBeforeSetup } from './git/subRepoMounts'
import { MERGE_DIR_NAME } from '../shared/roles'
import type { SubRepoRegistry } from './project/subRepoRegistry'
import type { SubRepoChangeView } from '../shared/subRepos'
import { BoardIpcService } from './controller/boardIpc'
import { SearchService } from './search/searchService'
import { ReleaseGitService } from './controller/releaseGit'
import { WorkerConfigService } from './controller/workerConfig'
import { StaleLoginService } from './controller/staleLogin'
import { UpdateReleaseService } from './controller/updateRelease'
import { SettingsService } from './controller/settingsOps'
import { CoordinatorOps, coordinatorDir, coordinatorSessionName } from './controller/coordinatorOps'
import { coordinatorCwd } from './coordinator/coordinatorService'
import { OverviewService } from './controller/overview'
import { BackgroundIdleCloser, inspectBackground } from './controller/backgroundIdleClose'
import { ContextFactory } from './controller/contextFactory'
import { ArchiveRequestService } from './controller/archiveRequests'
import { ArchiveRequestStore } from './project/archiveRequestStore'
import { duBytes } from './git/projectArchive'
import type { ArchiveConfirmPush } from '../shared/archiveRequest'
import { StartedProjects } from '../shared/projectOrder'
import { DEFAULT_RUN_MODE } from '../shared/dispatchRules'
import { blockingFixesText, type FullTestView } from '../shared/fullTest'
import { displayNameOfSessionName, labelOfSessionName } from '../shared/workerIdentity'

// 设置读写集中在 settings.ts；这里转出供 index.ts / 测试沿用旧的导入路径。
export { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, loadSettings, type AppSettings }

/**
 * 主进程业务组装：多个项目的上下文（会话、看板、PTY、TriageBridge）、窗口↔项目绑定，以及 MCP 的会话鉴权。
 *
 * - 每个项目至多一个 ProjectContext；窗口只是"使用者"：有窗口绑定时才轮询/挂载终端/推送，
 *   没有窗口时上下文保留（不轮询），继续服务该项目 agent 的 MCP 调用。
 * - 每个窗口至多绑定一个项目，一个项目至多被一个窗口打开。
 */
export class AppController {
  readonly sessionIo: SessionIoService
  readonly timeline: TimelineOps
  readonly injection: InjectionService
  readonly claudeRuntime: ClaudeRuntimeService
  readonly projectIcons: ProjectIconService
  readonly lifecycle: ProjectLifecycleService
  /** 归档前沟通（用户 12-18，#22339）：归档请求 AR-n 的状态流转与确认框 */
  readonly archiveRequests: ArchiveRequestService
  /** 发起窗口已关闭时等总览窗口来取的确认框（总览刚打开、还没订阅推送时用） */
  private pendingOverviewConfirm: ArchiveConfirmPush | undefined
  /** agent 写入密钥的值只在这里的内存里短暂停留（TK-358） */
  readonly agentVault = new SecretVault()
  readonly windowState: WindowStateService
  readonly terminals: TerminalAttachService
  readonly loadingScreen: LoadingScreenService
  readonly userInput: UserInputService
  readonly memories: MemoryOpsService
  readonly sleepCost: SleepCostService
  readonly contextMonitor: ContextMonitorService
  readonly activitySummary: ActivitySummaryService
  readonly quota: QuotaService
  readonly overload: OverloadService
  readonly patrol: PatrolService
  readonly taskCycle: TaskCycleService
  /** 资源与独占锁（TK-492）：本机唯一的锁管理器与副作用接线 */
  readonly resources: ResourceOps
  /** 外部程序给会话发消息（D-117） */
  readonly external: ExternalOps
  readonly hibernate: HibernateService
  readonly boardIpc: BoardIpcService
  /** ⌘P 全局搜索（TK-320） */
  readonly search: SearchService
  readonly releaseGit: ReleaseGitService
  readonly workers: WorkerConfigService
  /** 停用角色的项目开关（TK-555）：收尾、停止与恢复 */
  readonly roleSwitch: RoleSwitchService
  readonly staleLogin: StaleLoginService
  readonly updates: UpdateReleaseService
  readonly settingsOps: SettingsService
  /** 智能 Profile 的网络检测与确认（TK-333） */
  readonly smartNetwork: SmartNetworkService
  readonly overview: OverviewService
  /** 后台项目无事可做时自动关闭（TK-331） */
  readonly backgroundIdle: BackgroundIdleCloser
  readonly contexts_: ContextFactory
  /** 主工作目录不干净的明细与隔离区（TK-487） */
  readonly integrationDirty: IntegrationDirtyOps
  readonly integrationSetup: IntegrationSetupOps
  readonly ptyHub: PtyHub
  /** 「去信任」临时终端（TK-254） */
  readonly trustTerminals: TrustTerminalService
  /** 建项目助手（D-96 / TK-472） */
  readonly setupAssistants: SetupAssistantService
  /** 跨项目协调者（docs/requirements/coordinator.md） */
  readonly coordinator: CoordinatorOps
  readonly store: ProjectStore
  readonly stateFile: string
  readonly contexts = new Map<string, ProjectContext>()
  /** 已启动（激活）项目的集合（TK-180 / TK-186）：⌃数字 切换与项目菜单编号的来源，排序在 shared 的纯函数里 */
  readonly started = new StartedProjects()
  /** windowId → slug（Map 的插入顺序即 state.json 中 openProjects 的顺序） */
  readonly bindings = new Map<WindowId, string>()
  readonly updater: SelfUpdater
  readonly restartGate: RestartGate
  readonly setup: WorktreeSetupService
  readonly releaser: Releaser
  readonly cost: CostService
  readonly runStats: RunStatsService
  readonly sleepGuard: SleepGuard
  releaseTimer: ReturnType<typeof setInterval> | undefined
  /** 跨项目沟通（D-68 / TK-361）：X-n 存在应用数据目录 */
  readonly crossProject: CrossProjectService
  crossProjectTimer: ReturnType<typeof setInterval> | undefined
  readonly watchdog: Watchdog
  /** 休眠账本：派单确认、会话启动宽限、巡检时长都扣掉系统休眠（TK-579） */
  readonly sleeps: SleepLedger
  readonly selfProject: string
  readonly notifier: Notifier
  /** 新建窗口尚未加载完成时暂存的"打开详情"请求（窗口 → 引用），由 renderer 在项目就绪后取走 */
  readonly pendingDetail = new Map<WindowId, string>()
  /** 有未提交输入或进行中提交的窗口：任一存在时自动重启等待（终端里的输入属于 claude 会话本身，不计入） */
  readonly restartBlocked = new Set<WindowId>()
  /** 终端干预状态（TK-87） */
  readonly interventions = new InterventionTracker()
  /** 打开/创建项目串行执行 */
  opChain: Promise<unknown> = Promise.resolve()
  private readonly appErrors: string[] = []
  /** app 级错误的去重（本机看板 TK-27）：规范化文本 → 累计与上次提示时间 */
  private readonly appErrorSeen = new Map<string, { count: number; at: number }>()
  readonly baseEnv: NodeJS.ProcessEnv
  readonly sessionEnv: Record<string, string>
  private readonly disposeDataFileNotifier: () => void

  constructor(readonly deps: AppControllerDeps) {
    // 数据文件损坏改名留底时告诉用户（TK-726）
    this.disposeDataFileNotifier = setDataFileNotifier((m) => this.reportAppError(m))
    this.sessionIo = new SessionIoService(this)
    this.timeline = new TimelineOps(this)
    this.injection = new InjectionService(this)
    this.claudeRuntime = new ClaudeRuntimeService(this)
    this.projectIcons = new ProjectIconService(this)
    this.lifecycle = new ProjectLifecycleService(this)
    this.windowState = new WindowStateService(this)
    this.terminals = new TerminalAttachService(this)
    this.loadingScreen = new LoadingScreenService(this)
    this.userInput = new UserInputService(this)
    this.memories = new MemoryOpsService(this)
    this.sleepCost = new SleepCostService(this)
    this.quota = new QuotaService(this)
    this.contextMonitor = new ContextMonitorService(this)
    this.activitySummary = new ActivitySummaryService(this)
    this.overload = new OverloadService(this)
    this.patrol = new PatrolService(this)
    this.taskCycle = new TaskCycleService(this)
    this.resources = new ResourceOps(this)
    this.external = new ExternalOps(this)
    this.hibernate = new HibernateService(this)
    this.boardIpc = new BoardIpcService(this)
    this.search = new SearchService(this)
    this.releaseGit = new ReleaseGitService(this)
    this.workers = new WorkerConfigService(this)
    this.roleSwitch = new RoleSwitchService(this, { directToArchitect: directToArchitectHooks(() => this), appMerge: appMergeHooks(() => this), research: researchHooks() })
    this.staleLogin = new StaleLoginService(this)
    this.updates = new UpdateReleaseService(this)
    this.settingsOps = new SettingsService(this)
    this.smartNetwork = new SmartNetworkService(this)
    this.overview = new OverviewService(this)
    this.archiveRequests = new ArchiveRequestService({
      store: new ArchiveRequestStore(deps.paths.dataDir),
      getProject: (slug) => this.store.get(slug),
      projectHandle: async (slug, opts) => {
        let ctx = this.contexts.get(slug)
        // 项目已关闭：在后台拉起（architect 要参与讨论）
        if (!ctx?.activated && opts?.start) {
          await this.lifecycle.startInBackground(slug)
          ctx = this.contexts.get(slug)
        }
        if (!ctx) return undefined
        const c = ctx
        return {
          name: c.cfg.name,
          ...(c.sessionNames['architect'] ? { architect: c.sessionNames['architect'] } : {}),
          board: c.board,
          notifyArchitect: (key, text) => {
            const a = c.sessionNames['architect']
            if (a) this.injection.deliver(c, a, key, text, 'notice')
          },
          event: async (text, ref) => {
            await c.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', ...(ref ? { ref } : {}), text })
          }
        }
      },
      preview: (slug, packed, removals) => this.lifecycle.archivePreview(slug, packed, removals),
      planScope: (slug) => this.lifecycle.archivePlanScope(slug),
      dirBytes: (p) => (deps.archiveIo?.dirBytes ?? duBytes)(p),
      archive: (windowId, slug, plan, discard) => this.lifecycle.archiveProject(windowId, slug, { plan, ...(discard ? { discard } : {}) }),
      windowExists: (id) => deps.host.exists(id),
      sendConfirm: (windowId, push) => {
        deps.host.send(windowId, IPC_PUSH.archiveConfirm, push)
        deps.host.focus(windowId)
      },
      confirmInOverview: (push) => {
        this.pendingOverviewConfirm = push
        deps.host.openOverviewWindow?.()
        deps.host.broadcast(IPC_PUSH.archiveConfirm, push)
      },
      notify: (o) => deps.host.notify(o),
      broadcast: (active) => {
        deps.host.broadcast(IPC_PUSH.archiveRequests, active)
        this.overview.changed()
      }
    })
    this.backgroundIdle = new BackgroundIdleCloser({
      backgroundSlugs: () => this.backgroundProjects(),
      inspect: async (slug) => {
        const ctx = this.contexts.get(slug)
        return ctx ? inspectBackground(ctx) : undefined
      },
      close: async (slug) => {
        const ctx = this.contexts.get(slug)
        if (!ctx) return
        const text = `项目 ${ctx.cfg.name} 在后台已无任务、scheduler、Monitor，已自动关闭`
        await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text })
        console.log(`[项目] ${text}`)
        await this.lifecycle.stopProjectAndClose(undefined, slug)
      },
      setTimer: deps.backgroundIdleClock?.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref()),
      clearTimer: deps.backgroundIdleClock?.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)),
      ...(deps.backgroundIdleClock?.graceMs !== undefined ? { graceMs: deps.backgroundIdleClock.graceMs } : {})
    })
    // 总览的“状态变化”通知覆盖任务 / scheduler / Monitor / 会话 / 窗口开关：不新增轮询
    this.overview.onChange(() => void this.backgroundIdle.check())
    this.integrationDirty = new IntegrationDirtyOps(this)
    this.integrationSetup = new IntegrationSetupOps(this)
    this.contexts_ = new ContextFactory(this)
    this.baseEnv = deps.baseEnv ?? process.env
    const sessionEnv = buildSessionEnv(this.baseEnv, deps.settings.sessionEnv)
    this.sessionEnv = sessionEnv.env
    this.store = new ProjectStore(deps.paths)
    configureProfiles({ custom: deps.settings.modelProviders ?? {}, loadSecrets: () => this.settingsOps.readSecrets() })
    this.stateFile = join(deps.paths.dataDir, 'state.json')
    this.crossProject = new CrossProjectService(join(deps.paths.dataDir, 'cross-project.json'), {
      now: () => Date.now(),
      resolve: async (nameOrSlug) => {
        const p = (await this.store.list()).find((x) => x.slug === nameOrSlug || x.name === nameOrSlug)
        if (!p) return undefined
        return { slug: p.slug, name: p.name, archived: p.archived === true, running: this.contexts.get(p.slug)?.activated === true }
      },
      peers: async (except) =>
        (await this.store.list())
          .filter((p) => p.slug !== except && p.archived !== true)
          .map((p) => ({ slug: p.slug, name: p.name, goal: p.goal.replace(/\s+/g, ' ').trim().slice(0, 300), running: this.contexts.get(p.slug)?.activated === true })),
      deliver: (slug, key, text) => {
        const ctx = this.contexts.get(slug)
        const name = ctx?.sessionNames['architect']
        if (!ctx || name === undefined) return false
        this.injection.deliver(ctx, name, key, text, 'notice')
        return true
      },
      timeline: async (slug, ref, text) => {
        await this.contexts.get(slug)?.events.append({ actor: APP_EVENT_ACTOR, kind: 'cross_project', ref, text })
      },
      nameOf: (slug) => this.contexts.get(slug)?.cfg.name ?? slug,
      coordinatorChanged: () => void this.coordinator.checkFollowUps()
    })
    this.injection.onDelivered = (slug, key, session) => {
      const delivered = this.contexts.get(slug)
      void delivered?.runLog.delivered(session, key)
      if (delivered && session === delivered.sessionNames.architect) void delivered.architectWaits.delivered(key).catch((e: unknown) => console.error('[挂起跟踪] 记录送达失败：', errMsg(e)))
      void this.crossProject.noteDelivered(slug, key).catch((e: unknown) => console.error('[跨项目] 记录接收失败：', errMsg(e)))
    }
    this.selfProject = deps.settings.selfProject ?? DEFAULT_SELF_PROJECT
    this.notifier = new Notifier({
      enabled: deps.settings.notifications ?? true,
      isForeground: (slug) => this.windowsOf(slug).some((id) => deps.host.isFocused(id)),
      show: ({ title, body, slug, ref }) => deps.host.notify({ title, body, onClick: () => void this.updates.revealProject(slug, ref) })
    })
    // worktree 钩子与会话一样用登录 shell 的 PATH/LANG/代理（GUI 启动时 process.env 残缺）。
    this.setup = new WorktreeSetupService({
      paths: deps.paths,
      run: deps.worktreeSetup,
      env: this.baseEnv,
      prepare: async (cfg, role, dir, integration) => {
        // 父任务目录、全量测试目录、验证目录只支持主仓库
        if (!integration && role !== MERGE_DIR_NAME && !cfg.sessions.some((s) => s.role === role)) return
        // 正在创建的项目还没有上下文，子仓库的本体都在仓库目录里
        const places = (await this.contexts.get(cfg.slug)?.subRepos.places()) ?? { base: [cfg.repoPath], sessions: [] }
        const r = await mountBeforeSetup((deps.artifactGit ?? realArtifactGitDeps()).git, { root: dir, integration, all: cfg.subRepos ?? [], mainBranch: cfg.mainBranch, places })
        for (const [path, why] of Object.entries(r.problems)) console.warn(`[子仓库] ${dir} 里的 ${path}：${why}`)
      }
    })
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
      resolveBranch: (p) => this.updates.releaseBranchOf(p),
      getProject: () => this.store.get(this.selfProject),
      dataDir: deps.paths.dataDir,
      logDir: join(deps.paths.dataDir, 'logs'),
      appBundlePath: deps.update?.appBundlePath,
      intervalMs: deps.update?.intervalMs,
      git: deps.update?.git,
      spawn: deps.update?.spawn,
      spawnWatchdog: deps.update?.spawnWatchdog,
      scriptDir: deps.update?.scriptDir,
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
      confirm: (state) => this.updates.confirmInstall(state)
    })
    this.releaser = new Releaser({
      env: this.baseEnv,
      releaseBranch: deps.settings.releaseBranch ?? DEFAULT_RELEASE_BRANCH,
      resolveBranch: (p) => this.updates.releaseBranchOf(p),
      getProject: () => this.store.get(this.selfProject),
      logDir: join(deps.paths.dataDir, 'logs'),
      git: deps.update?.git,
      spawn: deps.release?.spawn,
      onChange: (state) => this.pushProject(this.selfProject, IPC_PUSH.releaseStatus, state),
      onReleased: (info) => {
        this.updates.recordRelease(info)
        void this.releaseGit.checkReleased()
      },
      onError: (message) => console.error(`[发布] ${message}`),
      confirm: (info) => this.updates.confirmRelease(info),
      blocker: async () => {
        const ctx = this.contexts.get(this.selfProject)
        return ctx ? blockingFixesText(await ctx.board.listTasks()) : undefined
      }
    })
    this.sleepGuard = new SleepGuard({
      blocker: deps.sleepBlocker ?? { start: () => 0, stop: () => undefined },
      enabled: () => this.deps.settings.preventIdleSleep !== false,
      count: () => this.sleepCost.countUnfinishedTasks(),
      ...(deps.onBattery ? { onBattery: deps.onBattery } : {}),
      ...(deps.sleepDebounceMs !== undefined ? { debounceMs: deps.sleepDebounceMs } : {}),
      onChange: (info) => this.deps.host.broadcast(IPC_PUSH.sleepGuard, info),
      onError: (m) => console.error(`[休眠] ${m}`)
    })
    this.runStats = new RunStatsService({
      projectDir: (slug) => deps.paths.projectDir(slug),
      listProjects: () => new ProjectStore(deps.paths).list(),
      sessionName: (slug, role) => deps.paths.sessionName(slug, role),
      eventLog: (dir) => new EventLog(dir),
      discussionBody: (slug, id) => new BoardStore(deps.paths.projectDir(slug), new EventLog(deps.paths.projectDir(slug))).getDiscussion(id).then((d) => d.body, () => undefined)
    })
    this.cost = new CostService({
      dataDir: deps.paths.dataDir,
      projectDir: (slug) => deps.paths.projectDir(slug),
      listProjects: () => new ProjectStore(deps.paths).list(),
      sessionName: (slug, role) => deps.paths.sessionName(slug, role),
      events: (slug) => new EventLog(deps.paths.projectDir(slug)).list(),
      tasks: (slug) => new BoardStore(deps.paths.projectDir(slug), new EventLog(deps.paths.projectDir(slug))).listTasks(),
      discussions: async (slug) => [...(await new BoardStore(deps.paths.projectDir(slug), new EventLog(deps.paths.projectDir(slug))).listDiscussions())],
      prices: () => deps.settings.costPrices,
      coordinator: { session: coordinatorSessionName(deps.paths.isDev), cwd: coordinatorCwd(coordinatorDir(deps.paths.dataDir)) },
      activeSlugs: () => new Set([...this.contexts.values()].filter((ctx) => ctx.activated).map((ctx) => ctx.cfg.slug)),
      onChange: () => this.deps.host.broadcast(IPC_PUSH.costUpdated)
    })
    this.sleeps = new SleepLedger(deps.watchdogNow)
    this.watchdog = new Watchdog({
      ...(deps.watchdogNow ? { now: deps.watchdogNow } : {}),
      sleeps: this.sleeps,
      thresholds: { ...DEFAULT_WATCHDOG, ...deps.settings.watchdog },
      projects: () =>
        [...this.contexts.values()]
          .filter((ctx) => ctx.activated)
          .map((ctx) => ({ slug: ctx.cfg.slug, sessions: visibleRuntimes(ctx.cfg, ctx.sessions.list()), manuallyStopped: ctx.manuallyStopped, ...(switchOn(ctx.cfg, 'directToArchitect') ? { anchor: ctx.sessionNames['architect'] ?? ctx.triageName, stuckRole: 'architect' } : { anchor: ctx.triageName }), ...(switchOn(ctx.cfg, 'appMerge') ? { appMerge: ctx.appMerge.view() } : {}), ...(ctx.integrationDir ? { integrationDir: ctx.integrationDir } : {}) })),
      lastOutputAt: (name) => this.ptyHub.lastOutputAt(name),
      probeMcp: () => deps.probeMcp?.() ?? probeLocalMcp(deps.paths.mcpPort),
      gitDirty: async (cwd) => (await (deps.update?.git ?? defaultGit)(cwd, ['status', '--porcelain'])).trim() !== '',
      dirtyDetail: async (slug, cwd) => {
        const main = this.contexts.get(slug)?.cfg.mainBranch
        if (!main) return undefined
        return formatDirtyDetail(await collectDirtyDetail(realGit(() => this.baseEnv), cwd, main))
      },
      tasks: (slug) => this.requireContext(slug).board.listTasks(),
      discussions: (slug) => this.requireContext(slug).board.listDiscussions(),
      remindAnswered: (slug, d, minutes) => {
        const ctx = this.contexts.get(slug)
        if (ctx) this.injection.remindDiscussionAnswered(ctx, d, minutes)
      },
      remindNeedsUser: (slug, d, days) => {
        const ctx = this.contexts.get(slug)
        if (ctx) this.injection.remindDiscussionNeedsUser(ctx, d, days)
      },
      noteTask: async (slug, id, note, actor) => void (await this.requireContext(slug).board.updateTask(id, actor, { note })),
      branchMerged: (slug, branch) => this.patrol.branchMerged(slug, branch),
      commitMerged: (slug, commit) => this.patrol.commitMerged(slug, commit),
      branchCommitAt: (slug, branch) => this.patrol.branchCommitAt(slug, branch),
      notifyTaskManager: (slug, key, text) => {
        const ctx = this.contexts.get(slug)
        // 打开「消息直达 Architect」后由 architect 处理（TK-555）
        const to = ctx?.sessionNames[switchOn(ctx.cfg, 'directToArchitect') ? 'architect' : 'task-manager']
        if (ctx && to) this.injection.deliver(ctx, to, key, text, 'reminder')
      },
      wakeSession: (slug, name) => {
        const ctx = this.contexts.get(slug)
        return ctx ? this.injection.wakeSession(ctx, name) : false
      },
      nudgeSession: (slug, name, key, text) => {
        const ctx = this.contexts.get(slug)
        if (ctx) this.injection.deliver(ctx, name, key, text, 'reminder')
      },
      architectWaits: (slug) => this.contexts.get(slug)?.architectWaits,
      notifyArchitect: (slug, key, text) => {
        const ctx = this.contexts.get(slug)
        const a = ctx?.sessionNames.architect
        if (ctx && a) this.injection.deliver(ctx, a, key, text, 'reminder')
      },
      sessionLabel: (slug, name) => {
        const ctx = this.contexts.get(slug)
        return ctx ? labelOfSessionName(name, ctx.cfg.sessions, ctx.sessionNames) : name
      },
      userLabel: (slug, name) => {
        const ctx = this.contexts.get(slug)
        return ctx ? displayNameOfSessionName(name, ctx.cfg.sessions, ctx.sessionNames) : name
      },
      pendingInjections: (slug, name) => this.contexts.get(slug)?.injectors.get(name)?.pending ?? 0,
      recordEvent: (slug, e) => void this.contexts.get(slug)?.events.append(e).catch((err: unknown) => console.error('[巡检] 写事件失败：', errMsg(err))),
      quotaWait: (slug, name) => {
        const ctx = this.contexts.get(slug)
        const role = ctx?.sessions.list().find((r) => r.name === name)?.role
        return ctx && role ? this.quota.waitText(ctx, role) : undefined
      },
      notifyReviewer: (slug, key, text) => {
        const ctx = this.contexts.get(slug)
        const r = ctx?.sessionNames.reviewer
        if (ctx && r) this.injection.deliver(ctx, r, key, text, 'reminder')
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
      currentBranch: (cwd) => (deps.update?.git ?? defaultGit)(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']).then((s) => s.trim() || undefined, () => undefined),
      mergeDeferred: (slug, taskId) => this.contexts.get(slug)?.mergeDefer?.pending.includes(taskId) ?? false,
      mergeHeadBranch: async (cwd, branches) => {
        const git = deps.update?.git ?? defaultGit
        const head = await git(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']).then((s) => s.trim(), () => '')
        if (!head) return undefined
        for (const b of branches) {
          const tip = await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${b}`]).then((s) => s.trim(), () => '')
          if (tip === head) return b
        }
        return undefined
      },
      processes: () => this.overload.throttledScan(),
      longRunExclude: () => [...DEFAULT_LONGRUN_EXCLUDE, ...(deps.settings.longRunExclude ?? [])],
      loadAvg: () => deps.proc?.loadAvg?.() ?? { load1: loadavg()[0], cores: Math.max(1, cpus().length) },
      setMerging: (slug, session, info) => this.contexts.get(slug)?.sessions.setMerging(session, info),
      setLongRunning: (slug, session, cmds) => this.contexts.get(slug)?.sessions.setLongRunning(session, cmds),
      setOverload: (info) => this.overload.setSystemLoad(info),
      report: (r) => this.patrol.reportWatchdog(r),
      onError: (m) => console.error(`[巡检] ${m}`)
    })
    this.ptyHub = new PtyHub((req) => this.claudeRuntime.spawnAttach(req), { isAlive: (name, bgId) => this.claudeRuntime.isAlive(name, bgId) })
    this.ptyHub.on('data', (name, chunk) => {
      const ctx = this.claudeRuntime.activeContextOfSession(name)
      if (ctx) {
        this.pushProject(ctx.cfg.slug, IPC_PUSH.ptyData, name, chunk)
        ctx.login.onOutput(name, chunk) // 检测认证失效 / 登录成功（只匹配片段，不记录输出）
      }
    })
    this.ptyHub.on('attached', (name) => {
      const ctx = this.claudeRuntime.activeContextOfSession(name)
      if (ctx && name === ctx.triageName) {
        ctx.lastBridgeError = undefined
        ctx.bridge.flush()
      }
      ctx?.injectors.get(name)?.flush()
      this.external.service.flush()
      this.terminals.flushPendingWrites(name)
    })
    this.trustTerminals = new TrustTerminalService({
      resolveRoot: (dir) => trustRoot(dir),
      isTrusted: async (root) => {
        try {
          await (this.deps.session?.ensureTrusted ?? ((d) => ensureTrusted(d)))(root)
          return true
        } catch {
          return false
        }
      },
      spawn: (cwd, cols, rows) => this.claudeRuntime.spawnTrust(cwd, cols, rows),
      watchConfig: (onChange) => {
        // 监视所在目录：claude 可能以"写临时文件再改名"的方式更新 ~/.claude.json
        const file = claudeConfigPath()
        const w = watch(dirname(file), (_ev, name) => {
          if (name === null || name === basename(file)) onChange()
        })
        return () => w.close()
      },
      onData: (windowId, id, chunk) => this.deps.host.send(windowId, IPC_PUSH.trustTerminalData, id, chunk),
      onEnd: (windowId, id, end) => this.deps.host.send(windowId, IPC_PUSH.trustTerminalEnd, id, end)
    })
    const dataDir = this.deps.paths.dataDir
    this.setupAssistants = new SetupAssistantService({
      prepare: (id, token) => prepareSetupFiles(setupDir(dataDir, id), { port: this.deps.paths.mcpPort, id, token }),
      // 建项目助手按系统默认 Model Profile 的 plan 槽位运行（TK-20）；每次拉起进程时重新求值
      runtime: () =>
        resolveSetupRuntime({
          profiles: this.deps.settings.modelProfiles,
          defaults: this.smartNetwork.defaults(),
          defaultModel: this.deps.settings.defaultModel || 'sonnet',
          sessionEnv: this.sessionEnv,
          disabledPlugins: this.deps.settings.disabledSessionPlugins
        }),
      spawn: (cwd, args) => this.claudeRuntime.spawnSetup(cwd, args),
      removeFiles: (id) => rm(setupDir(dataDir, id), { recursive: true, force: true }),
      sessionName: (id) => (this.deps.paths.isDev ? `flagship-dev-${id}` : `flagship-${id}`),
      onChat: (windowId, id, ev) => this.deps.host.send(windowId, IPC_PUSH.setupAssistantChat, id, ev),
      onEnd: (windowId, id, reason) => this.deps.host.send(windowId, IPC_PUSH.setupAssistantEnd, id, reason),
      onDraft: (windowId, id, draft) => this.deps.host.send(windowId, IPC_PUSH.setupAssistantDraft, id, draft),
      checkSettings: (patch) => this.lifecycle.setupPatchError(patch),
      checkRepo: (repoPath) => this.lifecycle.setupRepoCheck(repoPath),
      checkTrust: (repoPath) => this.lifecycle.setupRepoTrust(repoPath),
      onTrust: (windowId, id, status) => this.deps.host.send(windowId, IPC_PUSH.setupAssistantTrust, id, status),
      create: (windowId, id, opts) => this.lifecycle.createFromSetup(windowId, id, opts),
      // 仓库里已有该主工作分支的项目设置文件时，用它做草案的初始值（TK-23）
      readRepoSettings: (repoPath, mainBranch) => this.lifecycle.readRepoProjectSettings(repoPath, mainBranch),
      onStarted: (sessionName, repoPath) => void this.cost.registerSetupSession({ sessionName, repoPath }).catch((e: unknown) => console.error('[成本] 登记建项目助手会话失败：', e instanceof Error ? e.message : String(e)))
    })
    this.coordinator = new CoordinatorOps(this)
    // 上次异常退出遗留的助手会话文件（含 token）：启动时清掉
    void rm(join(dataDir, 'setup'), { recursive: true, force: true }).catch(() => undefined)
    for (const w of sessionEnv.warnings) this.reportAppError(w)
  }

  /** 绑定了该项目的窗口。 */
  windowsOf(slug: string): WindowId[] {
    return [...this.bindings].filter(([, s]) => s === slug).map(([id]) => id)
  }

  /** 只发给绑定了该项目的窗口。 */
  pushProject(slug: string, channel: string, ...args: unknown[]): void {
    for (const id of this.windowsOf(slug)) this.deps.host.send(id, channel, ...args)
  }

  requireBound(windowId: WindowId): ProjectContext {
    const slug = this.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.contexts.get(slug)
    if (!ctx) throw new Error('此窗口尚未打开项目')
    return ctx
  }

  requireSessionName(windowId: WindowId, name: string): ProjectContext {
    const ctx = this.requireBound(windowId)
    if (!Object.values(ctx.sessionNames).includes(name)) throw new Error(`会话 ${name} 不属于当前项目`)
    return ctx
  }

  /** 应用级错误：记录日志、保留最近若干条供界面拉取，并推送给全部窗口。 */
  /** 同一问题（规范化文本）6 小时内只在界面重复提示一次；首次与累计次数照常记日志。 */
  reportAppError(message: string): void {
    console.error(`[应用] ${message}`)
    const key = message.replace(/\d+/g, '#')
    const seen = this.appErrorSeen.get(key)
    const now = Date.now()
    if (seen !== undefined && now - seen.at < 6 * 60 * 60_000) {
      seen.count += 1
      return
    }
    this.appErrorSeen.set(key, { count: 1, at: now })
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

  private requireContext(slug: string): ProjectContext {
    const ctx = this.contexts.get(slug)
    if (!ctx) throw new Error(`项目 ${slug} 未加载`)
    return ctx
  }

  /** 调研助手的 MCP 请求：只认正在运行的那次调研自己的凭证。 */
  resolveResearchMcp(project: string, session: string, token: string): AssistantToolContext | undefined {
    return this.contexts.get(project)?.research.toolsFor(session, (expected) => tokenMatches(expected, token))
  }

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
        ctx = this.contexts.get(project) ?? this.contexts_.buildContext(cfg)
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
      repoDocs: ctx.repoDocs,
      reviews: ctx.reviews,
      quick: ctx.quick,
      agentControl: ctx.agentControl,
      agentWrite: this.agentWriteDeps(ctx),
      // flagship_* 只读工具（TK-357 / D-67）：原始数据在这里取，打码与裁剪在 mcp/flagshipReadTools 里完成
      flagshipRead: {
        listProjects: () => this.store.list(),
        openSlugs: () => new Set([...this.contexts.values()].filter((c) => c.activated).map((c) => c.cfg.slug)),
        backgroundSlugs: () => new Set(this.backgroundProjects()),
        settings: () => this.deps.settings,
        secrets: () => this.settingsOps.readSecrets(),
        effective: (role) => ({ model: ctx.sessions.configuredModelOf(role), modelProvider: ctx.sessions.effectiveProviderOf(role), contextLimit: ctx.sessions.effectiveContextLimitOfRole(role) })
      },
      session,
      sessionNames: ctx.sessionNames,
      board: ctx.board,
      schedulers: ctx.schedulers,
      monitors: ctx.monitors,
      onSchedulerFired: () => void this.taskCycle.checkDispatch(),
      events: ctx.events,
      attachmentsDir: join(ctx.dir, 'attachments'),
      sessions: ctx.sessions,
      memory: ctx.memory,
      onMemoryChanged: (role) => void this.memories.refreshPromptOf(ctx, role),
      branchExists: (branch) => this.patrol.branchExists(ctx.cfg.slug, branch),
      resolveMergeCommit: () => commitOf(ctx.cfg.repoPath, ctx.cfg.mainBranch, this.releaseGit.gitDeps()),
      autoRestartStale: () => this.staleLogin.autoRestartStale(),
      runMode: () => this.deps.settings.runMode ?? DEFAULT_RUN_MODE,
      restartSessions: (o) => this.workers.restartSessionsOf(ctx, { ...o, actor: session }),
      setWorkerDisabled: (role, input) => this.workers.setDisabled(ctx, role, input, session).then((r) => r.text),
      // 模型 Profile（TK-278）
      modelProfiles: () => ({ profiles: this.deps.settings.modelProfiles ?? {}, projectProfile: ctx.cfg.modelProfile }),
      setModelProfile: async (name, slots) => {
        await this.updateSettings({ modelProfiles: { ...(this.deps.settings.modelProfiles ?? {}), [name]: slots } })
        return `已保存模型 Profile ${name}（引用它的项目里绑定槽位的会话将跟随切换）`
      },
      deleteModelProfile: async (name) => {
        const cur = this.deps.settings.modelProfiles
        if (cur?.[name] === undefined) throw new Error(`模型 Profile ${name} 不存在`)
        const next = { ...cur }
        delete next[name]
        await this.updateSettings({ modelProfiles: next })
        return `已删除模型 Profile ${name}（引用它的项目已回退为不使用）`
      },
      setProjectModelProfile: (name) =>
        this.workers.updateProjectSettingsOnCtx(ctx, { modelProfile: name }).then((cfg) => (cfg.modelProfile === undefined ? '本项目已取消引用模型 Profile' : `本项目已引用模型 Profile ${cfg.modelProfile}`)),
      setSessionSlot: async (role, slot) => {
        await this.workers.updateSessionOnCtx(ctx, role, { profileSlot: slot })
        return slot === null ? `${role} 已改为写死模型（不跟随 Profile）` : `${role} 已绑定槽位 ${slot}`
      },
      renameWorker: async (role, displayName) => {
        const before = ctx.cfg.sessions.find((s) => s.role === role)?.displayName
        await this.workers.updateSessionOnCtx(ctx, role, { displayName })
        return `${role} 的显示名已改为 ${displayName}（原 ${before ?? '无'}）；编号与会话名不变`
      },
      wakeSessions: (roles, waitMs) => this.injection.wakeAndWait(ctx, roles, waitMs),
      projectPeers: () => this.userInput.peersOf(ctx),
      crossProject: {
        peers: () => this.crossProject.peers(ctx.cfg.slug),
        ask: (project, body, kind) => this.crossProject.ask(ctx.cfg.slug, project, body, kind),
        reply: (id, body, done, rejected) => this.crossProject.reply(ctx.cfg.slug, id, body, done, rejected),
        thread: (id) => this.crossProject.thread(ctx.cfg.slug, id)
      },
      resources: {
        // agent 看不到占用检查命令的原文（D-119）
        snapshot: () => {
          const snap = this.resources.snapshot()
          return { ...snap, mutexes: snap.mutexes?.map(withoutCheckCommand), conditions: snap.conditions?.map(withoutScript) }
        },
        project: ctx.cfg.slug,
        acquire: (taskId, resource) => this.resources.mutex.acquire(ctx, session, taskId, resource).then((r) => r.text),
        release: (taskId, resource) => this.resources.mutex.release(ctx, session, taskId, resource),
        request: (tasks, reason) => this.resources.requestFor(ctx, tasks, reason),
        submitCondition: (input) => this.resources.condition.submit(ctx.cfg.slug, input),
        cancel: (id) => this.resources.service.cancel(id, { project: ctx.cfg.slug })
      },
      deferMerge: (taskId, reason, detail) => {
        // 新流程（TK-514 / TK-46，本机看板）：reviewer 在自己的 worktree 合并，主工作目录的状态与它无关。
        // 旧流程的「暂缓」在这里只会造成空转（tracker 检查的主工作目录本来就干净 → 立即通知解除 → reviewer 再暂缓）。
        // 不记录暂缓、直接返回引导文字，让 reviewer 按新流程重做。
        const reviewerCwd = ctx.cfg.sessions.find((s) => s.role === 'reviewer')?.cwd
        if (reviewerCwd === 'worktree') {
          return `新流程（reviewer 在自己的 worktree 合并）下不需要 merge_defer：合并前不需要主工作目录处于任何状态，也不需要在自己的 worktree 里检出主工作分支（git branch --show-current 不是主工作分支是正常的）。直接按提示词的合并步骤继续：git switch -c review/<任务号>-<时间戳> ${ctx.cfg.mainBranch}，合并任务分支、跑合并前检查、提交，主工作分支由 app 快进。`
        }
        ctx.mergeDefer.defer(taskId, reason, detail)
        return undefined
      },
      submitArchivePlan: (id, include, cleanup) => this.archiveRequests.submitPlan(ctx.cfg.slug, id, { include, cleanup }, session),
      subRepos: ctx.subRepos,
      landMerge: (taskId, landing) => ctx.mergeDefer.landOrDefer(taskId, landing),
      research: {
        start: (i) => ctx.research.start(i),
        cancel: (id) => ctx.research.cancel(id, 'lead'),
        get: async (id) => fullText(await ctx.research.store.get(id))
      },
      phaseBlock: (id) => ctx.fullTest.phaseBlock(id),
      architectWaits: ctx.architectWaits,
      // 合并 / 标记完成前的把关（本机看板 D-10 / TK-62）：关联着开着的讨论时，负责人要先在里面回复过
      discussionGate: (taskId, action) => {
        const sync = ctx.taskDiscussionSync
        if (!sync) return Promise.resolve()
        return ctx.board.getTask(taskId).then((t) => sync.assertAssigneeReplied(t, action))
      },
      deliverToSession: (role, key, text) => {
        const name = activeSessionNames(ctx.cfg, ctx.sessionNames)[role]
        if (name !== undefined) this.injection.deliver(ctx, name, key, text, 'notice')
      },
      ...(switchOn(ctx.cfg, 'directToArchitect') ? {} : { notifyTriage: (text: string) => ctx.bridge.notice(text) }),
      currentSlug: ctx.cfg.slug,
      moveInput: async (inputSeq, targetSlug) => {
        const windowId = this.windowsOf(ctx.cfg.slug).find((w) => this.deps.host.exists(w))
        if (windowId === undefined) throw new Error('当前项目没有打开的窗口，无法移动')
        await this.userInput.moveUserInput(windowId, inputSeq, targetSlug)
        return `用户输入 #${inputSeq} 已移到项目 ${targetSlug}`
      }
    }
  }

  /** 退出时：停止全部项目的轮询、结束全部 attach 进程（不停止 claude 后台会话）。 */
  /** 正在更新或发布：卡死守护不处理（TK-564） */
  isUpdatingOrReleasing(): boolean {
    return this.updater.state.phase === 'building' || this.releaser.state.phase === 'releasing'
  }

  /** 上次卡死被守护处理过：在项目时间线告诉用户。 */
  noteHang(slug: string, text: string): void {
    this.contexts
      .get(slug)
      ?.events.append({ actor: APP_EVENT_ACTOR, kind: 'notice', level: 'warn', text })
      .catch((e: unknown) => console.error('[守护] 写入事件失败：', errMsg(e)))
  }

  /** app 退出：立即结束全部项目的 watch 脚本（进程组）。正常退出与 e2e 收尾都走这里（TK-671）。 */
  stopMonitorsForExit(): void {
    for (const ctx of this.contexts.values()) ctx.monitors.stopForExit()
  }

  dispose(): void {
    this.stopMonitorsForExit()
    this.disposeDataFileNotifier()
    this.resources.dispose()
    this.external.service.dispose()
    this.smartNetwork.dispose()
    this.overview.dispose()
    this.backgroundIdle.dispose()
    this.updater.stop()
    this.restartGate.dispose()
    // 正在跑的主工作目录初始化是独立进程组，app 退出要结束它
    this.setup.integration.abortAll()
    for (const ctx of this.contexts.values()) {
      ctx.login.dispose()
      // 正在跑的合并 / 直改检查是独立进程组，app 退出不会带走它们（本机看板 TK-575）
      ctx.appMerge.stop()
      ctx.branchPush.stop()
      ctx.fullTest.stop()
      ctx.checkSetup.stop()
      ctx.research.stop()
      ctx.quick.stop()
    }
    if (this.userInput.undeliveredTimer) clearInterval(this.userInput.undeliveredTimer)
    this.userInput.undeliveredTimer = undefined
    if (this.releaseGit.releasedTimer) clearInterval(this.releaseGit.releasedTimer)
    this.releaseGit.releasedTimer = undefined
    if (this.taskCycle.reviewTimer) clearInterval(this.taskCycle.reviewTimer)
    this.taskCycle.reviewTimer = undefined
    if (this.patrol.watchdogTimer) clearInterval(this.patrol.watchdogTimer)
    this.patrol.watchdogTimer = undefined
    if (this.staleLogin.staleTimer) clearInterval(this.staleLogin.staleTimer)
    this.staleLogin.staleTimer = undefined
    if (this.taskCycle.schedulerTimer) clearInterval(this.taskCycle.schedulerTimer)
    this.taskCycle.schedulerTimer = undefined
    if (this.terminals.attachTimer) clearInterval(this.terminals.attachTimer)
    this.terminals.attachTimer = undefined
    this.cost.dispose()
    this.sleepGuard.dispose()
    this.sleeps.stop()
    if (this.sleepCost.sleepTimer) clearInterval(this.sleepCost.sleepTimer)
    this.sleepCost.sleepTimer = undefined
    this.claudeRuntime.agentsPoller?.dispose()
    if (this.overload.execLogTimer) clearInterval(this.overload.execLogTimer)
    this.overload.execLogTimer = undefined
    if (this.contextMonitor.contextTimer) clearInterval(this.contextMonitor.contextTimer)
    this.contextMonitor.contextTimer = undefined
    this.activitySummary.stop()
    if (this.crossProjectTimer) clearInterval(this.crossProjectTimer)
    this.crossProjectTimer = undefined
    if (this.releaseTimer) clearInterval(this.releaseTimer)
    this.releaseTimer = undefined
    for (const ctx of this.contexts.values()) this.lifecycle.deactivate(ctx)
    this.ptyHub.dispose()
    this.trustTerminals.dispose()
    this.setupAssistants.dispose()
    this.coordinator.dispose()
  }

  /** dispose 之后再等后台还没结束的加锁写入（events 追加等）收尾：测试删除数据目录前必须等它（TK-142）。 */
  async disposeAsync(): Promise<void> {
    this.dispose()
    await whenLocksIdle()
  }

  setWindowGeometry(...a: Parameters<WindowStateService['setWindowGeometry']>): ReturnType<WindowStateService['setWindowGeometry']> { return this.windowState.setWindowGeometry(...a) }
  noteWindowFocus(...a: Parameters<WindowStateService['noteWindowFocus']>): ReturnType<WindowStateService['noteWindowFocus']> { return this.windowState.noteWindowFocus(...a) }
  forgetWindow(...a: Parameters<WindowStateService['forgetWindow']>): ReturnType<WindowStateService['forgetWindow']> { return this.windowState.forgetWindow(...a) }
  getRunStats(q: RunStatsQuery): Promise<RunStats> { return this.runStats.compute(q) }
  openRunStatMessage(slug: string, ref: string): Promise<void> { return this.windowState.openRunStatMessage(slug, ref) }
  openCostWindow(...a: Parameters<WindowStateService['openCostWindow']>): ReturnType<WindowStateService['openCostWindow']> { return this.windowState.openCostWindow(...a) }
  setCostWindowGeometry(...a: Parameters<WindowStateService['setCostWindowGeometry']>): ReturnType<WindowStateService['setCostWindowGeometry']> { return this.windowState.setCostWindowGeometry(...a) }
  costWindowToRestore(...a: Parameters<WindowStateService['costWindowToRestore']>): ReturnType<WindowStateService['costWindowToRestore']> { return this.windowState.costWindowToRestore(...a) }
  /**
   * 全局模型 Profile 变化后（TK-278，settingsOps 调用）：
   * ① 被删除的 profile 清除项目引用（配置回退为不使用，写时间线）；
   * ② 运行中且绑定槽位、有效模型或 modelProvider 变了的会话标记「任务完成后自动重启」；modelProvider 可能变，同步限额徽标。
   * 默认 Model Provider / 默认 Profile 变化（TK-332）同样走 ②：prevDefaults 是变化前的默认值，有效值真的变了的会话才被标记。
   */
  async applyModelProfilesChange(prev: ModelProfiles | undefined, prevDefaults?: ModelDefaults): Promise<void> {
    const next = this.deps.settings.modelProfiles
    const nextSmart = this.deps.settings.smartProfiles
    // 删掉的静态 Profile 与智能 Profile（TK-333）都要清除项目引用
    const prevNames = [...Object.keys(prev ?? {}), ...Object.keys(prevDefaults?.smart?.profiles ?? {})]
    const removed = prevNames.filter((n) => next?.[n] === undefined && nextSmart?.[n] === undefined)
    const cleared = new Set<string>()
    for (const name of removed) {
      for (const p of await this.store.list()) {
        if (p.modelProfile !== name) continue
        const ctx = this.contexts.get(p.slug)
        if (ctx && ctx.activated) {
          cleared.add(p.slug)
          await this.workers.clearModelProfileRef(ctx, name, prev)
        } else {
          await this.store.update(p.slug, (cfg) => {
            const nextCfg: ProjectConfig = { ...cfg }
            delete nextCfg.modelProfile
            return nextCfg
          })
        }
      }
    }
    for (const ctx of this.contexts.values()) {
      if (!ctx.activated || cleared.has(ctx.cfg.slug)) continue
      await this.workers.freshOnProfileChange(ctx, { profiles: prev, projectProfile: ctx.cfg.modelProfile, ...(prevDefaults ? { defaults: prevDefaults } : {}) }, prevDefaults && (prevDefaults.profile !== this.deps.settings.defaultModelProfile || prevDefaults.provider !== this.deps.settings.defaultModelProvider) ? '默认模型 Profile / Model Provider 已变更' : '引用的模型 Profile 内容已变更')
    }
    await this.quota.syncBadges().catch((e: unknown) => console.error('[限额] 同步徽标失败：', errMsg(e)))
  }


  /** 用户点限额徽标「额度已恢复，立即解除」（TK-64）：解除当前项目该角色所属账号的限额；该账号没有限额时返回 false。 */
  quotaResume(windowId: WindowId, role: string): Promise<boolean> {
    const ctx = this.requireBound(windowId)
    if (!ctx.cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
    return this.quota.manualResume(ctx, role)
  }
  openOverviewWindow(...a: Parameters<WindowStateService['openOverviewWindow']>): ReturnType<WindowStateService['openOverviewWindow']> { return this.windowState.openOverviewWindow(...a) }
  openNewProjectWindow(...a: Parameters<WindowStateService['openNewProjectWindow']>): ReturnType<WindowStateService['openNewProjectWindow']> { return this.windowState.openNewProjectWindow(...a) }
  setOverviewWindowGeometry(...a: Parameters<WindowStateService['setOverviewWindowGeometry']>): ReturnType<WindowStateService['setOverviewWindowGeometry']> { return this.windowState.setOverviewWindowGeometry(...a) }
  overviewWindowToRestore(...a: Parameters<WindowStateService['overviewWindowToRestore']>): ReturnType<WindowStateService['overviewWindowToRestore']> { return this.windowState.overviewWindowToRestore(...a) }
  openTaskInProject(...a: Parameters<WindowStateService['openTaskInProject']>): ReturnType<WindowStateService['openTaskInProject']> { return this.windowState.openTaskInProject(...a) }
  saveWindowStateNow(...a: Parameters<WindowStateService['saveWindowStateNow']>): ReturnType<WindowStateService['saveWindowStateNow']> { return this.windowState.saveWindowStateNow(...a) }
  hasUncommittedInput(...a: Parameters<WindowStateService['hasUncommittedInput']>): ReturnType<WindowStateService['hasUncommittedInput']> { return this.windowState.hasUncommittedInput(...a) }
  closeInfo(...a: Parameters<WindowStateService['closeInfo']>): ReturnType<WindowStateService['closeInfo']> { return this.windowState.closeInfo(...a) }
  stopProject(...a: Parameters<WindowStateService['stopProject']>): ReturnType<WindowStateService['stopProject']> { return this.windowState.stopProject(...a) }
  stopProjectBySlug(...a: Parameters<WindowStateService['stopProjectBySlug']>): ReturnType<WindowStateService['stopProjectBySlug']> { return this.windowState.stopProjectBySlug(...a) }
  backgroundCloseInfos(...a: Parameters<WindowStateService['backgroundCloseInfos']>): ReturnType<WindowStateService['backgroundCloseInfos']> { return this.windowState.backgroundCloseInfos(...a) }
  backgroundToRestore(...a: Parameters<WindowStateService['backgroundToRestore']>): ReturnType<WindowStateService['backgroundToRestore']> { return this.windowState.backgroundToRestore(...a) }
  recordUnstopped(...a: Parameters<WindowStateService['recordUnstopped']>): ReturnType<WindowStateService['recordUnstopped']> { return this.windowState.recordUnstopped(...a) }
  prepareQuit(...a: Parameters<WindowStateService['prepareQuit']>): ReturnType<WindowStateService['prepareQuit']> { return this.windowState.prepareQuit(...a) }
  projectsToRestore(...a: Parameters<WindowStateService['projectsToRestore']>): ReturnType<WindowStateService['projectsToRestore']> { return this.windowState.projectsToRestore(...a) }
  windowsToRestore(...a: Parameters<WindowStateService['windowsToRestore']>): ReturnType<WindowStateService['windowsToRestore']> { return this.windowState.windowsToRestore(...a) }
  readyOrAttach(...a: Parameters<TerminalAttachService['readyOrAttach']>): ReturnType<TerminalAttachService['readyOrAttach']> { return this.terminals.readyOrAttach(...a) }
  writeOrQueue(...a: Parameters<TerminalAttachService['writeOrQueue']>): ReturnType<TerminalAttachService['writeOrQueue']> { return this.terminals.writeOrQueue(...a) }
  setTerminalViewed(...a: Parameters<TerminalAttachService['setTerminalViewed']>): ReturnType<TerminalAttachService['setTerminalViewed']> { return this.terminals.setTerminalViewed(...a) }
  getLoadingState(...a: Parameters<LoadingScreenService['getLoadingState']>): ReturnType<LoadingScreenService['getLoadingState']> { return this.loadingScreen.getLoadingState(...a) }
  retryLoading(...a: Parameters<LoadingScreenService['retryLoading']>): ReturnType<LoadingScreenService['retryLoading']> { return this.loadingScreen.retryLoading(...a) }
  dismissLoading(...a: Parameters<LoadingScreenService['dismissLoading']>): ReturnType<LoadingScreenService['dismissLoading']> { return this.loadingScreen.dismissLoading(...a) }
  openLogs(...a: Parameters<LoadingScreenService['openLogs']>): ReturnType<LoadingScreenService['openLogs']> { return this.loadingScreen.openLogs(...a) }
  sendToRoadmap(...a: Parameters<UserInputService['sendToRoadmap']>): ReturnType<UserInputService['sendToRoadmap']> { return this.userInput.sendToRoadmap(...a) }
  sendToFiles(...a: Parameters<UserInputService['sendToFiles']>): ReturnType<UserInputService['sendToFiles']> { return this.userInput.sendToFiles(...a) }
  sendToFilePreview(...a: Parameters<UserInputService['sendToFilePreview']>): ReturnType<UserInputService['sendToFilePreview']> { return this.userInput.sendToFilePreview(...a) }
  /** agent 操控（TK-356）：本窗口项目的确认框架 */
  /** agent 操控写入类工具的依赖（TK-358） */
  agentWriteDeps(ctx: ProjectContext): AgentWriteDeps {
    return buildAgentWriteDeps(ctx, this)
  }

  agentControlOf(windowId: WindowId): AgentControlService {
    return this.requireBound(windowId).agentControl
  }
  sendToObject(...a: Parameters<UserInputService['sendToObject']>): ReturnType<UserInputService['sendToObject']> { return this.userInput.sendToObject(...a) }
  sendUserInput(...a: Parameters<UserInputService['sendUserInput']>): ReturnType<UserInputService['sendUserInput']> { return this.userInput.sendUserInput(...a) }
  listOpenProjects(...a: Parameters<UserInputService['listOpenProjects']>): ReturnType<UserInputService['listOpenProjects']> { return this.userInput.listOpenProjects(...a) }
  forwardUserInput(...a: Parameters<UserInputService['forwardUserInput']>): ReturnType<UserInputService['forwardUserInput']> { return this.userInput.forwardUserInput(...a) }
  detachFollowUp(...a: Parameters<UserInputService['detachFollowUp']>): ReturnType<UserInputService['detachFollowUp']> { return this.userInput.detachFollowUp(...a) }
  moveUserInput(...a: Parameters<UserInputService['moveUserInput']>): ReturnType<UserInputService['moveUserInput']> { return this.userInput.moveUserInput(...a) }
  saveAttachment(...a: Parameters<UserInputService['saveAttachment']>): ReturnType<UserInputService['saveAttachment']> { return this.userInput.saveAttachment(...a) }
  readAttachment(...a: Parameters<UserInputService['readAttachment']>): ReturnType<UserInputService['readAttachment']> { return this.userInput.readAttachment(...a) }
  startUndeliveredChecks(...a: Parameters<UserInputService['startUndeliveredChecks']>): ReturnType<UserInputService['startUndeliveredChecks']> { return this.userInput.startUndeliveredChecks(...a) }
  requeueUnroutedInputs(...a: Parameters<UserInputService['requeueUnrouted']>): ReturnType<UserInputService['requeueUnrouted']> { return this.userInput.requeueUnrouted(...a) }
  checkUndelivered(...a: Parameters<UserInputService['checkUndelivered']>): ReturnType<UserInputService['checkUndelivered']> { return this.userInput.checkUndelivered(...a) }
  resendInput(...a: Parameters<UserInputService['resendInput']>): ReturnType<UserInputService['resendInput']> { return this.userInput.resendInput(...a) }
  readClaudeMemory(...a: Parameters<MemoryOpsService['readClaudeMemory']>): ReturnType<MemoryOpsService['readClaudeMemory']> { return this.memories.readClaudeMemory(...a) }
  openClaudeMemoryDir(...a: Parameters<MemoryOpsService['openClaudeMemoryDir']>): ReturnType<MemoryOpsService['openClaudeMemoryDir']> { return this.memories.openClaudeMemoryDir(...a) }
  getMemory(...a: Parameters<MemoryOpsService['getMemory']>): ReturnType<MemoryOpsService['getMemory']> { return this.memories.getMemory(...a) }
  saveMemory(...a: Parameters<MemoryOpsService['saveMemory']>): ReturnType<MemoryOpsService['saveMemory']> { return this.memories.saveMemory(...a) }
  getSleepGuard(...a: Parameters<SleepCostService['getSleepGuard']>): ReturnType<SleepCostService['getSleepGuard']> { return this.sleepCost.getSleepGuard(...a) }
  startSleepGuard(...a: Parameters<SleepCostService['startSleepGuard']>): ReturnType<SleepCostService['startSleepGuard']> { return this.sleepCost.startSleepGuard(...a) }
  noteSystemSleep(...a: Parameters<SleepCostService['noteSystemSleep']>): ReturnType<SleepCostService['noteSystemSleep']> { return this.sleepCost.noteSystemSleep(...a) }
  costSummary(...a: Parameters<SleepCostService['costSummary']>): ReturnType<SleepCostService['costSummary']> { return this.sleepCost.costSummary(...a) }
  costByTask(...a: Parameters<SleepCostService['costByTask']>): ReturnType<SleepCostService['costByTask']> { return this.sleepCost.costByTask(...a) }
  costRealtime(...a: Parameters<SleepCostService['costRealtime']>): ReturnType<SleepCostService['costRealtime']> { return this.sleepCost.costRealtime(...a) }
  startCost(...a: Parameters<SleepCostService['startCost']>): ReturnType<SleepCostService['startCost']> { return this.sleepCost.startCost(...a) }
  costTimeline(...a: Parameters<SleepCostService['costTimeline']>): ReturnType<SleepCostService['costTimeline']> { return this.sleepCost.costTimeline(...a) }
  costSubscribe(...a: Parameters<SleepCostService['costSubscribe']>): ReturnType<SleepCostService['costSubscribe']> { return this.sleepCost.costSubscribe(...a) }
  costRebuild(...a: Parameters<SleepCostService['costRebuild']>): ReturnType<SleepCostService['costRebuild']> { return this.sleepCost.costRebuild(...a) }
  startContextMonitor(...a: Parameters<ContextMonitorService['startContextMonitor']>): ReturnType<ContextMonitorService['startContextMonitor']> { return this.contextMonitor.startContextMonitor(...a) }
  startActivitySummary(): void { this.activitySummary.start() }
  refreshContext(...a: Parameters<ContextMonitorService['refreshContext']>): ReturnType<ContextMonitorService['refreshContext']> { return this.contextMonitor.refreshContext(...a) }
  getExecStats(...a: Parameters<OverloadService['getExecStats']>): ReturnType<OverloadService['getExecStats']> { return this.overload.getExecStats(...a) }
  getSystemLoad(...a: Parameters<OverloadService['getSystemLoad']>): ReturnType<OverloadService['getSystemLoad']> { return this.overload.getSystemLoad(...a) }
  killCommand(...a: Parameters<OverloadService['killCommand']>): ReturnType<OverloadService['killCommand']> { return this.overload.killCommand(...a) }
  startExecStatsLog(...a: Parameters<OverloadService['startExecStatsLog']>): ReturnType<OverloadService['startExecStatsLog']> { return this.overload.startExecStatsLog(...a) }
  startWatchdog(...a: Parameters<PatrolService['startWatchdog']>): ReturnType<PatrolService['startWatchdog']> { return this.patrol.startWatchdog(...a) }
  runWatchdog(...a: Parameters<PatrolService['runWatchdog']>): ReturnType<PatrolService['runWatchdog']> { return this.patrol.runWatchdog(...a) }
  reportWatchdog(...a: Parameters<PatrolService['reportWatchdog']>): ReturnType<PatrolService['reportWatchdog']> { return this.patrol.reportWatchdog(...a) }
  startTaskReviews(...a: Parameters<TaskCycleService['startTaskReviews']>): ReturnType<TaskCycleService['startTaskReviews']> { return this.taskCycle.startTaskReviews(...a) }
  checkSchedules(...a: Parameters<TaskCycleService['checkSchedules']>): ReturnType<TaskCycleService['checkSchedules']> { return this.taskCycle.checkSchedules(...a) }
  /** 定期作废超过 10 分钟没被接收的跨项目话题（TK-361） */
  startCrossProject(): void {
    this.crossProjectTimer ??= setInterval(() => {
      void this.crossProject.sweep().catch((e: unknown) => console.error('[跨项目] 超时检查失败：', errMsg(e)))
      void this.coordinator.checkFollowUps()
    }, SWEEP_INTERVAL_MS)
  }
  startSchedulers(...a: Parameters<TaskCycleService['startSchedulers']>): ReturnType<TaskCycleService['startSchedulers']> { return this.taskCycle.startSchedulers(...a) }
  checkSchedulers(...a: Parameters<TaskCycleService['checkSchedulers']>): ReturnType<TaskCycleService['checkSchedulers']> { return this.taskCycle.checkSchedulers(...a) }
  checkDispatch(...a: Parameters<TaskCycleService['checkDispatch']>): ReturnType<TaskCycleService['checkDispatch']> { return this.taskCycle.checkDispatch(...a) }
  checkTaskReviews(...a: Parameters<TaskCycleService['checkTaskReviews']>): ReturnType<TaskCycleService['checkTaskReviews']> { return this.taskCycle.checkTaskReviews(...a) }
  preWakeOnTyping(...a: Parameters<HibernateService['preWakeOnTyping']>): ReturnType<HibernateService['preWakeOnTyping']> { return this.hibernate.preWakeOnTyping(...a) }
  checkHibernate(...a: Parameters<HibernateService['checkHibernate']>): ReturnType<HibernateService['checkHibernate']> { return this.hibernate.checkHibernate(...a) }
  listMonitors(...a: Parameters<BoardIpcService['listMonitors']>): ReturnType<BoardIpcService['listMonitors']> { return this.boardIpc.listMonitors(...a) }
  getMonitor(...a: Parameters<BoardIpcService['getMonitor']>): ReturnType<BoardIpcService['getMonitor']> { return this.boardIpc.getMonitor(...a) }
  approveMonitor(...a: Parameters<BoardIpcService['approveMonitor']>): ReturnType<BoardIpcService['approveMonitor']> { return this.boardIpc.approveMonitor(...a) }
  revertMonitor(...a: Parameters<BoardIpcService['revertMonitor']>): ReturnType<BoardIpcService['revertMonitor']> { return this.boardIpc.revertMonitor(...a) }
  restartMonitor(...a: Parameters<BoardIpcService['restartMonitor']>): ReturnType<BoardIpcService['restartMonitor']> { return this.boardIpc.restartMonitor(...a) }
  createMonitor(...a: Parameters<BoardIpcService['createMonitor']>): ReturnType<BoardIpcService['createMonitor']> { return this.boardIpc.createMonitor(...a) }
  updateMonitor(...a: Parameters<BoardIpcService['updateMonitor']>): ReturnType<BoardIpcService['updateMonitor']> { return this.boardIpc.updateMonitor(...a) }
  archiveMonitor(...a: Parameters<BoardIpcService['archiveMonitor']>): ReturnType<BoardIpcService['archiveMonitor']> { return this.boardIpc.archiveMonitor(...a) }
  readMonitorHistory(...a: Parameters<BoardIpcService['readMonitorHistory']>): ReturnType<BoardIpcService['readMonitorHistory']> { return this.boardIpc.readMonitorHistory(...a) }
  listSchedulers(...a: Parameters<BoardIpcService['listSchedulers']>): ReturnType<BoardIpcService['listSchedulers']> { return this.boardIpc.listSchedulers(...a) }
  getScheduler(...a: Parameters<BoardIpcService['getScheduler']>): ReturnType<BoardIpcService['getScheduler']> { return this.boardIpc.getScheduler(...a) }
  setSchedulerEnabled(...a: Parameters<BoardIpcService['setSchedulerEnabled']>): ReturnType<BoardIpcService['setSchedulerEnabled']> { return this.boardIpc.setSchedulerEnabled(...a) }
  runSchedulerNow(...a: Parameters<BoardIpcService['runSchedulerNow']>): ReturnType<BoardIpcService['runSchedulerNow']> { return this.boardIpc.runSchedulerNow(...a) }
  renameScheduler(...a: Parameters<BoardIpcService['renameScheduler']>): ReturnType<BoardIpcService['renameScheduler']> { return this.boardIpc.renameScheduler(...a) }
  updateScheduler(...a: Parameters<BoardIpcService['updateScheduler']>): ReturnType<BoardIpcService['updateScheduler']> { return this.boardIpc.updateScheduler(...a) }
  archiveScheduler(...a: Parameters<BoardIpcService['archiveScheduler']>): ReturnType<BoardIpcService['archiveScheduler']> { return this.boardIpc.archiveScheduler(...a) }
  listPhases(...a: Parameters<BoardIpcService['listPhases']>): ReturnType<BoardIpcService['listPhases']> { return this.boardIpc.listPhases(...a) }
  getPhaseStats(...a: Parameters<BoardIpcService['getPhaseStats']>): ReturnType<BoardIpcService['getPhaseStats']> { return this.boardIpc.getPhaseStats(...a) }
  createPhase(...a: Parameters<BoardIpcService['createPhase']>): ReturnType<BoardIpcService['createPhase']> { return this.boardIpc.createPhase(...a) }
  updatePhase(...a: Parameters<BoardIpcService['updatePhase']>): ReturnType<BoardIpcService['updatePhase']> { return this.boardIpc.updatePhase(...a) }
  startPhase(...a: Parameters<BoardIpcService['startPhase']>): ReturnType<BoardIpcService['startPhase']> { return this.boardIpc.startPhase(...a) }
  setTaskPhase(...a: Parameters<BoardIpcService['setTaskPhase']>): ReturnType<BoardIpcService['setTaskPhase']> { return this.boardIpc.setTaskPhase(...a) }
  checkReleased(...a: Parameters<ReleaseGitService['checkReleased']>): ReturnType<ReleaseGitService['checkReleased']> { return this.releaseGit.checkReleased(...a) }
  updateTaskDispatch(...a: Parameters<ReleaseGitService['updateTaskDispatch']>): ReturnType<ReleaseGitService['updateTaskDispatch']> { return this.releaseGit.updateTaskDispatch(...a) }
  getDispatchWaits(): ReturnType<TaskCycleService['allWaits']> { return this.taskCycle.allWaits() }
  startTaskNow(...a: Parameters<ReleaseGitService['startTaskNow']>): ReturnType<ReleaseGitService['startTaskNow']> { return this.releaseGit.startTaskNow(...a) }
  markTaskReleased(...a: Parameters<ReleaseGitService['markTaskReleased']>): ReturnType<ReleaseGitService['markTaskReleased']> { return this.releaseGit.markTaskReleased(...a) }
  updateTaskTiming(...a: Parameters<ReleaseGitService['updateTaskTiming']>): ReturnType<ReleaseGitService['updateTaskTiming']> { return this.releaseGit.updateTaskTiming(...a) }
  setTaskBlocked(...a: Parameters<ReleaseGitService['setTaskBlocked']>): ReturnType<ReleaseGitService['setTaskBlocked']> { return this.releaseGit.setTaskBlocked(...a) }
  addTaskComment(...a: Parameters<ReleaseGitService['addTaskComment']>): ReturnType<ReleaseGitService['addTaskComment']> { return this.releaseGit.addTaskComment(...a) }
  gitDeps(...a: Parameters<ReleaseGitService['gitDeps']>): ReturnType<ReleaseGitService['gitDeps']> { return this.releaseGit.gitDeps(...a) }
  getTaskChanges(...a: Parameters<ReleaseGitService['getTaskChanges']>): ReturnType<ReleaseGitService['getTaskChanges']> { return this.releaseGit.getTaskChanges(...a) }
  getGitSnapshot(...a: Parameters<ReleaseGitService['getGitSnapshot']>): ReturnType<ReleaseGitService['getGitSnapshot']> { return this.releaseGit.getGitSnapshot(...a) }
  listRepoBranches(...a: Parameters<ReleaseGitService['listRepoBranches']>): ReturnType<ReleaseGitService['listRepoBranches']> { return this.releaseGit.listRepoBranches(...a) }
  compareGitBranches(...a: Parameters<ReleaseGitService['compareGitBranches']>): ReturnType<ReleaseGitService['compareGitBranches']> { return this.releaseGit.compareGitBranches(...a) }
  gitFetch(...a: Parameters<ReleaseGitService['gitFetch']>): ReturnType<ReleaseGitService['gitFetch']> { return this.releaseGit.gitFetch(...a) }
  checkAutoFetch(...a: Parameters<ReleaseGitService['checkAutoFetch']>): ReturnType<ReleaseGitService['checkAutoFetch']> { return this.releaseGit.checkAutoFetch(...a) }
  worktreeBranchOpts(...a: Parameters<WorkerConfigService['worktreeBranchOpts']>): ReturnType<WorkerConfigService['worktreeBranchOpts']> { return this.workers.worktreeBranchOpts(...a) }
  gitOps(...a: Parameters<WorkerConfigService['gitOps']>): ReturnType<WorkerConfigService['gitOps']> { return this.workers.gitOps(...a) }
  addWorker(...a: Parameters<WorkerConfigService['addWorker']>): ReturnType<WorkerConfigService['addWorker']> { return this.workers.addWorker(...a) }
  rerunWorktreeSetup(...a: Parameters<WorkerConfigService['rerunWorktreeSetup']>): ReturnType<WorkerConfigService['rerunWorktreeSetup']> { return this.workers.rerunWorktreeSetup(...a) }
  updateProjectSettings(...a: Parameters<WorkerConfigService['updateProjectSettings']>): ReturnType<WorkerConfigService['updateProjectSettings']> { return this.workers.updateProjectSettings(...a) }
  compareRepoProjectSettings(...a: Parameters<WorkerConfigService['compareRepoProjectSettings']>): ReturnType<WorkerConfigService['compareRepoProjectSettings']> { return this.workers.compareRepoProjectSettings(...a) }
  saveRepoProjectSettings(...a: Parameters<WorkerConfigService['saveRepoProjectSettings']>): ReturnType<WorkerConfigService['saveRepoProjectSettings']> { return this.workers.saveRepoProjectSettings(...a) }
  applyRepoProjectSettings(...a: Parameters<WorkerConfigService['applyRepoProjectSettings']>): ReturnType<WorkerConfigService['applyRepoProjectSettings']> { return this.workers.applyRepoProjectSettings(...a) }
  /** 「知道了」（本机看板 TK-27）：标记问题已知晓（窗口绑定的项目），重复报告降为提示 */
  /** app 自动合并（TK-557）：左栏「合并」行与它的弹窗 */
  async researchView(windowId: WindowId): Promise<ResearchView | null> { return (await this.contextOf(windowId)?.research.view()) ?? null }
  async researchCancel(windowId: WindowId, id: string): Promise<void> { await this.requireBound(windowId).research.cancel(id, 'user') }
  subRepoList(windowId: WindowId): SubRepoRegistry { return this.requireBound(windowId).subRepoList }
  subRepoConvert(windowId: WindowId, path: string, role: string): Promise<void> { return this.requireBound(windowId).subRepos.convertClone(path, role) }
  async taskSubRepos(windowId: WindowId, taskId: string): Promise<SubRepoChangeView[]> { const ctx = this.requireBound(windowId); return ctx.subRepos.view(await ctx.board.getTask(taskId)) }
  branchPushView(windowId: WindowId): BranchPushView | null { return this.contextOf(windowId)?.branchPush.view() ?? null }
  async checkSetupView(windowId: WindowId): Promise<CheckSetupView | null> { return (await this.contextOf(windowId)?.checkSetup.view()) ?? null }
  checkSetupSwitch(windowId: WindowId, key: CheckKey, on: boolean, opts?: { appMerge?: boolean }): Promise<void> { return this.requireBound(windowId).checkSetup.setSwitch(key, on, opts) }
  checkSetupConfigure(windowId: WindowId, key: CheckKey, ask?: string): Promise<void> { return this.requireBound(windowId).checkSetup.configure(key, ask) }
  checkSetupAct(windowId: WindowId, key: CheckKey, action: CheckAction): Promise<void> { return this.requireBound(windowId).checkSetup.act(key, action) }
  branchPushRetry(windowId: WindowId): Promise<void> { return this.requireBound(windowId).branchPush.retry() }
  appMergeView(windowId: WindowId): AppMergeView | null { return this.contextOf(windowId)?.appMerge.view() ?? null }
  async appMergeLog(windowId: WindowId): Promise<AppMergeLog | null> { return (await this.requireBound(windowId).appMerge.log()) ?? null }
  async fullTestView(windowId: WindowId): Promise<FullTestView | null> { return (await this.contextOf(windowId)?.fullTest.view()) ?? null }
  async fullTestLog(windowId: WindowId): Promise<AppMergeLog | null> { return (await this.requireBound(windowId).fullTest.log()) ?? null }
  fullTestStart(windowId: WindowId): Promise<void> { return this.requireBound(windowId).fullTest.runNow() }
  fullTestCancel(windowId: WindowId): Promise<void> { return this.requireBound(windowId).fullTest.cancel() }
  async verifyLog(windowId: WindowId): Promise<AppMergeLog | null> { return (await this.requireBound(windowId).appMerge.verifyLog()) ?? null }
  verifyScore(windowId: WindowId): Promise<VerifyScoreView> { return this.requireBound(windowId).verifyCoach.view() }
  verifyMemoryRevert(windowId: WindowId, id: number): Promise<void> { return this.requireBound(windowId).verifyCoach.revert(id, USER) }
  taskVerify(windowId: WindowId, taskId: string): Promise<TaskVerifyView> { return this.requireBound(windowId).appMerge.taskVerify(taskId) }
  appMergeCancel(windowId: WindowId, taskId: string): void { this.requireBound(windowId).appMerge.cancel(taskId) }
  appMergeRetry(windowId: WindowId, taskId: string): Promise<void> { return this.requireBound(windowId).appMerge.retry(taskId) }
  acknowledgeIssue(windowId: WindowId, issueKey: string): Promise<void> { return this.requireBound(windowId).issues.acknowledge(issueKey) }
  updateSession(...a: Parameters<WorkerConfigService['updateSession']>): ReturnType<WorkerConfigService['updateSession']> { return this.workers.updateSession(...a) }
  setWorkerDisabled(...a: Parameters<WorkerConfigService['setWorkerDisabled']>): ReturnType<WorkerConfigService['setWorkerDisabled']> { return this.workers.setWorkerDisabled(...a) }
  removeWorker(...a: Parameters<WorkerConfigService['removeWorker']>): ReturnType<WorkerConfigService['removeWorker']> { return this.workers.removeWorker(...a) }
  createMonitorSession(...a: Parameters<WorkerConfigService['createMonitorSession']>): ReturnType<WorkerConfigService['createMonitorSession']> { return this.workers.createMonitorSession(...a) }
  setMonitorCwd(...a: Parameters<WorkerConfigService['setMonitorCwd']>): ReturnType<WorkerConfigService['setMonitorCwd']> { return this.workers.setMonitorCwd(...a) }
  removeMonitorSession(...a: Parameters<WorkerConfigService['removeMonitorSession']>): ReturnType<WorkerConfigService['removeMonitorSession']> { return this.workers.removeMonitorSession(...a) }
  restartSessionsOf(...a: Parameters<WorkerConfigService['restartSessionsOf']>): ReturnType<WorkerConfigService['restartSessionsOf']> { return this.workers.restartSessionsOf(...a) }
  restartSessionsOfWindow(...a: Parameters<WorkerConfigService['restartSessionsOfWindow']>): ReturnType<WorkerConfigService['restartSessionsOfWindow']> { return this.workers.restartSessionsOfWindow(...a) }
  restartAllSessions(...a: Parameters<WorkerConfigService['restartAllSessions']>): ReturnType<WorkerConfigService['restartAllSessions']> { return this.workers.restartAllSessions(...a) }
  autoRestartStale(...a: Parameters<StaleLoginService['autoRestartStale']>): ReturnType<StaleLoginService['autoRestartStale']> { return this.staleLogin.autoRestartStale(...a) }
  startStaleRestarts(...a: Parameters<StaleLoginService['startStaleRestarts']>): ReturnType<StaleLoginService['startStaleRestarts']> { return this.staleLogin.startStaleRestarts(...a) }
  runStaleRestarts(...a: Parameters<StaleLoginService['runStaleRestarts']>): ReturnType<StaleLoginService['runStaleRestarts']> { return this.staleLogin.runStaleRestarts(...a) }
  strayAction(...a: Parameters<StaleLoginService['strayAction']>): ReturnType<StaleLoginService['strayAction']> { return this.staleLogin.strayAction(...a) }
  probeProfile(...a: Parameters<StaleLoginService['probeProfile']>): ReturnType<StaleLoginService['probeProfile']> { return this.staleLogin.probeProfile(...a) }
  getLoginState(...a: Parameters<StaleLoginService['getLoginState']>): ReturnType<StaleLoginService['getLoginState']> { return this.staleLogin.getLoginState(...a) }
  loginAction(...a: Parameters<StaleLoginService['loginAction']>): ReturnType<StaleLoginService['loginAction']> { return this.staleLogin.loginAction(...a) }
  startUpdateChecks(...a: Parameters<UpdateReleaseService['startUpdateChecks']>): ReturnType<UpdateReleaseService['startUpdateChecks']> { return this.updates.startUpdateChecks(...a) }
  getSigningStatus(...a: Parameters<UpdateReleaseService['getSigningStatus']>): ReturnType<UpdateReleaseService['getSigningStatus']> { return this.updates.getSigningStatus(...a) }
  dismissSigningNotice(...a: Parameters<UpdateReleaseService['dismissSigningNotice']>): ReturnType<UpdateReleaseService['dismissSigningNotice']> { return this.updates.dismissSigningNotice(...a) }
  getAppLocation(...a: Parameters<UpdateReleaseService['getAppLocation']>): ReturnType<UpdateReleaseService['getAppLocation']> { return this.updates.getAppLocation(...a) }
  switchToInstalled(...a: Parameters<UpdateReleaseService['switchToInstalled']>): ReturnType<UpdateReleaseService['switchToInstalled']> { return this.updates.switchToInstalled(...a) }
  getUpdateStatus(...a: Parameters<UpdateReleaseService['getUpdateStatus']>): ReturnType<UpdateReleaseService['getUpdateStatus']> { return this.updates.getUpdateStatus(...a) }
  getReleaseStatus(...a: Parameters<UpdateReleaseService['getReleaseStatus']>): ReturnType<UpdateReleaseService['getReleaseStatus']> { return this.updates.getReleaseStatus(...a) }
  listUnreleased(...a: Parameters<UpdateReleaseService['listUnreleased']>): ReturnType<UpdateReleaseService['listUnreleased']> { return this.updates.listUnreleased(...a) }
  startRelease(...a: Parameters<UpdateReleaseService['startRelease']>): ReturnType<UpdateReleaseService['startRelease']> { return this.updates.startRelease(...a) }
  dismissRelease(...a: Parameters<UpdateReleaseService['dismissRelease']>): ReturnType<UpdateReleaseService['dismissRelease']> { return this.updates.dismissRelease(...a) }
  revealProject(...a: Parameters<UpdateReleaseService['revealProject']>): ReturnType<UpdateReleaseService['revealProject']> { return this.updates.revealProject(...a) }
  getPendingDetail(...a: Parameters<UpdateReleaseService['getPendingDetail']>): ReturnType<UpdateReleaseService['getPendingDetail']> { return this.updates.getPendingDetail(...a) }
  installUpdate(...a: Parameters<UpdateReleaseService['installUpdate']>): ReturnType<UpdateReleaseService['installUpdate']> { return this.updates.installUpdate(...a) }
  cancelAutoRestart(...a: Parameters<UpdateReleaseService['cancelAutoRestart']>): ReturnType<UpdateReleaseService['cancelAutoRestart']> { return this.updates.cancelAutoRestart(...a) }
  relaunchApp(...a: Parameters<UpdateReleaseService['relaunchApp']>): ReturnType<UpdateReleaseService['relaunchApp']> { return this.updates.relaunchApp(...a) }
  dismissUpdateNotice(...a: Parameters<UpdateReleaseService['dismissUpdateNotice']>): ReturnType<UpdateReleaseService['dismissUpdateNotice']> { return this.updates.dismissUpdateNotice(...a) }
  reportRestartBlocked(...a: Parameters<UpdateReleaseService['reportRestartBlocked']>): ReturnType<UpdateReleaseService['reportRestartBlocked']> { return this.updates.reportRestartBlocked(...a) }
  getRestartGate(...a: Parameters<UpdateReleaseService['getRestartGate']>): ReturnType<UpdateReleaseService['getRestartGate']> { return this.updates.getRestartGate(...a) }
  /** 已启动项目的 slug（TK-180 / TK-186，无序集合，编号顺序由界面按显示名排）。 */
  listStartedProjects(): string[] { return this.started.list() }
  /** 后台运行中的项目（D-57）：已启动（activated）但没有窗口绑定。ignoreWindow：视为已关闭的窗口（关窗过程中，绑定要到 closed 才解除）。 */
  backgroundProjects(ignoreWindow?: WindowId): string[] {
    return [...this.contexts.values()].filter((ctx) => ctx.activated && this.windowsOf(ctx.cfg.slug).every((id) => id === ignoreWindow)).map((ctx) => ctx.cfg.slug)
  }
  getSettings(...a: Parameters<SettingsService['getSettings']>): ReturnType<SettingsService['getSettings']> { return this.settingsOps.getSettings(...a) }
  updateSettings(...a: Parameters<SettingsService['updateSettings']>): ReturnType<SettingsService['updateSettings']> { return this.settingsOps.updateSettings(...a) }
  setEnvSecret(...a: Parameters<SettingsService['setEnvSecret']>): ReturnType<SettingsService['setEnvSecret']> { return this.settingsOps.setEnvSecret(...a) }
  listCoserProfiles(...a: Parameters<SettingsService['listCoserProfiles']>): ReturnType<SettingsService['listCoserProfiles']> { return this.settingsOps.listCoserProfiles(...a) }
  importCoserProfile(...a: Parameters<SettingsService['importCoserProfile']>): ReturnType<SettingsService['importCoserProfile']> { return this.settingsOps.importCoserProfile(...a) }
  testProfileConnection(...a: Parameters<SettingsService['testProfileConnection']>): ReturnType<SettingsService['testProfileConnection']> { return this.settingsOps.testProfileConnection(...a) }
  listModelProviders(...a: Parameters<SettingsService['listModelProviders']>): ReturnType<SettingsService['listModelProviders']> { return this.settingsOps.listModelProviders(...a) }
  migrateProfileRefsToDefault(...a: Parameters<SettingsService['migrateProfileRefsToDefault']>): ReturnType<SettingsService['migrateProfileRefsToDefault']> { return this.settingsOps.migrateProfileRefsToDefault(...a) }
  promptVarsOf(...a: Parameters<ContextFactory['promptVarsOf']>): ReturnType<ContextFactory['promptVarsOf']> { return this.contexts_.promptVarsOf(...a) }

  startReleasedChecks(): void {
    this.releaseGit.startReleasedChecks()
  }

  getSessions(...a: Parameters<SessionIoService['getSessions']>): ReturnType<SessionIoService['getSessions']> { return this.sessionIo.getSessions(...a) }
  sessionAction(...a: Parameters<SessionIoService['sessionAction']>): ReturnType<SessionIoService['sessionAction']> { return this.sessionIo.sessionAction(...a) }
  ptySnapshot(...a: Parameters<SessionIoService['ptySnapshot']>): ReturnType<SessionIoService['ptySnapshot']> { return this.sessionIo.ptySnapshot(...a) }
  setIntervention(...a: Parameters<SessionIoService['setIntervention']>): ReturnType<SessionIoService['setIntervention']> { return this.sessionIo.setIntervention(...a) }
  contextOf(...a: Parameters<SessionIoService['contextOf']>): ReturnType<SessionIoService['contextOf']> { return this.sessionIo.contextOf(...a) }
  recordIntervention(...a: Parameters<SessionIoService['recordIntervention']>): ReturnType<SessionIoService['recordIntervention']> { return this.sessionIo.recordIntervention(...a) }
  ptyWrite(...a: Parameters<SessionIoService['ptyWrite']>): ReturnType<SessionIoService['ptyWrite']> { return this.sessionIo.ptyWrite(...a) }
  ptyResize(...a: Parameters<SessionIoService['ptyResize']>): ReturnType<SessionIoService['ptyResize']> { return this.sessionIo.ptyResize(...a) }
  listEvents(...a: Parameters<SessionIoService['listEvents']>): ReturnType<SessionIoService['listEvents']> { return this.sessionIo.listEvents(...a) }
  listDiscussions(...a: Parameters<SessionIoService['listDiscussions']>): ReturnType<SessionIoService['listDiscussions']> { return this.sessionIo.listDiscussions(...a) }
  discussionTopicInfo(...a: Parameters<SessionIoService['discussionTopicInfo']>): ReturnType<SessionIoService['discussionTopicInfo']> { return this.sessionIo.discussionTopicInfo(...a) }
  discussionTopicHtml(...a: Parameters<SessionIoService['discussionTopicHtml']>): ReturnType<SessionIoService['discussionTopicHtml']> { return this.sessionIo.discussionTopicHtml(...a) }
  /** 预览协议：讨论 html 主题的资源目录（docId = `discussion:D-n` 当前版本、`discussion:D-n@v<k>` 历史版本）；不存在返回 undefined */
  discussionTopicBaseDir(slug: string, docId: string): Promise<string | undefined> { return this.sessionIo.discussionTopicBaseDir(slug, docId) }
  discussionBind(...a: Parameters<SessionIoService['discussionBind']>): ReturnType<SessionIoService['discussionBind']> { return this.sessionIo.discussionBind(...a) }
  discussionDiscardDraft(...a: Parameters<SessionIoService['discussionDiscardDraft']>): ReturnType<SessionIoService['discussionDiscardDraft']> { return this.sessionIo.discussionDiscardDraft(...a) }
  discussionRepoVersion(...a: Parameters<SessionIoService['discussionRepoVersion']>): ReturnType<SessionIoService['discussionRepoVersion']> { return this.sessionIo.discussionRepoVersion(...a) }
  discussionTextTopic(...a: Parameters<SessionIoService['discussionTextTopic']>): ReturnType<SessionIoService['discussionTextTopic']> { return this.sessionIo.discussionTextTopic(...a) }
  repoFileSearch(...a: Parameters<SessionIoService['repoFileSearch']>): ReturnType<SessionIoService['repoFileSearch']> { return this.sessionIo.repoFileSearch(...a) }
  fileRefsCheck(...a: Parameters<SessionIoService['fileRefsCheck']>): ReturnType<SessionIoService['fileRefsCheck']> { return this.sessionIo.fileRefsCheck(...a) }
  filePreview(...a: Parameters<SessionIoService['filePreview']>): ReturnType<SessionIoService['filePreview']> { return this.sessionIo.filePreview(...a) }
  repoTree(...a: Parameters<SessionIoService['repoTree']>): ReturnType<SessionIoService['repoTree']> { return this.sessionIo.repoTree(...a) }
  repoSubTree(...a: Parameters<SessionIoService['repoSubTree']>): ReturnType<SessionIoService['repoSubTree']> { return this.sessionIo.repoSubTree(...a) }
  fileTreeList(...a: Parameters<SessionIoService['fileTreeList']>): ReturnType<SessionIoService['fileTreeList']> { return this.sessionIo.fileTreeList(...a) }
  fileTreeStatus(...a: Parameters<SessionIoService['fileTreeStatus']>): ReturnType<SessionIoService['fileTreeStatus']> { return this.sessionIo.fileTreeStatus(...a) }
  integrationDirInfo(...a: Parameters<SessionIoService['integrationDirInfo']>): ReturnType<SessionIoService['integrationDirInfo']> { return this.sessionIo.integrationDirInfo(...a) }
  fileReveal(...a: Parameters<SessionIoService['fileReveal']>): ReturnType<SessionIoService['fileReveal']> { return this.sessionIo.fileReveal(...a) }
  projectFileBaseDir(...a: Parameters<SessionIoService['projectFileBaseDir']>): ReturnType<SessionIoService['projectFileBaseDir']> { return this.sessionIo.projectFileBaseDir(...a) }
  discussionQuestionHistory(...a: Parameters<SessionIoService['discussionQuestionHistory']>): ReturnType<SessionIoService['discussionQuestionHistory']> { return this.sessionIo.discussionQuestionHistory(...a) }
  listTasks(...a: Parameters<SessionIoService['listTasks']>): ReturnType<SessionIoService['listTasks']> { return this.sessionIo.listTasks(...a) }
  reviewView(...a: Parameters<SessionIoService['reviewView']>): ReturnType<SessionIoService['reviewView']> { return this.sessionIo.reviewView(...a) }
  reviewSaveDraft(...a: Parameters<SessionIoService['reviewSaveDraft']>): ReturnType<SessionIoService['reviewSaveDraft']> { return this.sessionIo.reviewSaveDraft(...a) }
  reviewDeleteDraft(...a: Parameters<SessionIoService['reviewDeleteDraft']>): ReturnType<SessionIoService['reviewDeleteDraft']> { return this.sessionIo.reviewDeleteDraft(...a) }
  reviewSaveOverall(...a: Parameters<SessionIoService['reviewSaveOverall']>): ReturnType<SessionIoService['reviewSaveOverall']> { return this.sessionIo.reviewSaveOverall(...a) }
  reviewSubmit(...a: Parameters<SessionIoService['reviewSubmit']>): ReturnType<SessionIoService['reviewSubmit']> { return this.sessionIo.reviewSubmit(...a) }
  reviewAction(...a: Parameters<SessionIoService['reviewAction']>): ReturnType<SessionIoService['reviewAction']> { return this.sessionIo.reviewAction(...a) }
  replyDiscussion(...a: Parameters<SessionIoService['replyDiscussion']>): ReturnType<SessionIoService['replyDiscussion']> { return this.sessionIo.replyDiscussion(...a) }
  discussionReads(...a: Parameters<SessionIoService['discussionReads']>): ReturnType<SessionIoService['discussionReads']> { return this.sessionIo.discussionReads(...a) }
  discussionMarkRead(...a: Parameters<SessionIoService['discussionMarkRead']>): ReturnType<SessionIoService['discussionMarkRead']> { return this.sessionIo.discussionMarkRead(...a) }
  discussionMarkUnread(...a: Parameters<SessionIoService['discussionMarkUnread']>): ReturnType<SessionIoService['discussionMarkUnread']> { return this.sessionIo.discussionMarkUnread(...a) }
  setDiscussionPinned(...a: Parameters<SessionIoService['setDiscussionPinned']>): ReturnType<SessionIoService['setDiscussionPinned']> { return this.sessionIo.setDiscussionPinned(...a) }
  setDiscussionStatus(...a: Parameters<SessionIoService['setDiscussionStatus']>): ReturnType<SessionIoService['setDiscussionStatus']> { return this.sessionIo.setDiscussionStatus(...a) }
  deliver(...a: Parameters<InjectionService['deliver']>): ReturnType<InjectionService['deliver']> { return this.injection.deliver(...a) }
  injectorFor(...a: Parameters<InjectionService['injectorFor']>): ReturnType<InjectionService['injectorFor']> { return this.injection.injectorFor(...a) }
  deliverReport(...a: Parameters<InjectionService['deliverReport']>): void { this.injection.deliverReport(...a) }
  hasReport(...a: Parameters<InjectionService['hasReport']>): Promise<boolean> { return this.injection.hasReport(...a) }
  restorePendingInjections(...a: Parameters<InjectionService['restorePendingInjections']>): ReturnType<InjectionService['restorePendingInjections']> { return this.injection.restorePendingInjections(...a) }
  notifyDiscussionReplied(...a: Parameters<InjectionService['notifyDiscussionReplied']>): ReturnType<InjectionService['notifyDiscussionReplied']> { return this.injection.notifyDiscussionReplied(...a) }
  notifyAssigned(...a: Parameters<InjectionService['notifyAssigned']>): ReturnType<InjectionService['notifyAssigned']> { return this.injection.notifyAssigned(...a) }
  wakeSession(...a: Parameters<InjectionService['wakeSession']>): ReturnType<InjectionService['wakeSession']> { return this.injection.wakeSession(...a) }
  flushInjectors(...a: Parameters<InjectionService['flushInjectors']>): ReturnType<InjectionService['flushInjectors']> { return this.injection.flushInjectors(...a) }
  agentsFeed(...a: Parameters<ClaudeRuntimeService['agentsFeed']>): ReturnType<ClaudeRuntimeService['agentsFeed']> { return this.claudeRuntime.agentsFeed(...a) }
  cli(...a: Parameters<ClaudeRuntimeService['cli']>): ReturnType<ClaudeRuntimeService['cli']> { return this.claudeRuntime.cli(...a) }
  projectIconData(...a: Parameters<ProjectIconService['projectIconData']>): ReturnType<ProjectIconService['projectIconData']> { return this.projectIcons.projectIconData(...a) }
  crossProjectThreads(slug: string): Promise<XThread[]> { return this.crossProject.threadsOf(slug) }
  iconRootDir(...a: Parameters<ProjectIconService['iconRootDir']>): ReturnType<ProjectIconService['iconRootDir']> { return this.projectIcons.iconRootDir(...a) }
  previewIconFile(...a: Parameters<ProjectIconService['previewIconFile']>): ReturnType<ProjectIconService['previewIconFile']> { return this.projectIcons.previewIconFile(...a) }
  listIconCandidates(...a: Parameters<ProjectIconService['listIconCandidates']>): ReturnType<ProjectIconService['listIconCandidates']> { return this.projectIcons.listIconCandidates(...a) }
  relativizeIconFile(...a: Parameters<ProjectIconService['relativizeIconFile']>): ReturnType<ProjectIconService['relativizeIconFile']> { return this.projectIcons.relativizeIconFile(...a) }
  listProjects(...a: Parameters<ProjectLifecycleService['listProjects']>): ReturnType<ProjectLifecycleService['listProjects']> { return this.lifecycle.listProjects(...a) }
  defaultWorktreeRoot(...a: Parameters<ProjectLifecycleService['defaultWorktreeRoot']>): ReturnType<ProjectLifecycleService['defaultWorktreeRoot']> { return this.lifecycle.defaultWorktreeRoot(...a) }
  projectPreflight(...a: Parameters<ProjectLifecycleService['projectPreflight']>): ReturnType<ProjectLifecycleService['projectPreflight']> { return this.lifecycle.projectPreflight(...a) }
  projectApplyFixes(...a: Parameters<ProjectLifecycleService['projectApplyFixes']>): ReturnType<ProjectLifecycleService['projectApplyFixes']> { return this.lifecycle.projectApplyFixes(...a) }
  readRepoProjectSettings(...a: Parameters<ProjectLifecycleService['readRepoProjectSettings']>): ReturnType<ProjectLifecycleService['readRepoProjectSettings']> { return this.lifecycle.readRepoProjectSettings(...a) }
  createProject(...a: Parameters<ProjectLifecycleService['createProject']>): ReturnType<ProjectLifecycleService['createProject']> { return this.lifecycle.createProject(...a) }
  switchProject(...a: Parameters<ProjectLifecycleService['switchProject']>): ReturnType<ProjectLifecycleService['switchProject']> { return this.lifecycle.switchProject(...a) }
  openProject(...a: Parameters<ProjectLifecycleService['openProject']>): ReturnType<ProjectLifecycleService['openProject']> { return this.lifecycle.openProject(...a) }
  /** 首次启动欢迎页（TK-453）：没有「已看过」标记且还没有项目才显示 */
  async welcomeShouldShow(): Promise<boolean> {
    return shouldShowWelcome(this.deps.paths.dataDir, (await this.store.list()).length)
  }
  welcomeDismiss(): Promise<void> {
    return markWelcomeSeen(this.deps.paths.dataDir)
  }
  getOverview(): ReturnType<OverviewService['snapshot']> { return this.overview.snapshot() }
  overviewJump(...a: Parameters<OverviewService['jump']>): ReturnType<OverviewService['jump']> { return this.overview.jump(...a) }
  stopProjectAndClose(...a: Parameters<ProjectLifecycleService['stopProjectAndClose']>): ReturnType<ProjectLifecycleService['stopProjectAndClose']> { return this.lifecycle.stopProjectAndClose(...a) }
  reopenProject(...a: Parameters<ProjectLifecycleService['reopenProject']>): ReturnType<ProjectLifecycleService['reopenProject']> { return this.lifecycle.reopenProject(...a) }
  startInBackground(...a: Parameters<ProjectLifecycleService['startInBackground']>): ReturnType<ProjectLifecycleService['startInBackground']> { return this.lifecycle.startInBackground(...a) }
  /** 总览窗口取走待弹的确认框（发起窗口已关闭时，归档前沟通 §11）；取过即清空。 */
  takeOverviewArchiveConfirm(): ArchiveConfirmPush | null {
    const p = this.pendingOverviewConfirm ?? null
    this.pendingOverviewConfirm = undefined
    return p
  }
  deletePreview(...a: Parameters<ProjectLifecycleService['deletePreview']>): ReturnType<ProjectLifecycleService['deletePreview']> { return this.lifecycle.deletePreview(...a) }
  archiveInfo(...a: Parameters<ProjectLifecycleService['archiveInfo']>): ReturnType<ProjectLifecycleService['archiveInfo']> { return this.lifecycle.archiveInfo(...a) }
  archivePreview(...a: Parameters<ProjectLifecycleService['archivePreview']>): ReturnType<ProjectLifecycleService['archivePreview']> { return this.lifecycle.archivePreview(...a) }
  archiveProject(...a: Parameters<ProjectLifecycleService['archiveProject']>): ReturnType<ProjectLifecycleService['archiveProject']> { return this.lifecycle.archiveProject(...a) }
  unarchiveProject(...a: Parameters<ProjectLifecycleService['unarchiveProject']>): ReturnType<ProjectLifecycleService['unarchiveProject']> { return this.lifecycle.unarchiveProject(...a) }
  restoreAndOpen(...a: Parameters<ProjectLifecycleService['restoreAndOpen']>): ReturnType<ProjectLifecycleService['restoreAndOpen']> { return this.lifecycle.restoreAndOpen(...a) }
  setProjectArchived(...a: Parameters<ProjectLifecycleService['setProjectArchived']>): ReturnType<ProjectLifecycleService['setProjectArchived']> { return this.lifecycle.setProjectArchived(...a) }
  deleteProject(...a: Parameters<ProjectLifecycleService['deleteProject']>): ReturnType<ProjectLifecycleService['deleteProject']> { return this.lifecycle.deleteProject(...a) }
  restoreProject(...a: Parameters<ProjectLifecycleService['restoreProject']>): ReturnType<ProjectLifecycleService['restoreProject']> { return this.lifecycle.restoreProject(...a) }
  windowClosed(...a: Parameters<ProjectLifecycleService['windowClosed']>): ReturnType<ProjectLifecycleService['windowClosed']> {
    this.trustTerminals.windowClosed(a[0])
    this.setupAssistants.windowClosed(a[0])
    return this.lifecycle.windowClosed(...a)
  }

  migrateWindowBinding(...a: Parameters<ProjectLifecycleService['migrateWindowBinding']>): ReturnType<ProjectLifecycleService['migrateWindowBinding']> {
    return this.lifecycle.migrateWindowBinding(...a)
  }
}
