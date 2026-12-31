import { AgentMessageCollector } from '../project/agentMessages'
import { inputKey } from '../project/directInput'
import { TimelineLinks } from '../project/timelineLinks'
import { TRIAGE_NOTE } from '../store/timeline/timelineDb'
import { createTranscriptLocator } from '../session/contextUsage'
import { ArchitectWaits } from '../project/architectWait'
import { RunLogWriter } from '../runStats/runLog'
import { QuickChangeService } from '../review/quickChangeService'
import { quickCheckRunner } from '../review/quickCheckRunner'
import { killLeftoversIn } from '../review/leftoverProcess'
import { ReviewService } from '../review/reviewService'
import { readReviewSnapshot, realGitBytes } from '../review/reviewSnapshot'
import { cleanupReviewBranches, landReviewedCommit, type LandingGroup, type LandingResult } from '../git/reviewLanding'
import { gitFnRunner, integrationLocationOf, type IntegrationLocation } from '../git/integrationDir'
import { BranchPush } from '../project/branchPush'
import { CheckSetupService } from '../checkSetup/checkSetupService'
import { recordMerged } from '../project/mergeRecord'
import { RepoDocService } from '../discussionRepo/repoDocService'
import { migrateArtifacts } from '../discussionRepo/artifactMigration'
import { realArtifactGitDeps, withArtifactLock } from '../artifacts/artifactGit'
import { MergeDeferTracker } from '../project/mergeNotice'
import { discussionClosedMessage } from '../project/discussionNotice'
import { FullTestDir } from '../fullTest/fullTestDir'
import { TRIAL_DIR, VERIFY_DIR, createDetached, nameTaken } from '../git/appDirs'
import { Releaser } from '../update/release'
import { DEFAULT_RELEASE_BRANCH } from '../settings'
import { blockingFixesText } from '../../shared/fullTest'
import { AutoRelease, releaseMethodProblem } from '../fullTest/autoRelease'
import { FullTestService } from '../fullTest/fullTestService'
import { Verifier } from '../verify/verifier'
import { BlameService } from '../fullTest/blameService'
import { MemoryCoach } from '../verify/memoryCoach'
import { createReadOnlyAsk, type ReadOnlyAskDeps } from '../verify/readOnlyAsk'
import { createTestSelector } from '../verify/testSelector'
import { readVerifyMemory } from '../verify/verifyMemory'
import { DEFAULT_VERIFY_SLOT } from '../../shared/verify'
import type { MergeChecks, VerifyConfig } from '../../shared/mergeChecks'
import type { ExecCommand } from '../review/loggedCommands'
import { AppMerger } from '../review/appMerger'
import { SubRepoService } from '../project/subRepoService'
import { SubRepoRegistry } from '../project/subRepoRegistry'
import { realNet } from '../git/repoBranch'
import { createDecisionReviewer, decisionReviewRuntime } from '../review/decisionReview'
import { researchUsageFile, reviewUsageFile } from '../cost/activityUsage'
import { AppData } from '../research/appData'
import { commitRows } from '../research/gitRead'
import { DEFAULT_RESEARCH_SLOT } from '../../shared/research'
import { ResearchService } from '../research/researchService'
import { ONE_SHOT_PROCS_DIR, oneShotRuntime } from '../session/oneShotClaude'
import { mergeSessionConfig, reviewerAlive } from './roleSwitch'
import { switchOn, visibleRuntimes } from '../../shared/roleSwitches'
import { IssuesService } from './issues'
import { DiscussionTaskSync, discussionConclusion, textConclusion } from '../project/discussionTaskSync'
import { TaskDiscussionSync } from '../project/taskDiscussionSync'
import { readdir, stat } from 'node:fs/promises'
import type { AgentControlService } from '../agentControl/agentControlService'
import { createAgentControl } from './agentControlOps'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { IPC_PUSH } from '../../shared/ipc'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { writeMcpConfig } from '../mcp/mcpServer'
import { PendingInjectionStore } from '../project/pendingInjections'
import { sessionNamesOf } from '../project/createProject'
import { initialPromptFor, promptFilePath, promptVarsFor, readPromptVersion, writePromptFiles, type PromptVars } from '../project/prompts'
import { monitorLabel } from '../../shared/monitorIdentity'
import { BatchSessionGate } from '../monitor/batchSessionGate'
import { FULL_TEST_DIR_NAME, MERGE_DIR_NAME, roleGroup, TRIAL_DIR_NAME, VERIFY_DIR_NAME } from '../../shared/roles'
import { TriageBridge } from '../project/triageBridge'
import { disabledSessionPlugins } from '../../shared/sessionPlugins'
import { runSetupCommand, setupEnv, type SetupResult } from '../git/worktreeSetup'
import { processesIn } from '../review/leftoverProcess'
import { MergeDirectory } from '../review/mergeDir'
import { MergeSubRepos } from '../review/mergeSubRepos'
import { scanNestedRisks } from '../git/nestedRisk'
import { nestedRiskTitle } from '../../shared/nestedRisk'
import { ParentDirs } from '../review/parentDirs'
import { resolveProfile } from '../session/modelProvider'
import { DEFAULT_CONTEXT_WINDOWS } from '../session/contextUsage'

