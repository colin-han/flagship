import type {
  Discussion,
  DiscussionStatus,
  FlagshipEvent,
  ProjectConfig,
  SessionConfig,
  SessionRuntime,
  Task
} from './types'

/** app 自身有新版本：主工作分支领先构建提交 behind 个提交。 */
export interface UpdateStatus {
  behind: number
  branch: string
}

export type InstallOutcome =
  | { status: 'cancelled' }
  | { status: 'done'; logFile: string }
  | { status: 'failed'; error: string; logFile?: string }

export type SessionAction = 'start' | 'stop' | 'restart'
export type Unsubscribe = () => void

/** renderer → main 的全部能力；preload 以 `window.flagship` 暴露。 */
export interface FlagshipApi {
  listProjects(): Promise<ProjectConfig[]>
  createProject(cfg: ProjectConfig): Promise<void>
  openProject(slug: string): Promise<void>
  getSessions(): Promise<SessionRuntime[]>
  sessionAction(role: string, action: SessionAction): Promise<void>
  ptySnapshot(name: string): Promise<string>
  ptyWrite(name: string, data: string): Promise<void>
  ptyResize(name: string, cols: number, rows: number): Promise<void>
  listEvents(afterSeq?: number): Promise<FlagshipEvent[]>
  listDiscussions(): Promise<Discussion[]>
  listTasks(): Promise<Task[]>
  replyDiscussion(id: string, body: string, status?: DiscussionStatus): Promise<void>
  setDiscussionStatus(id: string, status: DiscussionStatus): Promise<void>
  sendUserInput(text: string): Promise<void>
  pickDirectory(): Promise<string | undefined>
  defaultSessions(): Promise<SessionConfig[]>
  defaultWorktreeRoot(repo: string): Promise<string>
  /** 不属于某个项目事件流的应用级错误（如启动时打开上次项目失败）；先取已有的，再订阅新增。 */
  listAppErrors(): Promise<string[]>
  /** 本窗口打开的项目（每个窗口至多一个项目）；本窗口尚未打开项目时为 null。 */
  getCurrentProject(): Promise<ProjectConfig | null>
  /** 新增 worker：分配下一个 worker-N，写配置、创建 worktree、启动会话。 */
  addWorker(input: { model: string; envProfile: string; name?: string; taskFilter?: string }): Promise<{ role: string }>
  /** 修改会话的模型 / env profile；running 为 true 表示会话正在运行，需重启后生效。 */
  updateSession(role: string, patch: { model?: string; envProfile?: string; taskFilter?: string }): Promise<{ running: boolean }>
  /** 删除 worker-N（有未完成任务时拒绝）；worktree 与分支保留，返回 worktree 路径。 */
  removeWorker(role: string): Promise<{ worktree: string }>
  /** 逐个重启本项目全部会话。 */
  restartAllSessions(): Promise<void>
  listEnvProfiles(): Promise<string[]>
  /** 本窗口是 app 自身项目且主工作分支有新提交时的更新状态；否则为 null。 */
  getUpdateStatus(): Promise<UpdateStatus | null>
  /** 弹窗确认后运行安装脚本；取消返回 cancelled。 */
  installUpdate(): Promise<InstallOutcome>
  /** 重启 app（安装完成后使新版本生效）。 */
  relaunchApp(): Promise<void>
  /** 通知点击新建窗口后暂存的详情引用（讨论 D-n、任务 TK-n、`session:<名>`）；取走即清除。 */
  getPendingDetail(): Promise<string | null>
  /** 通知点击：在已打开的项目窗口里打开详情。 */
  onOpenDetail(cb: (ref: string) => void): Unsubscribe
  onUpdateStatus(cb: (status: UpdateStatus | null) => void): Unsubscribe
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
  ptyResize: 'flagship:ptyResize',
  listEvents: 'flagship:listEvents',
  listDiscussions: 'flagship:listDiscussions',
  listTasks: 'flagship:listTasks',
  replyDiscussion: 'flagship:replyDiscussion',
  setDiscussionStatus: 'flagship:setDiscussionStatus',
  sendUserInput: 'flagship:sendUserInput',
  pickDirectory: 'flagship:pickDirectory',
  defaultSessions: 'flagship:defaultSessions',
  defaultWorktreeRoot: 'flagship:defaultWorktreeRoot',
  listAppErrors: 'flagship:listAppErrors',
  getCurrentProject: 'flagship:getCurrentProject',
  addWorker: 'flagship:addWorker',
  updateSession: 'flagship:updateSession',
  removeWorker: 'flagship:removeWorker',
  restartAllSessions: 'flagship:restartAllSessions',
  listEnvProfiles: 'flagship:listEnvProfiles',
  getUpdateStatus: 'flagship:getUpdateStatus',
  installUpdate: 'flagship:installUpdate',
  relaunchApp: 'flagship:relaunchApp',
  getPendingDetail: 'flagship:getPendingDetail'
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
  openDetail: 'flagship:push:openDetail'
} as const
