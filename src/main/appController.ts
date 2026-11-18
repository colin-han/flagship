import { cpus, homedir, loadavg } from 'node:os'
import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { IPC_PUSH, type CreateProjectOptions, type CreateProjectResult, type SessionAction } from '../shared/ipc'
import { BUILD_COMMIT } from '../shared/version'
import { GitSetupError } from './git/gitService'
import type { Discussion, DiscussionStatus, FlagshipEvent, ProjectConfig, SessionRuntime, Task } from '../shared/types'
import { tokenMatches, type ToolContext } from './mcp/mcpServer'
import { PENDING_MAX_AGE_MS } from './project/pendingInjections'
import { createProject, sessionNamesOf } from './project/createProject'
import { writePromptFiles } from './project/prompts'

import type { QuestionVersion } from '../shared/discussionLog'
import { createClaudeCli, resolveClaudeBinary, type ClaudeCli } from './session/claudeCli'
import { WorktreeSetupService } from './git/worktreeSetup'
import { cleanEnv, configureProfiles } from './session/envProfile'
import { buildSessionEnv } from './session/loginEnv'
import { PtyHub, type PtyProcess } from './session/ptyHub'
import { Notifier } from './notifier'
import { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, loadSettings, type AppSettings } from './settings'
import { probeLocalMcp } from './controller/mcpProbe'

