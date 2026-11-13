import type {
  Discussion,
  DiscussionStatus,
  FlagshipEvent,
  ProjectConfig,
  SessionConfig,
  SessionRuntime,
  Task
} from './types'

export interface CreateProjectOptions {
  /** 主工作分支不存在且用户已确认时，从该分支创建。 */
  createMainBranchFrom?: string
}
export type CreateProjectResult = { ok: true } | { ok: false; code?: string; branch?: string; message: string }

export type SessionAction = 'start' | 'stop' | 'restart'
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
  /** 主进程当前激活的项目；未打开任何项目时为 null。 */
  getCurrentProject(): Promise<ProjectConfig | null>
  onSessions(cb: (sessions: SessionRuntime[]) => void): Unsubscribe
  onEvent(cb: (event: FlagshipEvent) => void): Unsubscribe
  onPtyData(cb: (name: string, chunk: string) => void): Unsubscribe
  onBoardChanged(cb: () => void): Unsubscribe
  onAppError(cb: (message: string) => void): Unsubscribe
  /** openProject/createProject 激活项目后推送。 */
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
  getCurrentProject: 'flagship:getCurrentProject'
} as const

/** 推送通道（main → renderer）。 */
export const IPC_PUSH = {
  sessions: 'flagship:push:sessions',
  event: 'flagship:push:event',
  ptyData: 'flagship:push:ptyData',
  boardChanged: 'flagship:push:boardChanged',
  appError: 'flagship:push:appError',
  projectChanged: 'flagship:push:projectChanged'
} as const
