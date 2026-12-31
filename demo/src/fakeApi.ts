/**
 * 演示用的 FlagshipApi：读取类方法返回剧本推算出的数据，写操作不产生效果、不报错。
 *
 * 类型保证：凡是有返回值的方法都必须在下面给出（缺了 typecheck 会报错），返回类型正确的值或空值；
 * 没有返回值的方法（写操作）与 on* 订阅由 Proxy 统一兜底。演示没用到、又被调用到的方法会在控制台记一条。
 */
import { phaseSummaryStats, type DiscussionReads, type Phase } from '@flagship/board-core'
import { EMPTY_LOGIN_VIEW } from '@shared/login'
import type { CliInstallState } from '@shared/externalMessages'
import type { FlagshipApi } from '@shared/ipc'
import { entryBody, panelEvents } from '@shared/timeline'
import type { Scheduler } from '@shared/types'
import type { MonitorView } from '@shared/monitor'
import { EMPTY_SETTINGS } from './emptySettings'
import type { DemoFrame, DemoWorld } from './state'
import { demoEntries, demoPage } from './timeline'

type Returned<K extends keyof FlagshipApi> = FlagshipApi[K] extends (...args: never[]) => infer R ? R : never
/** 没有返回值的写操作与 on* 订阅。 */
type Silent = { [K in keyof FlagshipApi]: K extends `on${Capitalize<string>}` ? K : [Returned<K>] extends [Promise<void>] ? K : [Returned<K>] extends [void] ? K : never }[keyof FlagshipApi]
type Answered = Omit<FlagshipApi, Silent>

/** 演示会用到的方法：调用时不记日志。 */
const EXPECTED = new Set<string>([
  'listProjects', 'getCurrentProject', 'getSessions', 'panelEvents', 'timelinePage', 'listDiscussions', 'discussionReads', 'listTasks', 'listPhases', 'listSchedulers', 'listMonitors', 'getSettings', 'getDispatchWaits',
  'listStartedProjects', 'listBackgroundProjects', 'listAppErrors', 'getSystemLoad', 'getLoginState', 'getSleepGuard', 'getRestartGate', 'getAppLocation', 'getSigningStatus', 'getUpdateStatus', 'getReleaseStatus',
  'getLoadingState', 'getPendingDetail', 'welcomeShouldShow', 'appMergeView', 'branchPushView', 'checkSetupView', 'appMergeLog', 'fullTestView', 'fullTestLog', 'verifyLog', 'taskVerify', 'verifyScore', 'researchView', 'resourceSnapshot', 'resourcePendingList', 'externalSnapshot', 'listArchiveRequests', 'takeArchiveConfirm', 'networkState', 'agentRequestList', 'setupAssistantStart',
  'setupAssistantCheckTrust', 'defaultWorktreeRoot', 'listRepoBranches', 'readSetupChat', 'getPhaseStats', 'getTaskChanges', 'getGitSnapshot', 'discussionQuestionHistory', 'setIntervention', 'reportRestartBlocked',
  'getMemory', 'readClaudeMemory', 'readAttachment', 'discussionMarkRead', 'setupAssistantStop', 'userTyping', 'fileRefsCheck', 'integrationDirInfo', 'listSkills', 'searchRecordRecent'
])

export interface FakeApi {
  api: FlagshipApi
  /** 换成另一拍的数据 */
  load(frame: DemoFrame): void
  /** 累计调用次数：播放器据此判断界面是否已经装载完 */
  calls(): number
}

/** 需要用户回复、且当前没打开着的讨论算未读，其余已读。 */
export function readsOf(frame: DemoFrame): DiscussionReads {
  return Object.fromEntries(frame.world.discussions.filter((d) => d.status !== 'needs-user' || frame.ui.detail === d.id).map((d) => [d.id, Number.MAX_SAFE_INTEGER]))
}