import { SessionManager } from '../session/sessionManager'
import { classifyEvent, needsUserCandidate } from '../notifier'
import { recordExec } from '../execStats'
import { currentToolsVersion } from '../mcp/toolsVersion'
import { MemoryStore } from '../store/memoryStore'
import { LoginFlow } from '../loginFlow'
import { StaleRestarter } from '../staleRestart'
import { OfflineRecoverer } from '../offlineRecover'
import { BoardStore } from '../store/boardStore'
import { SchedulerService } from '../scheduler/schedulerService'
import { ensureMonitorCwd } from '../monitor/ensureCwd'
import { monitorScriptRequest } from '../monitor/scriptRequest'
import { MonitorWorkdirMigrator } from '../monitor/workdirMigration'
import { dirEntries } from '../monitor/dirEntries'
import { removeWorktrees } from '../git/projectCleanup'
import { spawnScript, type ScriptProc, type ScriptSpawnRequest } from '../monitor/scriptProc'
import { MonitorRunner } from '../monitor/monitorRunner'
import { MonitorService } from '../monitor/monitorService'
import { MonitorStore } from '../monitor/monitorStore'
import { EventLog } from '../store/eventLog'
import { freeBranchName } from '../git/branchName'
import { MainTasks } from '../review/mainTasks'
import { slugify, isTaskClosed, occupiesWorker } from '@flagship/board-core'
import { USER, APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import { migrateLegacyMonitorData } from '../migrations/monitorRename'
import type { AppController } from '../appController'
import { humanizeNames } from '../../shared/humanizeNames'
import { resolveSession, workerRef } from '../../shared/workerIdentity'
import { lastTypedAt } from '../session/inputGuard'
import { isBusyStatus } from '../../shared/sessionState'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** 项目内 worker / architect 的显示名（Monitor 与 scheduler 的显示名由各自服务提供）。 */
const workerDisplayNames = (ctx: ProjectContext): string[] => ctx.cfg.sessions.flatMap((s) => (s.displayName ? [s.displayName] : []))

/** ContextFactory 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ContextFactoryHost = Pick<AppController, 'agentsFeed' | 'archiveRequests' | 'baseEnv' | 'checkDispatch' | 'claudeRuntime' | 'cli' | 'cost' | 'createMonitorSession' | 'deliverReport' | 'deps' | 'gitOps' | 'hasReport' | 'integrationSetup' | 'deliver' | 'injectorFor' | 'interventions' | 'notifier' | 'overview' | 'patrol' | 'probeProfile' | 'ptyHub' | 'pushProject' | 'readyOrAttach' | 'releaser' | 'removeMonitorSession' | 'setMonitorCwd' | 'reportWatchdog' | 'resources' | 'restartSessionsOf' | 'roleSwitch' | 'selfProject' | 'sessionEnv' | 'settingsOps' | 'setup' | 'sleeps' | 'smartNetwork' | 'store' | 'updater' | 'wakeSession' | 'agentWriteDeps' | 'workers' | 'worktreeBranchOpts' | 'writeOrQueue'>

/** 项目上下文的创建：SessionManager / TriageBridge / 登录 / Monitor 的装配 */
/** 直改检查的进程登记目录（项目数据目录下） */
const QUICK_PROCS_DIR = 'quick-check-procs'

export class ContextFactory {
  private readonly h: ContextFactoryHost

  constructor(h: ContextFactoryHost) {
    this.h = h
  }

  promptVarsOf(cfg: ProjectConfig): PromptVars {
    return promptVarsFor(cfg, sessionNamesOf(this.h.deps.paths, cfg))
  }

  buildContext(cfg: ProjectConfig): ProjectContext {
    const { paths } = this.h.deps
    const dir = paths.projectDir(cfg.slug)
    // 构建是同步的，卡住时看门狗的定时器也不会跑；这些标记给「恢复慢」事后看 Δ 用（TK-24）
    const mark = (label: string): void => this.h.deps.startup?.mark(`${cfg.slug}: buildContext ${label}`)
    // Monitor 改名迁移（目录 / 事件流；幂等，事件流改写前备份）
    mark('迁移检查')
    for (const n of migrateLegacyMonitorData(dir)) console.log(`[迁移] 项目 ${cfg.slug}：${n}`)
    const sessionNames = sessionNamesOf(paths, cfg)
    const triageName = sessionNames['triage']
    if (!triageName) throw new Error(`项目 ${cfg.slug} 缺少 triage 会话`)
    mark('事件流与看板')
    const events = new EventLog(dir)
    // 跨项目总览（TK-211）：项目事件（讨论 / 任务 / 会话状态等）都会让总览变化；监听随上下文存在，不因窗口释放摘掉
    events.on('event', () => this.h.overview.changed())
    events.on('listenerError', (err, e) => {
      console.error(`[事件] 事件 #${e.seq}（${e.kind}）的监听器出错：`, errMsg(err))
    })
    // app 自身项目有新的合并结果时立即重新检查新版本（不依赖是否有窗口）。
    if (cfg.slug === this.h.selfProject) {
      events.on('event', (e) => {
        if (e.kind === 'merge_result') {
          void this.h.updater.refresh()
          void this.h.releaser.refresh()
        }
      })
    }
    const board = new BoardStore(dir, events)
    // agent 之间的消息与来源追溯（TK-560）
    const sessionSet = (): ReadonlySet<string> => new Set(Object.values(ctx.sessionNames))
    const agentMessages = new AgentMessageCollector({
      timeline: () => events.timeline(),
      commit: (items) => events.commit(items),
      transcripts: (since) => ctx.sessions.transcriptsSince(since),
      locate: this.h.deps.locateTranscript ?? createTranscriptLocator({}),
      sessions: sessionSet,
      resolve: (to) => {
        try {
          const role = resolveSession(to, ctx.cfg.sessions, ctx.sessionNames)?.role
          return role === undefined ? undefined : ctx.sessionNames[role]
        } catch {
          return undefined // 显示名重复，分不清是谁
        }
      },
      now: Date.now,
      log: (m) => console.error(m)
    })
    const links = new TimelineLinks({ timeline: () => events.timeline(), collect: () => agentMessages.collect(), sessions: sessionSet, now: Date.now, updated: (e) => this.h.pushProject(ctx.cfg.slug, IPC_PUSH.event, e), log: (m) => console.error(m) })
    events.enrich = (items) => links.enrich(items)
    events.on('updated', (e) => this.h.pushProject(ctx.cfg.slug, IPC_PUSH.event, e))
    // 系统通知：不依赖是否有窗口，监听每个项目的事件流（用户自己的操作不通知）。
    events.on('event', (e) => {
      const names = new Set(Object.values(sessionNamesOf(paths, ctx.cfg)))
      const c = classifyEvent(e, ctx.cfg.name, names)
      if (c) {
        // 系统通知面向用户：会话名 / 编号换成当前显示名（TK-446）
        const roleNames = sessionNamesOf(paths, ctx.cfg)
        const labels = new Map<string, string>()
        const byRef = new Map<string, string>()
        for (const s of ctx.cfg.sessions) {
          if (s.workerId === undefined || !s.displayName) continue
          byRef.set(workerRef(s.workerId), s.displayName)
          labels.set(s.role, s.displayName)
          const full = roleNames[s.role]
          if (full) labels.set(full, s.displayName)
        }
        for (const k of ['architect', 'reviewer', 'triage', 'task-manager']) labels.delete(k)
        this.h.notifier.notify(cfg.slug, { ...c, title: humanizeNames(c.title, labels, (id) => byRef.get(id)), body: humanizeNames(c.body, labels, (id) => byRef.get(id)) })
      } else if (e.kind === 'discussion_created' && e.ref && e.actor !== USER && e.actor !== APP_EVENT_ACTOR) {
        // 创建时是否 needs-user 事件里没有，查看板确认。
        board
          .getDiscussion(e.ref)
          .then((d) => {
            if (d.status === 'needs-user') this.h.notifier.notify(cfg.slug, needsUserCandidate(d.id, ctx.cfg.name, `新讨论：${d.title}`))
          })
          .catch((err: unknown) => console.error('[通知] 读取讨论失败：', errMsg(err)))
      }
    })
    mark('sessions')
    const sessions = new SessionManager({
      ...this.h.deps.session,
      setup: this.h.setup,
      onWorktreeCreated: () => void ctx.subRepos.syncMounts(),
      cli: this.h.cli(),
      feed: this.h.agentsFeed(),
      awake: (since) => this.h.sleeps.awake(since),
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
        return prompt === undefined ? undefined : `${prompt}+${await (this.h.deps.toolsVersion ?? currentToolsVersion)()}`
      },
      initialPromptFor,
      startup: this.h.deps.startup,
      hasActiveTasks: async (sessionName) => (await ctx.board.listTasks()).some((t) => t.assignee === sessionName && occupiesWorker(t)),
      sessionEnv: this.h.sessionEnv,
      followUserStatusLine: () => this.h.deps.settings.backgroundStatusLine === true,
      disabledPlugins: () => disabledSessionPlugins(this.h.deps.settings.disabledSessionPlugins),
      // 模型 Profile（TK-278）：全局 profiles 每次启动时读取；modelProvider 存在性按内置 + 自定义 profile 判断
      modelProfiles: () => this.h.deps.settings.modelProfiles,
      // 默认 Profile / provider（TK-332）与智能 Profile 的当前确认（TK-333）
      modelDefaults: () => this.h.smartNetwork.defaults(),
      defaultModel: () => this.h.deps.settings.defaultModel ?? 'sonnet',
      // context 窗口（TK-59）：槽位 context 上限与模型窗口取小用
      contextWindow: () => ({ ...DEFAULT_CONTEXT_WINDOWS, ...this.h.deps.settings.contextWindow }),
      modelProviderExists: (name) => {
        try {
          return resolveProfile(name) !== undefined
        } catch {
          return false
        }
      }
    })
    mark('bridge / login / 守护服务')
    const bridge = new TriageBridge({
      write: (name, text) => this.h.ptyHub.write(name, text),
      triageName,
      getStatus: () => sessions.list().find((r) => r.name === triageName)?.status,
      // attach 刚 spawn 时尚未进入 bracketed paste，注入会丢失回车；就绪后 PtyHub 发 'attached' 再 flush。
      isReady: () => this.h.readyOrAttach(triageName),
      // 回调只会在构造完成之后触发，此时 ctx 已初始化。
      onError: (e) => this.onBridgeError(ctx, e),
      wake: () => this.h.wakeSession(ctx, triageName),
      onWritten: (seq) => void links.delivered(triageName, inputKey(seq), TRIAGE_NOTE),
      // 没能立即写出的消息落盘（TK-296）：限额 / 休眠期间排队的用户输入，app 重启后不丢
      persist: {
        add: (e) => void ctx.pending.add({ session: triageName, ...e }),
        remove: (key) => void ctx.pending.remove(triageName, key)
      }
    })
    // 登录流程：先占位，ctx 建好后用闭包引用（回调只会在 ctx 初始化完成后触发）。
    const login = new LoginFlow({
      listSessions: () => ctx.sessions.list().map((s) => ({ name: s.name, role: s.role, profile: ctx.cfg.sessions.find((c) => c.role === s.role)?.modelProvider ?? '', status: s.status })),
      write: (name, text) => this.h.writeOrQueue(name, text),
      inject: (name, text) => void this.h.deliver(ctx, name, 'login-recovered', text, 'notice'),
      probe: (profile) => this.h.probeProfile(profile),
      restartSessions: async (names) => {
        const roles = ctx.sessions.list().filter((s) => names.includes(s.name)).map((s) => s.role)
        await this.h.restartSessionsOf(ctx, { roles, actor: 'flagship-app' })
      },
      log: (level, text) =>
        void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: level === 'error' ? 'error' : 'login', text: `登录：${text}` }).catch((e: unknown) => console.error('[登录] 写入事件失败：', errMsg(e))),
      onChange: (view, auth) => {
        ctx.sessions.setAuthRequired(auth)
        this.h.pushProject(cfg.slug, IPC_PUSH.loginState, view)
      }
    })
    const stale = new StaleRestarter({
      enabled: () => this.h.deps.settings.autoRestartStaleSessions ?? true,
      sessions: async () => {
        const tasks = await ctx.board.listTasks().catch(() => [])
        const occupied = new Set(tasks.filter((t) => occupiesWorker(t) && t.assignee).map((t) => t.assignee as string))
        // 停用中的角色不重启：它正在收尾，做完就停（TK-557）
        return visibleRuntimes(ctx.cfg, ctx.sessions.list()).map((s) => ({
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
      lastUserInputAt: (name) => lastTypedAt(this.h, name),
      hasPendingInjection: (name) => (name === ctx.triageName ? ctx.bridge.pending > 0 : false) || (ctx.injectors.get(name)?.pending ?? 0) > 0,
      restart: (role) => ctx.sessions.restart(role),
      // 重启返回后核实会话真的起来了（TK-193）：没起来就记错误、不写“已自动重启”，由意外离线自动拉起接手
      verify: (role, since) => ctx.sessions.verifyStarted(role, since),
      log: (text) => void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_restart', text }).catch((e: unknown) => console.error('[自动重启] 写入事件失败：', errMsg(e))),
      // 提示词落后的自动重启失败（本机看板 TK-27）：app 自己会接着重试，降为 notice「自动重试中」
      logError: (text) => void ctx.issues.report({ text, issueKey: `stale-restart`, level: 'warn', autoHandled: '稍后将自动重试' }).catch((e: unknown) => console.error('[自动重启] 写入事件失败：', errMsg(e))),
      onError: (m) => console.error(`[自动重启] ${m}`)
    })
    // 意外离线的受管会话自动拉起（TK-193）：不含手动停止 / 休眠 / 需要登录的会话
    const recover = new OfflineRecoverer({
      enabled: () => true,
      sessions: () => ctx.sessions.list().map((s) => ({ name: s.name, role: s.role, status: s.status, authRequired: s.authRequired, busy: ctx.sessions.hasPendingOp(s.role) })),
      isManuallyStopped: (name) => ctx.manuallyStopped.has(name),
      restart: (role, opts) => ctx.sessions.restart(role, opts),
      verify: (role, since) => ctx.sessions.verifyStarted(role, since),
      log: (text) => void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_restart', text }).catch((e: unknown) => console.error('[自动拉起] 写入事件失败：', errMsg(e))),
      // 自动拉起仍在重试（本机看板 TK-27）：notice「自动拉起中」；重试用尽走 giveUp（message_to_user，保持现状）
      logError: (text) => {
        console.error(`[自动拉起] ${text}`)
        void ctx.issues.report({ text, issueKey: 'auto-recover', level: 'warn', autoHandled: '自动拉起中，稍后自动重试' }).catch((e: unknown) => console.error('[自动拉起] 写入事件失败：', errMsg(e)))
      },
      giveUp: async (role, _name, reason) => {
        await ctx.sessions.markUnrecoverable(role, reason)
        await ctx.issues.resolve('auto-recover', '会话自动拉起已停止重试')
        await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'message_to_user', text: reason }).catch((e: unknown) => console.error('[自动拉起] 写入事件失败：', errMsg(e)))
      }
    })
    // 统一告警出口（本机看板 TK-27）：任务 / 讨论跟踪状态查看板
    const issues = new IssuesService({
      dir,
      events,
      taskOpen: async (id) => {
        const t = await board.getTask(id)
        return !isTaskClosed(t)
      },
      discussionOpen: async (id) => (await board.getDiscussion(id)).status !== 'settled'
    })
    const ctx: ProjectContext = { cfg, dir, sessionNames, triageName, configChain: Promise.resolve(), events, architectWaits: undefined as unknown as ArchitectWaits, verifyMemory: undefined as unknown as ProjectContext['verifyMemory'], verifyCoach: undefined as unknown as MemoryCoach, runLog: new RunLogWriter(dir), links, agentMessages, issues, board, schedulers: new SchedulerService(dir, events, board, Date.now, async () => [...workerDisplayNames(ctx), ...(await ctx.monitors.list()).map((m) => m.config.displayName ?? m.name)]), monitors: undefined as unknown as MonitorService, sessions, bridge, activated: false, injectors: new Map(), pending: new PendingInjectionStore(dir, (m) => console.error(`[待投递注入] ${m}`)), memory: new MemoryStore(dir), repoDocs: undefined as unknown as RepoDocService, reviews: undefined as unknown as ReviewService, checkSetup: undefined as unknown as CheckSetupService, quick: undefined as unknown as QuickChangeService, branchPush: undefined as unknown as BranchPush, subRepos: undefined as unknown as SubRepoService, subRepoList: undefined as unknown as SubRepoRegistry, migrateArtifacts: async () => ({ created: [], removed: 0, skipped: true }), agentControl: undefined as unknown as AgentControlService, mergeDefer: undefined as unknown as MergeDeferTracker, fullTest: undefined as unknown as FullTestService, appMerge: undefined as unknown as AppMerger, research: undefined as unknown as ResearchService, mainTasks: undefined as unknown as MainTasks, mergeWorktreeBranch: async () => undefined, manuallyStopped: new Set(), login, stale, recover }
    mark('monitors / repoDocs 等其余服务')
    ctx.monitors = this.buildMonitors(ctx)
    const docGit = this.h.deps.artifactGit ?? realArtifactGitDeps(() => this.h.baseEnv)
    // 主工作目录（检出主工作分支的目录，本机看板 TK-47）：文件树 / 预览 / 文件引用的根目录。每次调用重新解析，不缓存
    const integrationLocation = (): Promise<IntegrationLocation> => integrationLocationOf(ctx.cfg, gitFnRunner(docGit.git))
    ctx.integrationLocation = integrationLocation
    /** 刷新巡检用的主工作目录：主工作分支已经检出才更新（没有检出时没有可巡检的目录，清掉） */
    const refreshIntegrationDir = async (): Promise<void> => {
      const loc = await integrationLocation()
      ctx.integrationDir = loc.checkedOut ? loc.dir : undefined
    }
    // 构建上下文时就解析一次（解析要起 git 进程，构建本身是同步的，所以不阻塞在这里）
    void refreshIntegrationDir().catch((e: unknown) => console.error(`[主工作目录] 解析项目 ${cfg.slug} 的主工作目录失败：`, errMsg(e)))
    // 讨论入库（D-74）：绑定仓库文件的讨论；定论前由它把草稿写进文件并提交
    ctx.repoDocs = new RepoDocService({
      cfg: () => ctx.cfg,
      board,
      git: docGit,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      onChange: () => this.h.pushProject(cfg.slug, IPC_PUSH.boardChanged),
      log: (m) => console.log(m),
      // 主工作分支没有在任何 worktree 检出时，写操作按需建出主工作目录（TK-531；复用会话 worktree 的 ensureWorktree）
      ensureIntegration: async (loc) => {
        // 随后就要写这个目录：等初始化结束
        await this.h.integrationSetup.ensureCreated(ctx, loc, true)
      }
    })
    // 审查讨论（D-122）：只读 git 对象，与主工作分支检出在哪里无关
    ctx.reviews = new ReviewService({
      dir,
      board,
      targetBranch: () => ctx.cfg.mainBranch,
      snapshot: (target, branch) => readReviewSnapshot(realGitBytes, ctx.cfg.repoPath, target, branch, ctx.cfg.mergeChecks?.quick?.testFiles),
      now: Date.now,
      appActor: APP_EVENT_ACTOR,
      onChange: () => this.h.pushProject(cfg.slug, IPC_PUSH.boardChanged)
    })
    board.beforeSettle = (id) => ctx.repoDocs.commitDraft(id)
    // 讨论被关闭（TK-469）：通知 architect 决定后续（architect 自己关的不必通知自己）
    board.onDiscussionClosed = async ({ id, reason, actor, taskIds }) => {
      // 归档准备讨论被关闭（不是 app 取消时关的）：取消对应的归档请求（§11）
      await this.h.archiveRequests.onDiscussionClosed(ctx.cfg.slug, id, actor, reason).catch((e: unknown) => console.error('[归档请求] 处理讨论关闭失败：', e instanceof Error ? e.message : String(e)))
      const a = ctx.sessionNames['architect']
      if (!a || actor === a) return
      this.h.deliver(ctx, a, `discussion-closed:${id}`, discussionClosedMessage(id, reason, taskIds), 'notice')
    }
    ctx.migrateArtifacts = () => migrateArtifacts({ cfg: () => ctx.cfg, dataDir: dir, board, repoDocs: ctx.repoDocs, git: docGit, architect: () => ctx.sessionNames['architect'], now: Date.now, log: (m) => console.log(m) })
    const notifyArchitect = (key: string, text: string): void => {
      const a = ctx.sessionNames['architect']
      if (a) this.h.deliver(ctx, a, key, text, 'notice')
    }
    /** 把主工作分支（或 target：父任务的分支）快进到 commit；快进后它可能换到了别的目录（比如检出位置变了），刷新一次巡检用的主工作目录 */
    const landMain = async (commit: string, target = ctx.cfg.mainBranch, group?: LandingGroup): Promise<LandingResult> => {
      const r = await landReviewedCommit(ctx.cfg.repoPath, target, commit, { git: docGit.git, exists: (p) => stat(p).then(() => true, () => false), now: Date.now }, group)
      if (r.kind === 'landed') void refreshIntegrationDir().catch(() => undefined)
      return r
    }
    const tellOwner = (name: string | undefined, key: string, text: string): void => {
      if (name !== undefined) this.h.deliver(ctx, name, key, text, 'notice')
    }
    const appMergeOn = (): boolean => switchOn(ctx.cfg, 'appMerge')
    /** 打开「app 自动合并」后不再有 reviewer：该继续的合并由 app 接着做 */
    const notifyReviewer = (key: string, text: string): void => {
      if (appMergeOn()) return ctx.appMerge.kick()
      const r = ctx.sessionNames['reviewer']
      if (r) this.h.deliver(ctx, r, key, text, 'notice')
    }
    ctx.subRepos = new SubRepoService({
      blocked: (path) => ctx.subRepoList.blocked(path),
      merging: () => ctx.appMerge.working,
      gate: this.h.setup.gate,
      busy: (s) => isBusyStatus(sessions.list().find((r) => r.role === s.role)?.status ?? 'offline'),
      mergeDir: async () => (appMergeOn() ? mergeDir.locate() : undefined),
      active: () => ctx.activated,
      cfg: () => ctx.cfg,
      dir,
      git: docGit.git,
      mainDir: async () => (await integrationLocation()).dir,
      sessionDir: async (s) => (await this.h.gitOps().resolveSessionCwd(ctx.cfg, s, this.h.worktreeBranchOpts(ctx.cfg.slug))).dir,
      sessionOf: (name) => ctx.cfg.sessions.find((s) => ctx.sessionNames[s.role] === name),
      lock: async (fn) => {
        const r = await withArtifactLock((await integrationLocation()).dir, ctx.cfg.mainBranch, fn, docGit)
        // 持锁期间挡住的快进不用等下一轮定时重试
        void ctx.mergeDefer.tick().catch((e: unknown) => console.error('[子仓库] 检查暂缓合并失败：', errMsg(e)))
        return r
      },
      appendEvent: (e) => events.append(e),
      appActor: APP_EVENT_ACTOR
    })
    ctx.subRepoList = new SubRepoRegistry({
      git: docGit.git,
      net: this.h.deps.netGit ?? realNet(docGit.git),
      cfg: () => ctx.cfg,
      dir,
      save: (edit) => this.h.workers.editSubRepos(ctx, edit),
      tasks: () => board.listTasks(),
      dirs: async () => {
        const own = await Promise.all(ctx.cfg.sessions.filter((s) => s.cwd === 'worktree').map(async (s) => ({ name: s.displayName ?? s.role, dir: (await this.h.gitOps().resolveSessionCwd(ctx.cfg, s, this.h.worktreeBranchOpts(ctx.cfg.slug))).dir, session: ctx.sessionNames[s.role] })))
        const main = (await integrationLocation()).dir
        const known = new Set([main, ...own.map((o) => o.dir)])
        // 合并目录、父任务目录等 app 自己建的
        const rest = (await readdir(ctx.cfg.worktreeRoot, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => ({ name: e.name, dir: join(ctx.cfg.worktreeRoot, e.name) })).filter((e) => !known.has(e.dir))
        return [{ name: '主工作目录', dir: main }, ...own, ...rest]
      },
      checkDirs: (list) => ctx.subRepos.checkDirs(list),
      sync: (o) => ctx.subRepos.syncMounts(o),
      takenOver: () => this.h.roleSwitch.changed(ctx, 'appMerge', APP_EVENT_ACTOR),
      appendEvent: (e) => events.append(e),
      appActor: APP_EVENT_ACTOR
    })
    ctx.mergeDefer = new MergeDeferTracker({
      git: docGit.git,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      repo: () => ({ path: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch }),
      exists: (p) => stat(p).then(() => true, () => false),
      taskStatus: (id) => board.getTask(id).then((t) => t.status, () => undefined),
      notifyReviewer,
      notifyArchitect,
      resourceBusy: () => this.h.resources.service.busyText(),
      // reviewer 在自己的 worktree 验证完，由 app 快进主工作分支（TK-514）
      land: landMain,
      gate: async (taskId) => (await ctx.checkSetup.gateReason()) ?? ctx.subRepos.gate(await board.getTask(taskId)),
      checksPending: () => ctx.checkSetup.gateReason(),
      onLanded: async (taskId, landing, commit) => {
        await recordMerged({ board, events }, landing.actor, { taskId, mergeCommit: commit, ...(landing.note ? { note: landing.note } : {}) })
      },
      log: (m) => console.log(m)
    })
    ctx.branchPush = new BranchPush({
      dir,
      git: docGit.git,
      net: this.h.deps.netGit ?? realNet(docGit.git),
      cfg: () => ctx.cfg,
      places: () => ctx.subRepos.places(),
      exists: (p) => pathExists(p),
      appendEvent: (e) => events.append(e),
      appActor: APP_EVENT_ACTOR,
      onChange: () => this.h.pushProject(cfg.slug, IPC_PUSH.branchPush, ctx.branchPush.view()),
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      log: (m) => console.log(m)
    })
    // 小改动直改（D-122）：合入复用 reviewer 合并的快进（发布锁、文档锁、主工作目录检查都一样）
    ctx.quick = new QuickChangeService({
      dir,
      board,
      reviews: ctx.reviews,
      git: docGit.git,
      repo: () => ({ path: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch }),
      snapshot: (target, branch) => readReviewSnapshot(realGitBytes, ctx.cfg.repoPath, target, branch, ctx.cfg.mergeChecks?.quick?.testFiles),
      mergeChecks: () => ctx.cfg.mergeChecks,
      recover: () => killLeftoversIn(join(dir, QUICK_PROCS_DIR), 'tree'),
      run: quickCheckRunner({ logDir: join(dir, 'logs'), markers: join(dir, QUICK_PROCS_DIR), env: (cwd) => setupEnv(this.h.baseEnv, homedir(), { project: ctx.cfg.slug, role: 'architect', worktree: cwd, mainBranch: ctx.cfg.mainBranch, repo: ctx.cfg.repoPath }) }),
      land: async (commit) => {
        const r = await landMain(commit)
        if (r.kind === 'landed') void ctx.branchPush.request().catch((e: unknown) => console.error('[推送]', errMsg(e)))
        return r
      },
      busy: () => this.h.resources.service.busyText(),
      notifyArchitect,
      onTaskCreated: () => void this.h.checkDispatch(),
      appActor: APP_EVENT_ACTOR,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      log: (m) => console.log(m)
    })
    ctx.reviewHousekeeping = async () => {
      const deps = { git: docGit.git, exists: (p: string) => stat(p).then(() => true, () => false), now: Date.now }
      const { repoPath, mainBranch } = ctx.cfg
      await refreshIntegrationDir()
      const removed = await cleanupReviewBranches(repoPath, mainBranch, deps, { taskStatus: (id) => board.getTask(id).then((t) => t.status, () => undefined) })
      if (removed.length > 0) console.log(`[合并] 项目 ${ctx.cfg.slug} 清理遗留的临时分支：${removed.join('、')}`)
    }
    // 讨论 → 任务同步（D-95，TK-468）：用户回复在 InjectionService.notifyDiscussionReplied 里触发，定论走 afterSettle
    const discussionSync = new DiscussionTaskSync({
      board,
      appActor: APP_EVENT_ACTOR,
      // app 自动合并在合入前自己核对最新内容（TK-557）
      reviewer: () => (appMergeOn() ? undefined : ctx.sessionNames['reviewer']),
      enqueue: (n, key, text) => this.h.deliver(ctx, n, key, text, 'notice'),
      log: (m) => console.log(m)
    })
    ctx.discussionSync = discussionSync
    // 任务 → 讨论同步（本机看板 D-10 / TK-62）：把关在 merge_request / task_update 里，叫醒走任务事件（projectLifecycle 的推送监听）
    ctx.taskDiscussionSync = new TaskDiscussionSync({
      board,
      architect: () => ctx.sessionNames['architect'],
      enqueue: (n, key, text) => this.h.deliver(ctx, n, key, text, 'notice'),
      log: (m) => console.log(m)
    })
    // text 主题（本机看板 D-7）没有结论段：定论那条回复就是结论
    board.afterSettle = async (d, _actor, reply) => {
      await discussionSync.onSettled(d, (await discussionConclusion(board, d)) ?? textConclusion(d, reply))
      // 归档准备讨论定论（§11）：有清单 → 弹确认框；没有 → 提醒 architect 补交
      await this.h.archiveRequests.onDiscussionSettled(ctx.cfg.slug, d.id)
    }
    ctx.architectWaits = new ArchitectWaits(dir, {
      send: (key, text) => {
        const a = ctx.sessionNames['architect']
        if (a) this.h.deliver(ctx, a, key, text, 'notice')
      },
      cancel: (key) => {
        const a = ctx.sessionNames['architect']
        if (a) ctx.injectors.get(a)?.cancel(key)
      }
    })
    /** 合并目录或 reviewer 会话目录的配置 */
    const mergeSession = (name: string): SessionConfig => {
      const s = name === MERGE_DIR_NAME ? { role: name, cwd: 'worktree' as const } : mergeSessionConfig(ctx)
      if (s.cwd !== 'worktree') throw new Error('reviewer 没有使用独立的 worktree')
      return s as SessionConfig
    }
    const mergeCwd = (name: string): ReturnType<ReturnType<ContextFactoryHost['gitOps']>['resolveSessionCwd']> => this.h.gitOps().resolveSessionCwd(ctx.cfg, mergeSession(name), this.h.worktreeBranchOpts(ctx.cfg.slug))
    const pathExists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)
    ctx.mergeWorktreeBranch = async () => {
      const { dir: cwd } = await mergeCwd('reviewer')
      return (await pathExists(cwd)) ? (await docGit.git(cwd, ['branch', '--show-current'])).stdout.trim() || undefined : undefined
    }
    const setupError = (r: SetupResult | undefined): string | undefined => (r && !r.ok ? `${r.error}（日志：${r.logFile}）` : undefined)
    const mergeDir = new MergeDirectory({
      dir,
      wanted: () => appMergeOn() && !nameTaken(ctx.cfg, MERGE_DIR_NAME),
      repo: () => ctx.cfg.repoPath,
      mainBranch: () => ctx.cfg.mainBranch,
      pathOf: async (name) => (await mergeCwd(name)).dir,
      git: docGit.git,
      exists: pathExists,
      inUse: processesIn,
      ensure: async (name) => {
        const r = await this.h.setup.ensure(this.h.gitOps(), ctx.cfg, mergeSession(name), await mergeCwd(name))
        const failed = setupError(r.setup)
        return { created: r.created, ...(failed !== undefined ? { failed } : {}) }
      },
      setup: (cwd, signal) => setupOwnDir(MERGE_DIR_NAME, cwd, signal),
      log: (m) => console.log(m)
    })
    const parentCwd = (name: string): ReturnType<typeof mergeCwd> => this.h.gitOps().resolveSessionCwd(ctx.cfg, { role: name, cwd: 'worktree' } as SessionConfig, this.h.worktreeBranchOpts(ctx.cfg.slug))
    /** 建出只检出提交的目录（父任务目录、全量测试目录） */
    const createDetachedDir = async (name: string, branch: string): Promise<boolean> => {
      const at = await parentCwd(name)
      return createDetached({ git: docGit.git, ensure: (repo, d, o) => this.h.gitOps().ensureWorktree(repo, d, o), repo: ctx.cfg.repoPath, dir: at.dir, parking: at.branch ?? `${ctx.cfg.slug}/${name}`, branch })
    }
    const setupOwnDir = async (name: string, cwd: string, signal?: AbortSignal): Promise<string | undefined> => setupError(await this.h.setup.run(ctx.cfg, { role: name }, cwd, signal))
    const parents = new ParentDirs({
      dir,
      repo: () => ctx.cfg.repoPath,
      taken: (name) => nameTaken(ctx.cfg, name),
      pathOf: async (name) => (await parentCwd(name)).dir,
      git: docGit.git,
      exists: pathExists,
      nestedRisk: async (d) => {
        const risks = await scanNestedRisks(ctx.cfg.repoPath, [d])
        return risks.length > 0 ? `里的子仓库有删掉就会丢的内容（${risks.map(nestedRiskTitle).join('；')}）` : undefined
      },
      inUse: processesIn,
      create: createDetachedDir,
      setup: setupOwnDir,
      notifyUser: async (ref, text) => {
        await events.append({ actor: APP_EVENT_ACTOR, kind: 'message_to_user', ref, text })
      },
      now: Date.now,
      log: (m) => console.log(m)
    })
    // 合入父任务分支时，检查脚本按那个分支算改动（scripts/check-merge.mjs）
    const execCheck: ExecCommand = ({ base, root, ...o }) => runSetupCommand({ ...o, env: { ...setupEnv(this.h.baseEnv, homedir(), { project: ctx.cfg.slug, role: basename(root ?? o.cwd), worktree: root ?? o.cwd, mainBranch: ctx.cfg.mainBranch, repo: ctx.cfg.repoPath }), ...(base !== undefined ? { FLAGSHIP_CHECK_BASE: base } : {}) } })
    const notifyUser = async (text: string, ref?: string): Promise<void> => {
      await events.append({ actor: APP_EVENT_ACTOR, kind: 'message_to_user', ...(ref !== undefined ? { ref } : {}), text })
    }
    // 自动发布（TK-686）：app 自身项目用界面那个发布器（和手动发布互斥、顶栏显示进度），其他项目各用一个
    const releaser =
      cfg.slug === this.h.selfProject
        ? this.h.releaser
        : new Releaser({
            env: this.h.baseEnv,
            releaseBranch: this.h.deps.settings.releaseBranch ?? DEFAULT_RELEASE_BRANCH,
            resolveBranch: (p) => p.releaseBranch?.trim() || this.h.deps.settings.releaseBranch || DEFAULT_RELEASE_BRANCH,
            getProject: async () => ctx.cfg,
            logDir: join(dir, 'logs'),
            git: this.h.deps.update?.git,
            spawn: this.h.deps.release?.spawn,
            onChange: () => undefined,
            confirm: async () => false,
            onReleased: (info) => void events.append({ actor: APP_EVENT_ACTOR, kind: 'release', text: `已发布 v${info.version}（合入 ${info.ahead} 个提交）` }).catch((e: unknown) => console.error('[发布] 写入事件失败：', errMsg(e)))
          })
    const autoRelease = new AutoRelease({
      dir,
      enabled: () => ctx.cfg.mergeChecks?.full?.autoRelease === true,
      unavailable: () => releaseMethodProblem(ctx.cfg.repoPath),
      blocked: async () => blockingFixesText(await board.listTasks()),
      mainBranch: () => ctx.cfg.mainBranch,
      release: (commit) => releaser.releaseCommit(commit),
      catchUp: () => releaser.catchUp(),
      notify: (text) => notifyUser(text),
      log: (m) => console.log(m)
    })
    const fullTestDir = new FullTestDir({
      dir,
      mainBranch: () => ctx.cfg.mainBranch,
      taken: () => nameTaken(ctx.cfg, FULL_TEST_DIR_NAME),
      path: async () => (await parentCwd(FULL_TEST_DIR_NAME)).dir,
      git: docGit.git,
      exists: pathExists,
      create: () => createDetachedDir(FULL_TEST_DIR_NAME, ctx.cfg.mainBranch),
      setup: (cwd, signal) => setupOwnDir(FULL_TEST_DIR_NAME, cwd, signal)
    })
    const verifyAsk: ReadOnlyAskDeps = {
      binary: () => this.h.claudeRuntime.claudeBinary(),
      baseEnv: () => this.h.baseEnv,
      sessionEnv: () => this.h.sessionEnv,
      runtime: () => oneShotRuntime({ session: { profileSlot: ctx.cfg.mergeChecks?.verify?.slot ?? DEFAULT_VERIFY_SLOT, model: this.h.deps.settings.defaultModel ?? 'sonnet', modelProvider: '' }, profiles: this.h.deps.settings.modelProfiles, projectProfile: ctx.cfg.modelProfile, defaultModel: this.h.deps.settings.defaultModel ?? 'sonnet', defaults: this.h.smartNetwork.defaults() }),
      usageFile: reviewUsageFile(dir),
      procDir: join(dir, ONE_SHOT_PROCS_DIR),
      log: (m) => console.log(m)
    }
    const verifyConfig = (): VerifyConfig | undefined => (appMergeOn() && ctx.cfg.mergeChecks?.verify?.enabled ? ctx.cfg.mergeChecks.verify : undefined)
    const now = (): number => this.h.deps.now?.() ?? Date.now()
    // 全量失败归因、验证 agent 的考核与 memory 改进（TK-688）：由 FullTestService 在没有全量测试要跑时安排
    ctx.verifyCoach = new MemoryCoach({
      dir,
      git: docGit.git,
      repo: () => ctx.cfg.repoPath,
      config: verifyConfig,
      workdir: fullTestDir,
      getTask: (id) => board.getTask(id),
      records: () => verifier.records(),
      fullRuns: () => ctx.fullTest.fullRuns(),
      ask: createReadOnlyAsk(verifyAsk),
      select: createTestSelector(verifyAsk),
      readMemory: () => ctx.verifyMemory(),
      store: ctx.memory,
      appendEvent: (e) => events.append(e),
      notifyUser,
      onChange: () => ctx.fullTest.refresh(),
      appActor: APP_EVENT_ACTOR,
      now,
      log: (m) => console.log(m)
    })
    const blame = new BlameService({
      dir,
      board,
      git: docGit.git,
      repo: () => ctx.cfg.repoPath,
      workdir: fullTestDir,
      exec: execCheck,
      records: () => verifier.records(),
      onMiss: (m) => ctx.verifyCoach.addMiss(m),
      notifyUser,
      appActor: APP_EVENT_ACTOR,
      now,
      log: (m) => console.log(m)
    })
    ctx.fullTest = new FullTestService({
      release: autoRelease,
      blame,
      coach: ctx.verifyCoach,
      dir,
      board,
      appendEvent: (e) => events.append(e),
      git: docGit.git,
      repo: () => ({ path: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch }),
      config: () => ctx.cfg.mergeChecks?.full,
      workdir: fullTestDir,
      exec: execCheck,
      busy: () => this.h.resources.service.busyText(),
      notifyUser,
      onChange: () => {
        void ctx.fullTest.view().then((v) => this.h.pushProject(cfg.slug, IPC_PUSH.fullTest, v)).catch((e: unknown) => console.error('[全量测试] 推送状态失败：', errMsg(e)))
        this.h.overview.changed()
      },
      appActor: APP_EVENT_ACTOR,
      now,
      log: (m) => console.log(m)
    })
    // 合并前验证（D-163）：生命周期由合并器管
    const verifier = new Verifier({
      dir,
      board,
      events,
      git: docGit.git,
      repo: () => ({ path: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch }),
      checks: () => {
        const verify = verifyConfig()
        return verify && { ...(ctx.cfg.mergeChecks as MergeChecks), verify }
      },
      workdir: new FullTestDir({
        kind: VERIFY_DIR,
        dir,
        mainBranch: () => ctx.cfg.mainBranch,
        taken: () => nameTaken(ctx.cfg, VERIFY_DIR_NAME),
        path: async () => (await parentCwd(VERIFY_DIR_NAME)).dir,
        git: docGit.git,
        exists: pathExists,
        create: () => createDetachedDir(VERIFY_DIR_NAME, ctx.cfg.mainBranch),
        setup: (cwd, signal) => setupOwnDir(VERIFY_DIR_NAME, cwd, signal)
      }),
      exec: execCheck,
      select: createTestSelector(verifyAsk),
      memory: () => ctx.verifyMemory(),
      blocked: () => (reviewerAlive(ctx) ? '等 reviewer 做完手上的' : this.h.resources.service.busyText()),
      notifyUser: async (ref, text) => {
        await events.append({ actor: APP_EVENT_ACTOR, kind: 'message_to_user', ref, text })
      },
      onChange: () => {
        this.h.pushProject(cfg.slug, IPC_PUSH.appMerge, ctx.appMerge.view())
        this.h.overview.changed()
      },
      appActor: APP_EVENT_ACTOR,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      log: (m) => console.log(m)
    })
    ctx.verifyMemory = () =>
      readVerifyMemory(ctx.memory, async (path) => {
        const r = await docGit.git(ctx.cfg.repoPath, ['show', `refs/heads/${ctx.cfg.mainBranch}:${path}`])
        return r.code === 0 ? r.stdout : undefined
      }, APP_EVENT_ACTOR)
    // app 自动合并（TK-557）：打开开关后代替 reviewer 会话
    ctx.appMerge = new AppMerger({
      dir,
      board,
      events,
      git: docGit.git,
      repo: () => ({ path: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch }),
      exists: pathExists,
      worktree: (create) => (create ? mergeDir.prepare() : mergeDir.locate()),
      refreshDeps: (d, files, signal) => mergeDir.refresh(d, files, signal),
      parents,
      subRepos: new MergeSubRepos({
        git: docGit.git,
        cfg: () => ctx.cfg,
        places: () => ctx.subRepos.places(),
        blocked: (path) => ctx.subRepoList.blocked(path),
        fill: (d) => ctx.subRepos.fillMergeDir(d),
        clonesWith: (t, branch) => ctx.subRepos.clonesWith(t, branch)
      }),
      mergeChecks: () => ctx.cfg.mergeChecks,
      gate: () => ctx.checkSetup.gateReason(),
      exec: execCheck,
      review: createDecisionReviewer({
        board,
        binary: () => this.h.claudeRuntime.claudeBinary(),
        baseEnv: () => this.h.baseEnv,
        sessionEnv: () => this.h.sessionEnv,
        runtime: () => decisionReviewRuntime({ sessions: ctx.cfg.sessions, profiles: this.h.deps.settings.modelProfiles, projectProfile: ctx.cfg.modelProfile, defaultModel: this.h.deps.settings.defaultModel ?? 'sonnet', defaults: this.h.smartNetwork.defaults() }),
        usageFile: reviewUsageFile(dir),
        procDir: join(dir, ONE_SHOT_PROCS_DIR),
        log: (m) => console.log(m)
      }),
      verifier,
      land: (taskId, landing) => ctx.mergeDefer.landOrDefer(taskId, landing),
      dropLanding: (taskId) => ctx.mergeDefer.drop(taskId),
      landings: () => ctx.mergeDefer.landings,
      enabled: appMergeOn,
      hold: () => (reviewerAlive(ctx) ? '等 reviewer 做完手上的' : undefined),
      busy: () => this.h.resources.service.busyText(),
      notifyArchitect,
      notifyUser: async (ref, text) => {
        await events.append({ actor: APP_EVENT_ACTOR, kind: 'message_to_user', ...(ref ? { ref } : {}), text })
      },
      onChange: () => {
        this.h.pushProject(cfg.slug, IPC_PUSH.appMerge, ctx.appMerge.view())
        this.h.overview.changed()
      },
      mainBranchName: (t) => freeBranchName(`task/${t.id}-${slugify(t.title)}`, ctx.cfg.slug, (branch) => this.h.patrol.branchExists(ctx.cfg.slug, branch)),
      onSynced: () => void this.h.checkDispatch(),
      onFixLanded: (t) => tellOwner(t.assignee, `main-synced:${t.id}:${Date.now()}`, `${FLAGSHIP_EVENT} 你解决的主工作分支冲突已合入父任务 ${t.parentId ?? ''} 的分支，${t.id} 回到执行中：接着在原分支上做这个子任务的内容，做完再 merge_request`),
      appActor: APP_EVENT_ACTOR,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      log: (m) => console.log(m)
    })
    // 「合并检查」的开关与配置流程（TK-723）
    ctx.checkSetup = new CheckSetupService({
      dir,
      cfg: () => ctx.cfg,
      update: (patch) => this.h.workers.updateProjectSettingsOnCtx(ctx, patch),
      tellArchitect: (key, text) => {
        if (ctx.sessionNames['architect'] === undefined) return false
        notifyArchitect(key, text)
        return true
      },
      tellUser: (text) => notifyUser(text),
      requests: { get: (id) => ctx.agentControl.get(id), reject: (id, note) => ctx.agentControl.decide(id, { approve: false, note }) },
      git: docGit.git,
      workdir: new FullTestDir({
        kind: TRIAL_DIR,
        dir,
        mainBranch: () => ctx.cfg.mainBranch,
        taken: () => nameTaken(ctx.cfg, TRIAL_DIR_NAME),
        path: async () => (await parentCwd(TRIAL_DIR_NAME)).dir,
        git: docGit.git,
        exists: pathExists,
        create: () => createDetachedDir(TRIAL_DIR_NAME, ctx.cfg.mainBranch),
        setup: (cwd, signal) => setupOwnDir(TRIAL_DIR_NAME, cwd, signal)
      }),
      fillSubRepos: (d) => ctx.subRepos.fillMergeDir(d),
      exec: execCheck,
      busy: () => this.h.resources.service.busyText(),
      onChange: () => {
        void ctx.checkSetup.view().then((v) => this.h.pushProject(cfg.slug, IPC_PUSH.checkSetup, v)).catch((e: unknown) => console.error('[合并检查] 推送状态失败：', errMsg(e)))
      },
      onReady: () => {
        if (appMergeOn()) return ctx.appMerge.kick()
        // 重启后暂缓记录不在了，按看板补上，一起通知 reviewer
        void (async () => {
          for (const t of await board.listTasks()) if (t.status === 'review') ctx.mergeDefer.defer(t.id, 'checks')
          await ctx.mergeDefer.tick()
        })().catch((e: unknown) => console.error('[合并检查] 恢复等着的合并失败：', errMsg(e)))
      },
      now,
      log: (m) => console.log(m)
    })
    // 调研助手（docs/requirements/readonly-agents.md）：在主工作目录里只读地查
    const integrationDirOf = async (): Promise<string> => {
      const loc = await integrationLocation()
      // 调研不等初始化：直接开始，结果里注明还没初始化完
      if (!loc.checkedOut) await this.h.integrationSetup.ensureCreated(ctx, loc, false)
      return loc.dir
    }
    const projectSecrets = (): string[] => {
      try {
        return Object.values(this.h.settingsOps.readSecrets())
      } catch {
        return [] // 密钥库不可用：取不到值，仍按外形打码
      }
    }
    const locateTranscript = this.h.deps.locateTranscript ?? createTranscriptLocator({})
    ctx.research = new ResearchService({
      dir,
      project: cfg.slug,
      board,
      events,
      enabled: () => switchOn(ctx.cfg, 'research'),
      codeDir: integrationDirOf,
      codeDirNote: (dir) => this.h.setup.integration.note(ctx.cfg, dir),
      mainBranch: () => ctx.cfg.mainBranch,
      data: (redact) =>
        new AppData({
          dir,
          appLogDir: join(paths.dataDir, 'logs'),
          board,
          events,
          usage: () => this.h.cost.minuteRowsOf(ctx.cfg),
          otherProjects: async () => (await this.h.store.list()).filter((p) => p.slug !== cfg.slug).flatMap((p) => [p.slug, p.name, p.repoPath]),
          commits: async () => commitRows(await integrationDirOf()),
          redact
        }),
      binary: () => this.h.claudeRuntime.claudeBinary(),
      baseEnv: () => this.h.baseEnv,
      sessionEnv: () => this.h.sessionEnv,
      runtime: () => oneShotRuntime({ session: { profileSlot: ctx.cfg.researchSlot ?? DEFAULT_RESEARCH_SLOT, model: this.h.deps.settings.defaultModel ?? 'sonnet', modelProvider: '' }, profiles: this.h.deps.settings.modelProfiles, projectProfile: ctx.cfg.modelProfile, defaultModel: this.h.deps.settings.defaultModel ?? 'sonnet', defaults: this.h.smartNetwork.defaults() }),
      mcpPort: paths.mcpPort,
      secrets: projectSecrets,
      hasTranscript: async (cwd, sessionId) => (await locateTranscript(cwd, sessionId)) !== undefined,
      lead: { deliver: (id, text, urgent) => this.h.deliverReport(ctx, id, text, urgent), has: (id) => this.h.hasReport(ctx, id) },
      usageFile: researchUsageFile(dir),
      onChange: () => {
        void ctx.research.view().then((v) => this.h.pushProject(cfg.slug, IPC_PUSH.research, v))
        this.h.overview.changed()
      },
      log: (m) => console.log(m)
    })
    ctx.mainTasks = new MainTasks({
      board,
      events,
      git: docGit.git,
      repo: () => ({ path: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch }),
      requestSync: (id) => ctx.appMerge.requestSync(id),
      syncBlocked: (id) => ctx.appMerge.syncBlocked(id),
      onConfirmed: () => ctx.appMerge.kick(),
      architect: () => ctx.sessionNames['architect'],
      notifyArchitect,
      appActor: APP_EVENT_ACTOR,
      now: Date.now,
      log: (m) => console.log(m)
    })
    board.mainTasksUnsupported = () => (appMergeOn() ? undefined : '父任务和子任务只支持打开了「app 自动合并」的项目：请用户先在项目设置里打开，或拆成普通任务')
    board.onTaskWithdrawn = (id, owner, why) => tellOwner(owner, `task-withdrawn:${id}:${Date.now()}`, `${FLAGSHIP_EVENT} ${id} 不再归你：${why}。请提交现有改动到它的分支，然后等下一个派单`)
    // 全量测试：修复任务变化后同步发布拦截标记；合入新任务后更新「又合入几个」
    events.on('event', (e) => {
      if ((e.kind === 'merge_result' || e.kind === 'task_updated') && e.ref && ctx.fullTest.affects(e.ref)) void ctx.fullTest.syncMarker()
      if (e.kind === 'merge_result' && ctx.cfg.mergeChecks?.full) ctx.fullTest.refresh()
      // 资源锁（TK-492）：任务结束 / 资源声明变化 → 结束或撤回它的独占申请
      if ((e.kind === 'merge_result' || e.kind === 'task_updated') && e.ref?.startsWith('TK-')) void this.h.resources.onTaskEvent(ctx, e.ref)
    })
    ctx.agentControl = createAgentControl(ctx, {
      workers: this.h.workers,
      writeDeps: (c) => this.h.agentWriteDeps(c),
      deliver: (c, name, key, text) => void this.h.deliver(c, name, key, text, 'notice'),
      pushProject: (slug, channel, ...args) => this.h.pushProject(slug, channel, ...args)
    })
    return ctx
  }

  /** Monitor 服务：脚本在 Monitor 数据目录里以 bash 运行（未迁移的旧 Monitor 仍在自己的 worktree，TK-660），输出分批经注入队列交给 Monitor 会话。 */
  private buildMonitors(ctx: ProjectContext): MonitorService {
    const store = new MonitorStore(ctx.dir)
    const sessionOf = (name: string): string => ctx.sessionNames[name] ?? name
    /** 每批开新会话（D-82 q2） */
    const gate = new BatchSessionGate({
      status: (name) => ctx.sessions.list().find((r) => r.name === sessionOf(name))?.status,
      wake: (name) => void this.h.wakeSession(ctx, sessionOf(name)),
      restartFresh: (name) => ctx.sessions.restart(name, { fresh: true }),
      pending: (name) => ctx.injectors.get(sessionOf(name))?.pending ?? 0,
      onError: (name, e) => console.error(`[monitor] ${name} 换新会话失败：`, errMsg(e))
    })
    const runner = new MonitorRunner({
      spawn: async (name): Promise<ScriptProc | undefined> => {
        const cfg = ctx.cfg.sessions.find((s) => s.role === name)
        if (!cfg) return undefined // 会话已不在配置里
        const git = this.h.gitOps()
        const resolved = await git.resolveSessionCwd(ctx.cfg, cfg, this.h.worktreeBranchOpts(ctx.cfg.slug))
        // 工作目录被外部删除时先按原分支重建（TK-525）；重建失败抛出，由 MonitorRunner 记为「启动脚本失败」并退避
        await ensureMonitorCwd({ cfg: ctx.cfg, session: cfg, resolved, git, setup: this.h.setup, log: (m) => console.warn(m) })
        const mainDir = (await git.resolveSessionCwd(ctx.cfg, { ...cfg, cwd: 'integration' }, this.h.worktreeBranchOpts(ctx.cfg.slug))).dir
        const req: ScriptSpawnRequest = monitorScriptRequest({ cfg: ctx.cfg, session: cfg, sessionDir: resolved.dir, mainDir, monitorDir: store.dir(name), scriptPath: store.scriptPath(name), baseEnv: this.h.baseEnv, home: homedir() })
        recordExec(`monitor:${name}`)
        return (this.h.deps.spawnScript ?? spawnScript)(req)
      },
      config: async (name) => {
        const f = await store.get(name)
        const version = (await store.history(name)).filter((h) => h.kind === 'instructions').length + 1
        return { ...f.config, label: monitorLabel(name, f.config), instructionsVersion: version }
      },
      canInject: (name) => gate.canInject(name),
      inject: (name, text) => {
        gate.markInjected(name)
        void this.h.deliver(ctx, sessionOf(name), `watch:${name}:${Date.now()}`, text, 'reminder')
      },
      event: (name, text, level) =>
        void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: level === 'error' ? 'error' : 'monitor_run', ref: sessionOf(name), text }).catch((e: unknown) => console.error('[monitor] 写入事件失败：', errMsg(e))),
      alert: (name, text) => this.h.reportWatchdog({ slug: ctx.cfg.slug, session: sessionOf(name), label: '监视脚本连续失败', detail: text })
    })
    const migration = this.buildMonitorMigration(ctx, store, runner)
    return new MonitorService({
      migration,
      slug: ctx.cfg.slug,
      store,
      runner,
      events: ctx.events,
      roles: () => ctx.cfg.sessions.map((s) => s.role),
      foreignNames: async () => [...workerDisplayNames(ctx), ...(await ctx.schedulers.list()).map((s) => s.name)],
      sessionName: (role) => this.h.deps.paths.sessionName(ctx.cfg.slug, role),
      createSession: (role, model) => this.h.createMonitorSession(ctx, role, model),
      removeSession: (role) => this.h.removeMonitorSession(ctx, role),
      // 处理要求并入系统提示词（D-82 q4）：改了处理要求后重写该 Monitor 的提示词文件，下一批的新会话读到新版
      refreshPrompt: async (role) => {
        try {
          await writePromptFiles(ctx.dir, [role], this.promptVarsOf(ctx.cfg))
        } catch (e) {
          console.error(`[monitor] 重写 ${role} 的提示词失败：`, errMsg(e))
        }
      }
    })
  }

  /** 已有 Monitor 从自己的 worktree 改到主工作目录（TK-660）。 */
  private buildMonitorMigration(ctx: ProjectContext, store: MonitorStore, runner: MonitorRunner): MonitorWorkdirMigrator {
    const sessionOf = (name: string): string => ctx.sessionNames[name] ?? name
    const configOf = (name: string): SessionConfig | undefined => ctx.cfg.sessions.find((s) => s.role === name)
    const oldDir = (name: string): string => join(ctx.cfg.worktreeRoot, name)
    return new MonitorWorkdirMigrator({
      list: async () => (await store.list()).filter((w) => configOf(w.name)).map((w) => ({ name: w.name, label: monitorLabel(w.name, w.config) })),
      cwdOf: (name) => configOf(name)?.cwd,
      oldDir,
      oldDirEntries: (name) => dirEntries(oldDir(name)),
      script: async (name) => (await store.get(name)).script,
      ensureMainDir: async (name) => {
        const session = { ...(configOf(name) as SessionConfig), cwd: 'integration' as const }
        const git = this.h.gitOps()
        const resolved = await git.resolveSessionCwd(ctx.cfg, session, this.h.worktreeBranchOpts(ctx.cfg.slug))
        await ensureMonitorCwd({ cfg: ctx.cfg, session, resolved, git, setup: this.h.setup, log: (m) => console.warn(m) })
      },
      session: (name) => {
        const rt = ctx.sessions.list().find((r) => r.name === sessionOf(name))
        return { status: rt?.status, cwd: rt?.cwd, pending: ctx.injectors.get(sessionOf(name))?.pending ?? 0 }
      },
      setCwd: (name, cwd) => this.h.setMonitorCwd(ctx, name, cwd),
      restartSession: async (name) => {
        await ctx.sessions.restart(name, { fresh: true })
        const rt = ctx.sessions.list().find((r) => r.name === sessionOf(name))
        if (rt?.status === 'failed') throw new Error(`会话启动失败：${rt.error ?? '原因未知'}`)
      },
      pauseScript: (name) => runner.pause(name),
      resumeScript: (name) => runner.resume(name),
      removeOldDir: async (name) => {
        const [r] = await removeWorktrees(ctx.cfg.repoPath, [oldDir(name)])
        return r?.ok ? undefined : (r?.reason ?? '删除失败')
      },
      tell: async (name, text) => {
        if (!(await store.setWorkdirNote(name, text))) return
        await ctx.issues.report({ text, ref: sessionOf(name), issueKey: `monitor-workdir:${name}`, level: 'warn' })
      },
      log: (name, text) =>
        void ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', ref: sessionOf(name), text }).catch((e: unknown) => console.error('[monitor] 写入事件失败：', errMsg(e)))
    })
  }

  private onBridgeError(ctx: ProjectContext, e: unknown): void {
    const msg = errMsg(e)
    console.error(`[TriageBridge] 向 ${ctx.triageName} 注入消息失败（已保留在队列中，稍后重试）：`, msg)
    if (msg === ctx.lastBridgeError) return
    ctx.lastBridgeError = msg
    // 注入失败已自动排队稍后重试（本机看板 TK-27）：降为 notice，不标红
    ctx.issues
      .report({ text: `向 ${ctx.triageName} 注入消息失败（已保留在队列中，稍后重试）：${msg}`, ref: ctx.triageName, issueKey: 'triage-inject', level: 'warn', autoHandled: '已保留在队列中，稍后重试', action: { type: 'failure', what: 'inject' } })
      .catch((err: unknown) => console.error('[TriageBridge] 写入事件失败：', errMsg(err)))
  }
}