import { DEFAULT_WATCHDOG, Watchdog } from './watchdog'
import { recordExec } from './execStats'
import { AgentsPoller, DEFAULT_AGENTS_POLL, type AgentsFeed } from './session/agentsPoller'
import { SessionInjector } from './project/taskReview'
import type { LoadingState } from '../shared/loading'
import { commitOf } from './project/releaseTracking'
import { isFileIcon, normalizeIcon, type IconDataResult } from '../shared/projectIcon'
import { IconFileCache, listIconCandidates, relativeInRepo } from './project/iconFile'
import { InterventionTracker } from './session/intervention'
import { Releaser } from './update/release'
import { defaultGit, SelfUpdater } from './update/selfUpdate'
import { whenLocksIdle } from './store/atomicFile'
import { RestartGate } from './restartGate'
import { DEFAULT_LONGRUN_EXCLUDE } from './procScan'
import { BoardStore } from './store/boardStore'
import { EventLog } from './store/eventLog'
import { CostService } from './cost/costService'
import { SleepGuard } from './sleepGuard'
import { defaultWorktreeRoot, ProjectStore, validateSlug } from './store/projectStore'
import { WAKE_WAIT_MS, USER, MAX_APP_ERRORS, SLEEP_GUARD_KINDS, BOARD_KINDS, errMsg } from './controller/constants'
export type { PtySpawner, WindowHost, UpdateDeps, ReleaseDeps, AppControllerDeps, WindowId, WindowGeometry, RestoreWindow } from './controller/types'
import type { AppControllerDeps, ProjectContext, WindowId } from './controller/types'
export { probeLocalMcp } from './controller/mcpProbe'
import { WindowStateService } from './controller/windowState'
import { TerminalAttachService } from './controller/terminalAttach'
import { LoadingScreenService } from './controller/loadingScreen'
import { UserInputService } from './controller/userInput'
import { MemoryOpsService } from './controller/memoryOps'
import { SleepCostService } from './controller/sleepCost'
import { ContextMonitorService } from './controller/contextMonitor'
import { OverloadService } from './controller/overload'
import { PatrolService } from './controller/patrol'
import { TaskCycleService } from './controller/taskCycle'
import { HibernateService } from './controller/hibernate'
import { BoardIpcService } from './controller/boardIpc'
import { ReleaseGitService } from './controller/releaseGit'
import { WorkerConfigService } from './controller/workerConfig'
import { StaleLoginService } from './controller/staleLogin'
import { UpdateReleaseService } from './controller/updateRelease'
import { SettingsService } from './controller/settingsOps'
import { ContextFactory } from './controller/contextFactory'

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
  readonly windowState: WindowStateService
  readonly terminals: TerminalAttachService
  readonly loadingScreen: LoadingScreenService
  readonly userInput: UserInputService
  readonly memories: MemoryOpsService
  readonly sleepCost: SleepCostService
  readonly contextMonitor: ContextMonitorService
  readonly overload: OverloadService
  readonly patrol: PatrolService
  readonly taskCycle: TaskCycleService
  readonly hibernate: HibernateService
  readonly boardIpc: BoardIpcService
  readonly releaseGit: ReleaseGitService
  readonly workers: WorkerConfigService
  readonly staleLogin: StaleLoginService
  readonly updates: UpdateReleaseService
  readonly settingsOps: SettingsService
  readonly contexts_: ContextFactory
  readonly ptyHub: PtyHub
  readonly store: ProjectStore
  readonly stateFile: string
  readonly contexts = new Map<string, ProjectContext>()
  /** windowId → slug（Map 的插入顺序即 state.json 中 openProjects 的顺序） */
  readonly bindings = new Map<WindowId, string>()
  readonly updater: SelfUpdater
  readonly restartGate: RestartGate
  readonly setup: WorktreeSetupService
  readonly releaser: Releaser
  readonly cost: CostService
  readonly sleepGuard: SleepGuard
  releaseTimer: ReturnType<typeof setInterval> | undefined
  readonly watchdog: Watchdog
  readonly selfProject: string
  readonly notifier: Notifier
  /** 新建窗口尚未加载完成时暂存的"打开详情"请求（窗口 → 引用），由 renderer 在项目就绪后取走 */
  readonly pendingDetail = new Map<WindowId, string>()
  /** 有未提交输入或进行中提交的窗口：任一存在时自动重启等待（终端里的输入属于 claude 会话本身，不计入） */
  readonly restartBlocked = new Set<WindowId>()
  /** 终端干预状态（TK-87） */
  readonly interventions = new InterventionTracker()
  private interventionChain: Promise<void> = Promise.resolve()
  /** 仓库图标文件的读取缓存（按 mtime，TK-99） */
  private readonly iconFiles: IconFileCache
  private cliInstance: ClaudeCli | undefined
  private binary: string | undefined
  /** 打开/创建项目串行执行 */
  opChain: Promise<unknown> = Promise.resolve()
  private readonly appErrors: string[] = []
  readonly baseEnv: NodeJS.ProcessEnv
  readonly sessionEnv: Record<string, string>

  constructor(readonly deps: AppControllerDeps) {
    this.windowState = new WindowStateService(this)
    this.terminals = new TerminalAttachService(this)
    this.loadingScreen = new LoadingScreenService(this)
    this.userInput = new UserInputService(this)
    this.memories = new MemoryOpsService(this)
    this.sleepCost = new SleepCostService(this)
    this.contextMonitor = new ContextMonitorService(this)
    this.overload = new OverloadService(this)
    this.patrol = new PatrolService(this)
    this.taskCycle = new TaskCycleService(this)
    this.hibernate = new HibernateService(this)
    this.boardIpc = new BoardIpcService(this)
    this.releaseGit = new ReleaseGitService(this)
    this.workers = new WorkerConfigService(this)
    this.staleLogin = new StaleLoginService(this)
    this.updates = new UpdateReleaseService(this)
    this.settingsOps = new SettingsService(this)
    this.contexts_ = new ContextFactory(this)
    this.baseEnv = deps.baseEnv ?? process.env
    const sessionEnv = buildSessionEnv(this.baseEnv, deps.settings.sessionEnv)
    this.sessionEnv = sessionEnv.env
    this.store = new ProjectStore(deps.paths)
    configureProfiles({ custom: deps.settings.envProfiles ?? {}, loadSecrets: () => this.settingsOps.readEnvLocal() })
    this.stateFile = join(deps.paths.dataDir, 'state.json')
    this.selfProject = deps.settings.selfProject ?? DEFAULT_SELF_PROJECT
    this.notifier = new Notifier({
      enabled: deps.settings.notifications ?? true,
      isForeground: (slug) => this.windowsOf(slug).some((id) => deps.host.isFocused(id)),
      show: ({ title, body, slug, ref }) => deps.host.notify({ title, body, onClick: () => void this.updates.revealProject(slug, ref) })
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
      resolveBranch: (p) => this.updates.releaseBranchOf(p),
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
      confirm: (info) => this.updates.confirmRelease(info)
    })
    this.iconFiles = new IconFileCache({ rasterize: deps.rasterizeIcon })
    this.sleepGuard = new SleepGuard({
      blocker: deps.sleepBlocker ?? { start: () => 0, stop: () => undefined },
      enabled: () => this.deps.settings.preventIdleSleep !== false,
      count: () => this.sleepCost.countUnfinishedTasks(),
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
      branchMerged: (slug, branch) => this.patrol.branchMerged(slug, branch),
      branchCommitAt: (slug, branch) => this.patrol.branchCommitAt(slug, branch),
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
      processes: () => this.overload.throttledScan(),
      longRunExclude: () => [...DEFAULT_LONGRUN_EXCLUDE, ...(deps.settings.longRunExclude ?? [])],
      loadAvg: () => deps.proc?.loadAvg?.() ?? { load1: loadavg()[0], cores: Math.max(1, cpus().length) },
      setMerging: (slug, session, info) => this.contexts.get(slug)?.sessions.setMerging(session, info),
      setLongRunning: (slug, session, cmds) => this.contexts.get(slug)?.sessions.setLongRunning(session, cmds),
      setOverload: (info) => this.overload.setSystemLoad(info),
      report: (r) => this.patrol.reportWatchdog(r),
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
      this.terminals.flushPendingWrites(name)
    })
    for (const w of sessionEnv.warnings) this.reportAppError(w)
  }

  private claudeBinary(): string {
    this.binary ??= resolveClaudeBinary({
      claudePath: this.deps.settings.claudePath,
      home: homedir(),
      pathEnv: this.baseEnv.PATH ?? ''
    })
    return this.binary
  }

  private agentsPoller: AgentsPoller | undefined

  /** app 级共享的会话列表轮询（TK-81）；测试用 session.pollMs 指定间隔时沿用各项目自己的定时器。 */
  agentsFeed(): AgentsFeed | undefined {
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

  cli(): ClaudeCli {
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

  /** 绑定了该项目的窗口。 */
  windowsOf(slug: string): WindowId[] {
    return [...this.bindings].filter(([, s]) => s === slug).map(([id]) => id)
  }

  /** 只发给绑定了该项目的窗口。 */
  pushProject(slug: string, channel: string, ...args: unknown[]): void {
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
      if (e.kind === 'merge_result' || e.kind === 'task_updated') void this.taskCycle.checkDispatch()
      // 合并请求：reviewer 休眠则先唤醒（worker 随后的 SendMessage 才能送达）
      if (e.kind === 'merge_requested') {
        const reviewer = ctx.sessionNames.reviewer
        if (reviewer) this.wakeSession(ctx, reviewer)
      }
      // 任务离开 in_progress（merge_request / done / cancelled / 释放）是 worker 的重启时机：立即检查一次（TK-107）
      if (e.kind === 'task_updated' && this.staleLogin.autoRestartStale() && ctx.sessions.list().some((s) => s.promptStale)) {
        ctx.stale.tick().catch((err: unknown) => console.error('[自动重启] 任务边界检查失败：', errMsg(err)))
      }
    }
    ctx.events.on('event', ctx.pushListener)
    ctx.watchers.activate().catch((e: unknown) => console.error(`[watcher] 项目 ${slug} 启动脚本失败：`, errMsg(e)))
    ctx.sessions.on('change', (list: SessionRuntime[]) => {
      if (!ctx.activated) return
      this.pushProject(slug, IPC_PUSH.sessions, list)
      this.loadingScreen.refreshLoadingProgress(slug, list)
      ctx.login.onSessions()
      this.terminals.syncPty(ctx)
      ctx.bridge.flush()
      this.flushInjectors(ctx)
    })
    // 每个轮询周期都补一次挂载与注入：状态稳定（不发 'change'）时也能从瞬时失败中恢复。
    ctx.sessions.on('polled', () => {
      if (!ctx.activated) return
      this.terminals.syncPty(ctx)
      ctx.bridge.flush()
      this.flushInjectors(ctx)
    })
  }

  /** 对账（关联存活会话、启动缺失会话）后开始轮询并挂载终端；对账失败仍轮询，错误向上抛出。 */
  private async startTeam(ctx: ProjectContext): Promise<void> {
    try {
      await ctx.sessions.reconcile()
    } finally {
      if (ctx.activated) {
        ctx.sessions.startPolling()
        this.terminals.syncPty(ctx)
      }
    }
  }

  /** 把窗口绑定到项目（项目上下文须已登记）：激活项目、通知该窗口、释放窗口原来的项目、保存状态。 */
  private bind(windowId: WindowId, ctx: ProjectContext): void {
    const slug = ctx.cfg.slug
    const previous = this.bindings.get(windowId)
    this.bindings.set(windowId, slug)
    this.windowState.lastProject = slug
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
    this.windowState.saveState()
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
    this.terminals.viewedSessions.delete(windowId)
    this.pendingDetail.delete(windowId)
    this.loadingScreen.loading.delete(windowId)
    if (this.restartBlocked.delete(windowId)) {
      this.restartGate.evaluate()
      void this.updater.recheck()
    }
    const slug = this.bindings.get(windowId)
    if (slug === undefined) return
    this.bindings.delete(windowId)
    this.releaseIfUnused(slug)
    this.windowState.saveState()
  }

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

  defaultWorktreeRoot(repo: string): string {
    return defaultWorktreeRoot(repo, this.deps.paths.isDev)
  }

  listProjects(): Promise<ProjectConfig[]> {
    return this.store.list()
  }

  /** 失败以结构化结果返回（Electron IPC 会丢掉 Error 的自定义字段，界面需要 code 判断是否询问创建分支）。 */
  createProject(windowId: WindowId, cfg: ProjectConfig, opts?: CreateProjectOptions): Promise<CreateProjectResult> {
    return this.windowState.serial(async (): Promise<CreateProjectResult> => {
      try {
        validateSlug(cfg.slug)
        if (this.contexts.has(cfg.slug)) throw new Error(`项目 ${cfg.slug} 已存在`)
        const ctx = this.contexts_.buildContext(cfg)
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
    return this.windowState.serial(async () => {
      validateSlug(slug)
      if (this.bindings.get(windowId) === slug) {
        // 加载失败后的重试：项目已绑定时只重新对账会话。
        const bound = this.contexts.get(slug)
        if (onStage && bound) {
          this.loadingScreen.stageSessions(bound, onStage)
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
      const filled = await this.workers.fillMissingDefaults(stored)
      const added = filled.added
      const cfg = await this.updates.migrateReleaseBranch(filled.cfg)
      if (!ctx) ctx = this.contexts_.buildContext(cfg)
      else for (const session of added) ctx.sessions.addSession(session)
      ctx.cfg = cfg
      ctx.sessionNames = sessionNamesOf(this.deps.paths, cfg)
      // 提示词须在对账（可能启动会话）之前写出。
      await writePromptFiles(
        ctx.dir,
        ctx.cfg.sessions.map((s) => s.role),
        this.contexts_.promptVarsOf(ctx.cfg)
      )
      if (!this.deps.host.exists(windowId)) return // 打开过程中窗口已关闭
      this.contexts.set(slug, ctx)
      this.bind(windowId, ctx)
      if (added.length > 0) await this.workers.reportAddedDefaults(ctx, added)
      if (onStage) {
        onStage({ stage: 'loading-board' })
        await Promise.all([ctx.events.list(), ctx.board.listDiscussions(), ctx.board.listTasks()])
        this.loadingScreen.stageSessions(ctx, onStage)
      }
      await this.startTeam(ctx)
    })
  }

  /** 启动恢复：在给定窗口中打开项目；失败只上报（窗口仍可选择/新建项目）。 */
  async restoreProject(windowId: WindowId, slug: string): Promise<void> {
    const known = this.contexts.get(slug)?.cfg.name ?? slug
    this.loadingScreen.loading.delete(windowId)
    this.loadingScreen.setLoading(windowId, { stage: 'starting' }, { stage: 'starting', slug, projectName: known })
    try {
      await this.openProject(windowId, slug, (patch) => this.loadingScreen.setLoading(windowId, { stage: 'restoring', ...patch }))
      this.loadingScreen.setLoading(windowId, { stage: 'ready' })
      console.log(`[项目] 已恢复项目 ${slug}`)
    } catch (e) {
      this.loadingScreen.setLoading(windowId, { stage: this.loadingScreen.loading.get(windowId)?.stage ?? 'starting', error: errMsg(e) })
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

  /** 某会话的注入队列（按需创建）：只在会话空闲时写出，忙碌时排队。 */
  injectorFor(ctx: ProjectContext, sessionName: string): SessionInjector {
    let inj = ctx.injectors.get(sessionName)
    if (!inj) {
      inj = new SessionInjector({
        write: (n, text) => this.ptyHub.write(n, text),
        sessionName,
        getStatus: () => ctx.sessions.list().find((r) => r.name === sessionName)?.status,
        // 与 triage 相同（I1）：attach 未进入 bracketed paste 前注入会丢失回车，就绪后 'attached' 再 flush。
        isReady: () => this.terminals.readyOrAttach(sessionName),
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
  wakeSession(ctx: ProjectContext, sessionName: string): void {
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

  private requireContext(slug: string): ProjectContext {
    const ctx = this.contexts.get(slug)
    if (!ctx) throw new Error(`项目 ${slug} 未加载`)
    return ctx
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
      session,
      sessionNames: ctx.sessionNames,
      board: ctx.board,
      schedulers: ctx.schedulers,
      watchers: ctx.watchers,
      onSchedulerFired: () => void this.taskCycle.checkDispatch(),
      events: ctx.events,
      sessions: ctx.sessions,
      memory: ctx.memory,
      onMemoryChanged: (role) => void this.memories.refreshPromptOf(ctx, role),
      resolveMergeCommit: () => commitOf(ctx.cfg.repoPath, ctx.cfg.mainBranch, this.releaseGit.gitDeps()),
      autoRestartStale: () => this.staleLogin.autoRestartStale(),
      restartSessions: (o) => this.workers.restartSessionsOf(ctx, { ...o, actor: session }),
      wakeSessions: (roles, waitMs) => this.wakeAndWait(ctx, roles, waitMs),
      projectPeers: () => this.userInput.peersOf(ctx),
      moveInput: async (inputSeq, targetSlug) => {
        const windowId = this.windowsOf(ctx.cfg.slug).find((w) => this.deps.host.exists(w))
        if (windowId === undefined) throw new Error('当前项目没有打开的窗口，无法移动')
        await this.userInput.moveUserInput(windowId, inputSeq, targetSlug)
        return `用户输入 #${inputSeq} 已移到项目 ${targetSlug}`
      }
    }
  }

  /** 退出时：停止全部项目的轮询、结束全部 attach 进程（不停止 claude 后台会话）。 */
  dispose(): void {
    this.updater.stop()
    this.restartGate.dispose()
    for (const ctx of this.contexts.values()) ctx.login.dispose()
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
    if (this.sleepCost.sleepTimer) clearInterval(this.sleepCost.sleepTimer)
    this.sleepCost.sleepTimer = undefined
    this.agentsPoller?.dispose()
    if (this.overload.execLogTimer) clearInterval(this.overload.execLogTimer)
    this.overload.execLogTimer = undefined
    if (this.contextMonitor.contextTimer) clearInterval(this.contextMonitor.contextTimer)
    this.contextMonitor.contextTimer = undefined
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

  setWindowGeometry(...a: Parameters<WindowStateService['setWindowGeometry']>): ReturnType<WindowStateService['setWindowGeometry']> {
    return this.windowState.setWindowGeometry(...a)
  }

  noteWindowFocus(...a: Parameters<WindowStateService['noteWindowFocus']>): ReturnType<WindowStateService['noteWindowFocus']> {
    return this.windowState.noteWindowFocus(...a)
  }

  forgetWindow(...a: Parameters<WindowStateService['forgetWindow']>): ReturnType<WindowStateService['forgetWindow']> {
    return this.windowState.forgetWindow(...a)
  }

  openCostWindow(...a: Parameters<WindowStateService['openCostWindow']>): ReturnType<WindowStateService['openCostWindow']> {
    return this.windowState.openCostWindow(...a)
  }

  setCostWindowGeometry(...a: Parameters<WindowStateService['setCostWindowGeometry']>): ReturnType<WindowStateService['setCostWindowGeometry']> {
    return this.windowState.setCostWindowGeometry(...a)
  }

  costWindowToRestore(...a: Parameters<WindowStateService['costWindowToRestore']>): ReturnType<WindowStateService['costWindowToRestore']> {
    return this.windowState.costWindowToRestore(...a)
  }

  openTaskInProject(...a: Parameters<WindowStateService['openTaskInProject']>): ReturnType<WindowStateService['openTaskInProject']> {
    return this.windowState.openTaskInProject(...a)
  }

  saveWindowStateNow(...a: Parameters<WindowStateService['saveWindowStateNow']>): ReturnType<WindowStateService['saveWindowStateNow']> {
    return this.windowState.saveWindowStateNow(...a)
  }

  hasUncommittedInput(...a: Parameters<WindowStateService['hasUncommittedInput']>): ReturnType<WindowStateService['hasUncommittedInput']> {
    return this.windowState.hasUncommittedInput(...a)
  }

  closeInfo(...a: Parameters<WindowStateService['closeInfo']>): ReturnType<WindowStateService['closeInfo']> {
    return this.windowState.closeInfo(...a)
  }

  stopProject(...a: Parameters<WindowStateService['stopProject']>): ReturnType<WindowStateService['stopProject']> {
    return this.windowState.stopProject(...a)
  }

  recordUnstopped(...a: Parameters<WindowStateService['recordUnstopped']>): ReturnType<WindowStateService['recordUnstopped']> {
    return this.windowState.recordUnstopped(...a)
  }

  prepareQuit(...a: Parameters<WindowStateService['prepareQuit']>): ReturnType<WindowStateService['prepareQuit']> {
    return this.windowState.prepareQuit(...a)
  }

  projectsToRestore(...a: Parameters<WindowStateService['projectsToRestore']>): ReturnType<WindowStateService['projectsToRestore']> {
    return this.windowState.projectsToRestore(...a)
  }

  windowsToRestore(...a: Parameters<WindowStateService['windowsToRestore']>): ReturnType<WindowStateService['windowsToRestore']> {
    return this.windowState.windowsToRestore(...a)
  }

  readyOrAttach(...a: Parameters<TerminalAttachService['readyOrAttach']>): ReturnType<TerminalAttachService['readyOrAttach']> {
    return this.terminals.readyOrAttach(...a)
  }

  writeOrQueue(...a: Parameters<TerminalAttachService['writeOrQueue']>): ReturnType<TerminalAttachService['writeOrQueue']> {
    return this.terminals.writeOrQueue(...a)
  }

  setTerminalViewed(...a: Parameters<TerminalAttachService['setTerminalViewed']>): ReturnType<TerminalAttachService['setTerminalViewed']> {
    return this.terminals.setTerminalViewed(...a)
  }

  getLoadingState(...a: Parameters<LoadingScreenService['getLoadingState']>): ReturnType<LoadingScreenService['getLoadingState']> {
    return this.loadingScreen.getLoadingState(...a)
  }

  retryLoading(...a: Parameters<LoadingScreenService['retryLoading']>): ReturnType<LoadingScreenService['retryLoading']> {
    return this.loadingScreen.retryLoading(...a)
  }

  dismissLoading(...a: Parameters<LoadingScreenService['dismissLoading']>): ReturnType<LoadingScreenService['dismissLoading']> {
    return this.loadingScreen.dismissLoading(...a)
  }

  openLogs(...a: Parameters<LoadingScreenService['openLogs']>): ReturnType<LoadingScreenService['openLogs']> {
    return this.loadingScreen.openLogs(...a)
  }

  sendUserInput(...a: Parameters<UserInputService['sendUserInput']>): ReturnType<UserInputService['sendUserInput']> {
    return this.userInput.sendUserInput(...a)
  }

  listOpenProjectTerms(...a: Parameters<UserInputService['listOpenProjectTerms']>): ReturnType<UserInputService['listOpenProjectTerms']> {
    return this.userInput.listOpenProjectTerms(...a)
  }

  forwardUserInput(...a: Parameters<UserInputService['forwardUserInput']>): ReturnType<UserInputService['forwardUserInput']> {
    return this.userInput.forwardUserInput(...a)
  }

  moveUserInput(...a: Parameters<UserInputService['moveUserInput']>): ReturnType<UserInputService['moveUserInput']> {
    return this.userInput.moveUserInput(...a)
  }

  saveAttachment(...a: Parameters<UserInputService['saveAttachment']>): ReturnType<UserInputService['saveAttachment']> {
    return this.userInput.saveAttachment(...a)
  }

  readAttachment(...a: Parameters<UserInputService['readAttachment']>): ReturnType<UserInputService['readAttachment']> {
    return this.userInput.readAttachment(...a)
  }

  startUndeliveredChecks(...a: Parameters<UserInputService['startUndeliveredChecks']>): ReturnType<UserInputService['startUndeliveredChecks']> {
    return this.userInput.startUndeliveredChecks(...a)
  }

  checkUndelivered(...a: Parameters<UserInputService['checkUndelivered']>): ReturnType<UserInputService['checkUndelivered']> {
    return this.userInput.checkUndelivered(...a)
  }

  resendInput(...a: Parameters<UserInputService['resendInput']>): ReturnType<UserInputService['resendInput']> {
    return this.userInput.resendInput(...a)
  }

  readClaudeMemory(...a: Parameters<MemoryOpsService['readClaudeMemory']>): ReturnType<MemoryOpsService['readClaudeMemory']> {
    return this.memories.readClaudeMemory(...a)
  }

  openClaudeMemoryDir(...a: Parameters<MemoryOpsService['openClaudeMemoryDir']>): ReturnType<MemoryOpsService['openClaudeMemoryDir']> {
    return this.memories.openClaudeMemoryDir(...a)
  }

  getMemory(...a: Parameters<MemoryOpsService['getMemory']>): ReturnType<MemoryOpsService['getMemory']> {
    return this.memories.getMemory(...a)
  }

  saveMemory(...a: Parameters<MemoryOpsService['saveMemory']>): ReturnType<MemoryOpsService['saveMemory']> {
    return this.memories.saveMemory(...a)
  }

  getSleepGuard(...a: Parameters<SleepCostService['getSleepGuard']>): ReturnType<SleepCostService['getSleepGuard']> {
    return this.sleepCost.getSleepGuard(...a)
  }

  startSleepGuard(...a: Parameters<SleepCostService['startSleepGuard']>): ReturnType<SleepCostService['startSleepGuard']> {
    return this.sleepCost.startSleepGuard(...a)
  }

  noteSystemSleep(...a: Parameters<SleepCostService['noteSystemSleep']>): ReturnType<SleepCostService['noteSystemSleep']> {
    return this.sleepCost.noteSystemSleep(...a)
  }

  costSummary(...a: Parameters<SleepCostService['costSummary']>): ReturnType<SleepCostService['costSummary']> {
    return this.sleepCost.costSummary(...a)
  }

  costByTask(...a: Parameters<SleepCostService['costByTask']>): ReturnType<SleepCostService['costByTask']> {
    return this.sleepCost.costByTask(...a)
  }

  costTimeline(...a: Parameters<SleepCostService['costTimeline']>): ReturnType<SleepCostService['costTimeline']> {
    return this.sleepCost.costTimeline(...a)
  }

  costSubscribe(...a: Parameters<SleepCostService['costSubscribe']>): ReturnType<SleepCostService['costSubscribe']> {
    return this.sleepCost.costSubscribe(...a)
  }

  costRebuild(...a: Parameters<SleepCostService['costRebuild']>): ReturnType<SleepCostService['costRebuild']> {
    return this.sleepCost.costRebuild(...a)
  }

  startContextMonitor(...a: Parameters<ContextMonitorService['startContextMonitor']>): ReturnType<ContextMonitorService['startContextMonitor']> {
    return this.contextMonitor.startContextMonitor(...a)
  }

  refreshContext(...a: Parameters<ContextMonitorService['refreshContext']>): ReturnType<ContextMonitorService['refreshContext']> {
    return this.contextMonitor.refreshContext(...a)
  }

  getExecStats(...a: Parameters<OverloadService['getExecStats']>): ReturnType<OverloadService['getExecStats']> {
    return this.overload.getExecStats(...a)
  }

  getSystemLoad(...a: Parameters<OverloadService['getSystemLoad']>): ReturnType<OverloadService['getSystemLoad']> {
    return this.overload.getSystemLoad(...a)
  }

  killCommand(...a: Parameters<OverloadService['killCommand']>): ReturnType<OverloadService['killCommand']> {
    return this.overload.killCommand(...a)
  }

  startExecStatsLog(...a: Parameters<OverloadService['startExecStatsLog']>): ReturnType<OverloadService['startExecStatsLog']> {
    return this.overload.startExecStatsLog(...a)
  }

  startWatchdog(...a: Parameters<PatrolService['startWatchdog']>): ReturnType<PatrolService['startWatchdog']> {
    return this.patrol.startWatchdog(...a)
  }

  runWatchdog(...a: Parameters<PatrolService['runWatchdog']>): ReturnType<PatrolService['runWatchdog']> {
    return this.patrol.runWatchdog(...a)
  }

  reportWatchdog(...a: Parameters<PatrolService['reportWatchdog']>): ReturnType<PatrolService['reportWatchdog']> {
    return this.patrol.reportWatchdog(...a)
  }

  startTaskReviews(...a: Parameters<TaskCycleService['startTaskReviews']>): ReturnType<TaskCycleService['startTaskReviews']> {
    return this.taskCycle.startTaskReviews(...a)
  }

  checkSchedules(...a: Parameters<TaskCycleService['checkSchedules']>): ReturnType<TaskCycleService['checkSchedules']> {
    return this.taskCycle.checkSchedules(...a)
  }

  startSchedulers(...a: Parameters<TaskCycleService['startSchedulers']>): ReturnType<TaskCycleService['startSchedulers']> {
    return this.taskCycle.startSchedulers(...a)
  }

  checkSchedulers(...a: Parameters<TaskCycleService['checkSchedulers']>): ReturnType<TaskCycleService['checkSchedulers']> {
    return this.taskCycle.checkSchedulers(...a)
  }

  checkDispatch(...a: Parameters<TaskCycleService['checkDispatch']>): ReturnType<TaskCycleService['checkDispatch']> {
    return this.taskCycle.checkDispatch(...a)
  }

  checkTaskReviews(...a: Parameters<TaskCycleService['checkTaskReviews']>): ReturnType<TaskCycleService['checkTaskReviews']> {
    return this.taskCycle.checkTaskReviews(...a)
  }

  checkHibernate(...a: Parameters<HibernateService['checkHibernate']>): ReturnType<HibernateService['checkHibernate']> {
    return this.hibernate.checkHibernate(...a)
  }

  listWatchers(...a: Parameters<BoardIpcService['listWatchers']>): ReturnType<BoardIpcService['listWatchers']> {
    return this.boardIpc.listWatchers(...a)
  }

  getWatcher(...a: Parameters<BoardIpcService['getWatcher']>): ReturnType<BoardIpcService['getWatcher']> {
    return this.boardIpc.getWatcher(...a)
  }

  approveWatcher(...a: Parameters<BoardIpcService['approveWatcher']>): ReturnType<BoardIpcService['approveWatcher']> {
    return this.boardIpc.approveWatcher(...a)
  }

  revertWatcher(...a: Parameters<BoardIpcService['revertWatcher']>): ReturnType<BoardIpcService['revertWatcher']> {
    return this.boardIpc.revertWatcher(...a)
  }

  restartWatcher(...a: Parameters<BoardIpcService['restartWatcher']>): ReturnType<BoardIpcService['restartWatcher']> {
    return this.boardIpc.restartWatcher(...a)
  }

  createWatcher(...a: Parameters<BoardIpcService['createWatcher']>): ReturnType<BoardIpcService['createWatcher']> {
    return this.boardIpc.createWatcher(...a)
  }

  updateWatcher(...a: Parameters<BoardIpcService['updateWatcher']>): ReturnType<BoardIpcService['updateWatcher']> {
    return this.boardIpc.updateWatcher(...a)
  }

  archiveWatcher(...a: Parameters<BoardIpcService['archiveWatcher']>): ReturnType<BoardIpcService['archiveWatcher']> {
    return this.boardIpc.archiveWatcher(...a)
  }

  readWatcherHistory(...a: Parameters<BoardIpcService['readWatcherHistory']>): ReturnType<BoardIpcService['readWatcherHistory']> {
    return this.boardIpc.readWatcherHistory(...a)
  }

  listSchedulers(...a: Parameters<BoardIpcService['listSchedulers']>): ReturnType<BoardIpcService['listSchedulers']> {
    return this.boardIpc.listSchedulers(...a)
  }

  getScheduler(...a: Parameters<BoardIpcService['getScheduler']>): ReturnType<BoardIpcService['getScheduler']> {
    return this.boardIpc.getScheduler(...a)
  }

  setSchedulerEnabled(...a: Parameters<BoardIpcService['setSchedulerEnabled']>): ReturnType<BoardIpcService['setSchedulerEnabled']> {
    return this.boardIpc.setSchedulerEnabled(...a)
  }

  runSchedulerNow(...a: Parameters<BoardIpcService['runSchedulerNow']>): ReturnType<BoardIpcService['runSchedulerNow']> {
    return this.boardIpc.runSchedulerNow(...a)
  }

  renameScheduler(...a: Parameters<BoardIpcService['renameScheduler']>): ReturnType<BoardIpcService['renameScheduler']> {
    return this.boardIpc.renameScheduler(...a)
  }

  archiveScheduler(...a: Parameters<BoardIpcService['archiveScheduler']>): ReturnType<BoardIpcService['archiveScheduler']> {
    return this.boardIpc.archiveScheduler(...a)
  }

  checkReleased(...a: Parameters<ReleaseGitService['checkReleased']>): ReturnType<ReleaseGitService['checkReleased']> {
    return this.releaseGit.checkReleased(...a)
  }

  markTaskReleased(...a: Parameters<ReleaseGitService['markTaskReleased']>): ReturnType<ReleaseGitService['markTaskReleased']> {
    return this.releaseGit.markTaskReleased(...a)
  }

  updateTaskTiming(...a: Parameters<ReleaseGitService['updateTaskTiming']>): ReturnType<ReleaseGitService['updateTaskTiming']> {
    return this.releaseGit.updateTaskTiming(...a)
  }

  addTaskComment(...a: Parameters<ReleaseGitService['addTaskComment']>): ReturnType<ReleaseGitService['addTaskComment']> {
    return this.releaseGit.addTaskComment(...a)
  }

  gitDeps(...a: Parameters<ReleaseGitService['gitDeps']>): ReturnType<ReleaseGitService['gitDeps']> {
    return this.releaseGit.gitDeps(...a)
  }

  getGitSnapshot(...a: Parameters<ReleaseGitService['getGitSnapshot']>): ReturnType<ReleaseGitService['getGitSnapshot']> {
    return this.releaseGit.getGitSnapshot(...a)
  }

  listRepoBranches(...a: Parameters<ReleaseGitService['listRepoBranches']>): ReturnType<ReleaseGitService['listRepoBranches']> {
    return this.releaseGit.listRepoBranches(...a)
  }

  compareGitBranches(...a: Parameters<ReleaseGitService['compareGitBranches']>): ReturnType<ReleaseGitService['compareGitBranches']> {
    return this.releaseGit.compareGitBranches(...a)
  }

  gitFetch(...a: Parameters<ReleaseGitService['gitFetch']>): ReturnType<ReleaseGitService['gitFetch']> {
    return this.releaseGit.gitFetch(...a)
  }

  checkAutoFetch(...a: Parameters<ReleaseGitService['checkAutoFetch']>): ReturnType<ReleaseGitService['checkAutoFetch']> {
    return this.releaseGit.checkAutoFetch(...a)
  }

  worktreeBranchOpts(...a: Parameters<WorkerConfigService['worktreeBranchOpts']>): ReturnType<WorkerConfigService['worktreeBranchOpts']> {
    return this.workers.worktreeBranchOpts(...a)
  }

  gitOps(...a: Parameters<WorkerConfigService['gitOps']>): ReturnType<WorkerConfigService['gitOps']> {
    return this.workers.gitOps(...a)
  }

  addWorker(...a: Parameters<WorkerConfigService['addWorker']>): ReturnType<WorkerConfigService['addWorker']> {
    return this.workers.addWorker(...a)
  }

  rerunWorktreeSetup(...a: Parameters<WorkerConfigService['rerunWorktreeSetup']>): ReturnType<WorkerConfigService['rerunWorktreeSetup']> {
    return this.workers.rerunWorktreeSetup(...a)
  }

  updateProjectSettings(...a: Parameters<WorkerConfigService['updateProjectSettings']>): ReturnType<WorkerConfigService['updateProjectSettings']> {
    return this.workers.updateProjectSettings(...a)
  }

  updateSession(...a: Parameters<WorkerConfigService['updateSession']>): ReturnType<WorkerConfigService['updateSession']> {
    return this.workers.updateSession(...a)
  }

  removeWorker(...a: Parameters<WorkerConfigService['removeWorker']>): ReturnType<WorkerConfigService['removeWorker']> {
    return this.workers.removeWorker(...a)
  }

  createWatcherSession(...a: Parameters<WorkerConfigService['createWatcherSession']>): ReturnType<WorkerConfigService['createWatcherSession']> {
    return this.workers.createWatcherSession(...a)
  }

  removeWatcherSession(...a: Parameters<WorkerConfigService['removeWatcherSession']>): ReturnType<WorkerConfigService['removeWatcherSession']> {
    return this.workers.removeWatcherSession(...a)
  }

  restartSessionsOf(...a: Parameters<WorkerConfigService['restartSessionsOf']>): ReturnType<WorkerConfigService['restartSessionsOf']> {
    return this.workers.restartSessionsOf(...a)
  }

  restartSessionsOfWindow(...a: Parameters<WorkerConfigService['restartSessionsOfWindow']>): ReturnType<WorkerConfigService['restartSessionsOfWindow']> {
    return this.workers.restartSessionsOfWindow(...a)
  }

  restartAllSessions(...a: Parameters<WorkerConfigService['restartAllSessions']>): ReturnType<WorkerConfigService['restartAllSessions']> {
    return this.workers.restartAllSessions(...a)
  }

  autoRestartStale(...a: Parameters<StaleLoginService['autoRestartStale']>): ReturnType<StaleLoginService['autoRestartStale']> {
    return this.staleLogin.autoRestartStale(...a)
  }

  startStaleRestarts(...a: Parameters<StaleLoginService['startStaleRestarts']>): ReturnType<StaleLoginService['startStaleRestarts']> {
    return this.staleLogin.startStaleRestarts(...a)
  }

  runStaleRestarts(...a: Parameters<StaleLoginService['runStaleRestarts']>): ReturnType<StaleLoginService['runStaleRestarts']> {
    return this.staleLogin.runStaleRestarts(...a)
  }

  strayAction(...a: Parameters<StaleLoginService['strayAction']>): ReturnType<StaleLoginService['strayAction']> {
    return this.staleLogin.strayAction(...a)
  }

  probeProfile(...a: Parameters<StaleLoginService['probeProfile']>): ReturnType<StaleLoginService['probeProfile']> {
    return this.staleLogin.probeProfile(...a)
  }

  getLoginState(...a: Parameters<StaleLoginService['getLoginState']>): ReturnType<StaleLoginService['getLoginState']> {
    return this.staleLogin.getLoginState(...a)
  }

  loginAction(...a: Parameters<StaleLoginService['loginAction']>): ReturnType<StaleLoginService['loginAction']> {
    return this.staleLogin.loginAction(...a)
  }

  startUpdateChecks(...a: Parameters<UpdateReleaseService['startUpdateChecks']>): ReturnType<UpdateReleaseService['startUpdateChecks']> {
    return this.updates.startUpdateChecks(...a)
  }

  getAppLocation(...a: Parameters<UpdateReleaseService['getAppLocation']>): ReturnType<UpdateReleaseService['getAppLocation']> {
    return this.updates.getAppLocation(...a)
  }

  switchToInstalled(...a: Parameters<UpdateReleaseService['switchToInstalled']>): ReturnType<UpdateReleaseService['switchToInstalled']> {
    return this.updates.switchToInstalled(...a)
  }

  getUpdateStatus(...a: Parameters<UpdateReleaseService['getUpdateStatus']>): ReturnType<UpdateReleaseService['getUpdateStatus']> {
    return this.updates.getUpdateStatus(...a)
  }

  getReleaseStatus(...a: Parameters<UpdateReleaseService['getReleaseStatus']>): ReturnType<UpdateReleaseService['getReleaseStatus']> {
    return this.updates.getReleaseStatus(...a)
  }

  listUnreleased(...a: Parameters<UpdateReleaseService['listUnreleased']>): ReturnType<UpdateReleaseService['listUnreleased']> {
    return this.updates.listUnreleased(...a)
  }

  startRelease(...a: Parameters<UpdateReleaseService['startRelease']>): ReturnType<UpdateReleaseService['startRelease']> {
    return this.updates.startRelease(...a)
  }

  dismissRelease(...a: Parameters<UpdateReleaseService['dismissRelease']>): ReturnType<UpdateReleaseService['dismissRelease']> {
    return this.updates.dismissRelease(...a)
  }

  revealProject(...a: Parameters<UpdateReleaseService['revealProject']>): ReturnType<UpdateReleaseService['revealProject']> {
    return this.updates.revealProject(...a)
  }

  getPendingDetail(...a: Parameters<UpdateReleaseService['getPendingDetail']>): ReturnType<UpdateReleaseService['getPendingDetail']> {
    return this.updates.getPendingDetail(...a)
  }

  installUpdate(...a: Parameters<UpdateReleaseService['installUpdate']>): ReturnType<UpdateReleaseService['installUpdate']> {
    return this.updates.installUpdate(...a)
  }

  relaunchApp(...a: Parameters<UpdateReleaseService['relaunchApp']>): ReturnType<UpdateReleaseService['relaunchApp']> {
    return this.updates.relaunchApp(...a)
  }

  dismissUpdateNotice(...a: Parameters<UpdateReleaseService['dismissUpdateNotice']>): ReturnType<UpdateReleaseService['dismissUpdateNotice']> {
    return this.updates.dismissUpdateNotice(...a)
  }

  reportRestartBlocked(...a: Parameters<UpdateReleaseService['reportRestartBlocked']>): ReturnType<UpdateReleaseService['reportRestartBlocked']> {
    return this.updates.reportRestartBlocked(...a)
  }

  getRestartGate(...a: Parameters<UpdateReleaseService['getRestartGate']>): ReturnType<UpdateReleaseService['getRestartGate']> {
    return this.updates.getRestartGate(...a)
  }

  getSettings(...a: Parameters<SettingsService['getSettings']>): ReturnType<SettingsService['getSettings']> {
    return this.settingsOps.getSettings(...a)
  }

  updateSettings(...a: Parameters<SettingsService['updateSettings']>): ReturnType<SettingsService['updateSettings']> {
    return this.settingsOps.updateSettings(...a)
  }

  listEnvProfiles(...a: Parameters<SettingsService['listEnvProfiles']>): ReturnType<SettingsService['listEnvProfiles']> {
    return this.settingsOps.listEnvProfiles(...a)
  }

  promptVarsOf(...a: Parameters<ContextFactory['promptVarsOf']>): ReturnType<ContextFactory['promptVarsOf']> {
    return this.contexts_.promptVarsOf(...a)
  }

  startReleasedChecks(): void {
    this.releaseGit.startReleasedChecks()
  }
}