export function createFakeApi(log: (message: string) => void = (m) => console.info(m)): FakeApi {
  let frame: DemoFrame | null = null
  let calls = 0
  const world = (): DemoWorld => {
    if (!frame) throw new Error('演示数据还没有装载')
    return frame.world
  }
  const project = (): NonNullable<DemoWorld['project']> => {
    const p = world().project
    if (!p) throw new Error('没有打开的项目')
    return p
  }
  const phase = (id: string): Phase => {
    const p = world().phases.find((x) => x.id === id)
    if (!p) throw new Error(`没有阶段 ${id}`)
    return p
  }
  /** 演示里没有这类对象，或结果无从给出：一直等待，既不生效也不报错 */
  const idle = <T>(): Promise<T> => new Promise<T>(() => undefined)
  const closed = { ok: false, cancelled: true } as const
  const empty = async (): Promise<never[]> => []
  const memory = { content: '', version: '0' }
  const noIcon = async (): Promise<{ ok: false; reason: string }> => ({ ok: false, reason: '演示中没有图标文件' })
  const settings = async (): Promise<typeof EMPTY_SETTINGS> => EMPTY_SETTINGS
  const network = async (): Promise<{ watching: false; confirmed: Record<string, never>; pending: never[] }> => ({ watching: false, confirmed: {}, pending: [] })

  const cli = async (): Promise<CliInstallState> => ({ state: 'absent', linkPath: '~/.local/bin/flagship', cliPath: '/Applications/Flagship.app/Contents/Resources/bin/flagship', inPath: true })
  const answers: Answered = {
    // ── 剧本数据 ──
    listProjects: async () => (world().project ? [project()] : []),
    getCurrentProject: async () => world().project,
    getSessions: async () => world().sessions,
    panelEvents: async () => panelEvents(world().events),
    timelinePage: async (req) => demoPage(world(), req),
    timelineGroup: async () => demoPage(world(), {}),
    timelineUpdate: async () => ({ entries: [], counts: {}, upTo: 0 }),
    timelineSearch: async (_where, query) => demoEntries(world()).filter((e) => entryBody(e).toLowerCase().includes(query.trim().toLowerCase())).map((e) => e.seq),
    timelineUnread: async () => ({ count: 0 }),
    timelineActors: async () => [...new Set(world().events.map((e) => e.actor))],
    listDiscussions: async () => world().discussions,
    discussionReads: async () => (frame ? readsOf(frame) : {}),
    listTasks: async () => world().tasks,
    listPhases: async () => world().phases,
    getPhaseStats: async (id) => phaseSummaryStats(id, world().tasks),
    listStartedProjects: async () => (world().project ? [project().slug] : []),
    setupAssistantStart: async () => ({ id: 'demo', sessionName: 'demo', draft: world().setup.draft, chat: world().setup.chat }),
    setupAssistantApply: async () => world().setup.draft,
    setupAssistantCheckTrust: async () => ({ trusted: true }),
    setupAssistantCreate: async () => ({ ok: true }),
    defaultWorktreeRoot: async (slug) => `~/.flagship/worktrees/${slug}`,
    integrationDirInfo: async () => ({ slug: project().slug, dir: project().repoPath, branch: project().mainBranch, exists: true, repoPath: project().repoPath }),
    listRepoBranches: async () => (world().setup.draft.settings.mainBranch ? [world().setup.draft.settings.mainBranch] : []),
    getGitSnapshot: async () => ({ at: Date.now(), mainBranch: project().mainBranch, remote: { ahead: 0, behind: 0, noRemote: true }, sessions: [] }),

    resourcePendingList: async () => world().resources.pending,
    appMergeView: async () => null,
    branchPushView: async () => null,
    checkSetupView: async () => null,
    repoSubRepos: async () => [],
    subRepoAddCheck: async () => ({ ok: false, reason: '演示里不能添加' }),
    repoBranchCheck: async (req) => ({ state: 'use-local', branch: req.branch, remotes: [] }),
    subReposView: async () => ({ repos: [], added: [] }),
    subReposRescan: async () => ({ added: [], gone: [] }),
    taskSubRepos: async () => [],
    researchView: async () => null,
    appMergeLog: async () => null,
    fullTestView: async () => null,
    fullTestLog: async () => null,
    verifyLog: async () => null,
    taskVerify: async () => ({}),
    verifyScore: async () => ({ days: 30, tasks: 0, testMs: 0, caught: 0, missed: 0, misses: [], changes: [] }),
    resourceSnapshot: async () => world().resources.snapshot,
    externalSnapshot: async () => ({ sources: [], pending: [] }),
    coordinatorView: async () => ({ messages: [], status: 'dormant', activity: null }),
    coordinatorMemory: async () => memory,
    coordinatorSaveMemory: idle,
    getMemory: async (role) => world().memories[role] ?? memory,
    readAttachment: async (path) => {
      const data = world().attachments[path.replace(/^attachments\//, '')]
      if (!data) throw new Error(`剧本里没有附图 ${path}`)
      return data
    },

    // ── 固定的空状态 ──
    cliState: cli,
    cliInstall: cli,
    cliUninstall: cli,
    listBackgroundProjects: empty,
    listAppErrors: empty,
    listSchedulers: empty,
    listMonitors: empty,
    listArchiveRequests: empty,
    agentRequestList: empty,
    agentGrantList: empty,
    crossProjectThreads: empty,
    listIconCandidates: empty,
    listSkills: empty,
    listUnreleased: empty,
    listModelProviders: async () => ['claude-official'],
    listCoserProfiles: empty,
    searchRecent: empty,
    discussionQuestionHistory: empty,
    defaultSessions: async () => world().project?.sessions ?? [],
    getDispatchWaits: async () => ({}),
    getSettings: settings,
    getSystemLoad: async () => null,
    getLoginState: async () => EMPTY_LOGIN_VIEW,
    getSleepGuard: async () => ({ active: false, count: 0, onBattery: false }),
    getRestartGate: async () => ({ gate: { kind: 'idle' } }),
    getAppLocation: async () => ({ official: true }),
    getSigningStatus: async () => ({ kind: 'identity', dismissed: true }),
    getUpdateStatus: async () => ({ phase: 'idle' }),
    getReleaseStatus: async () => ({ phase: 'idle' }),
    getLoadingState: async () => null,
    getPendingDetail: async () => null,
    welcomeShouldShow: async () => false,
    takeArchiveConfirm: async () => null,
    networkState: network,
    readSetupChat: async () => null,
    getTaskChanges: async () => null,
    archiveInfo: async () => null,
    deletePreview: async () => [],
    discussionTopicInfo: async () => null,
    discussionTopicHtml: async () => null,
    discussionRepoVersion: async () => null,
    discussionTextTopic: async () => null,
    reviewView: idle,
    reviewAction: idle,
    filePreview: async () => null,
    fileRefsCheck: async () => ({}),
    repoFileSearch: async () => ({ files: [] }),
    repoTree: async () => ({ files: [], truncated: false }),
    repoSubTree: async () => ({ files: [], truncated: false }),
    fileTreeList: async (dirs) => dirs.map((dir) => ({ dir, entries: [] })),
    fileTreeStatus: async () => ({ repos: [], changes: [], errors: [] }),
    search: async (_query, tab) => ({ tab, idMode: false, groups: [] }),
    ptySnapshot: async () => undefined,
    readClaudeMemory: async () => ({ dir: '', files: [] }),
    projectIconData: noIcon,
    previewIconFile: noIcon,
    getExecStats: async () => ({ since: Date.now(), elapsedMs: 0, total: 0, bySource: [] }),
    listOpenProjects: async () => ({ current: { slug: project().slug, name: project().name }, others: [] }),
    projectPreflight: empty,

    // ── 写操作：原样返回当前数据，不改变任何东西 ──
    createProject: async () => ({ ok: true }),
    stopProjectAndClose: async () => closed,
    setProjectArchived: async () => closed,
    deleteProject: async () => closed,
    archiveProject: async () => ({ cancelled: true }),
    archiveRequestConfirm: async () => ({ cancelled: true }),
    updateSettings: settings,
    updateProjectSettings: async () => project(),
    projectApplyFixes: empty,
    pickDirectory: async () => undefined,
    resolvePathInput: async (input) => ({ ok: true, path: input.trim() }),
    pickIconFile: async () => undefined,
    pathForFile: () => '',
    saveAttachment: async (_data, mime) => ({ path: '', mime }),
    saveMemory: async () => ({ ok: true, memory }),
    discussionBind: async () => '',
    sendToFiles: empty,
    sendToFilePreview: async () => '',
    createPhase: idle,
    updatePhase: async (id) => phase(id),
    startPhase: async (id) => phase(id),
    addWorker: idle,
    updateSession: async () => ({ running: false }),
    removeWorker: idle,
    quotaResume: async () => false,
    rerunWorktreeSetup: async () => ({ ok: true }),
    restartSessions: async () => ({ restarted: [], skippedBusy: [], failed: [] }),
    killCommand: async () => ({ ok: true }),
    dismissSigningNotice: async () => ({ kind: 'identity', dismissed: true }),
    startRelease: async () => ({ status: 'cancelled' }),
    migrateProfileRefsToDefault: empty,
    networkConfirm: network,

    // ── 演示里到达不了的页面：保持等待 ──
    installUpdate: idle,
    getOverview: idle,
    overviewJump: idle,
    archivePreview: idle,
    unarchiveProject: idle,
    restoreAndOpenProject: idle,
    archiveRequestStart: idle,
    archivePlanView: idle,
    readRepoProjectSettings: idle,
    compareRepoProjectSettings: idle,
    saveRepoProjectSettings: idle,
    applyRepoProjectSettings: idle,
    trustTerminalStart: idle,
    costSummary: idle,
    costByTask: idle,
    costTimeline: idle,
    costRealtime: idle,
    getRunStats: idle,
    compareGitBranches: idle,
    getMonitor: idle,
    approveMonitor: idle<MonitorView>,
    revertMonitor: idle<MonitorView>,
    restartMonitor: idle<MonitorView>,
    createMonitor: idle<MonitorView>,
    updateMonitor: idle<MonitorView>,
    readMonitorHistory: idle,
    getScheduler: idle<Scheduler>,
    setSchedulerEnabled: idle<Scheduler>,
    runSchedulerNow: idle,
    renameScheduler: idle<Scheduler>,
    updateScheduler: idle<Scheduler>,
    archiveScheduler: idle<Scheduler>,
    importCoserProfile: idle,
    testProfileConnection: idle,
    startTaskNow: idle,
    resourceDecide: idle,
    resourceCancel: idle,
    resourceUpdateDef: idle,
    resourcePreviewAlways: async () => ({ head: null, suspended: 0 }),
    mutexCreate: idle,
    mutexUpdate: idle,
    mutexTestCheck: idle,
    conditionCreate: idle,
    conditionUpdate: idle,
    conditionTest: idle,
    agentRequestDecide: idle,
    integrationDirtyView: idle,
    integrationQuarantine: idle,
    integrationRestore: idle,
    integrationSetupView: async () => ({ dir: '/repo/integration', exists: false, isRepoDir: false, state: 'none' }),
    rerunIntegrationSetup: async () => ({ ok: true })
  }

  const cache = new Map<string, unknown>()
  const api = new Proxy(answers as FlagshipApi, {
    get(target, key) {
      if (typeof key !== 'string') return undefined
      const cached = cache.get(key)
      if (cached) return cached
      const known: unknown = Reflect.get(target, key)
      const isSubscription = /^on[A-Z]/.test(key)
      const fn = (...args: unknown[]): unknown => {
        calls++
        if (isSubscription) return () => undefined
        if (!EXPECTED.has(key)) log(`[demo] 剧本没有用到的接口 ${key}：不产生效果`)
        return typeof known === 'function' ? (known as (...a: unknown[]) => unknown)(...args) : Promise.resolve(undefined)
      }
      cache.set(key, fn)
      return fn
    }
  })
  return { api, load: (f) => void (frame = f), calls: () => calls }
}
