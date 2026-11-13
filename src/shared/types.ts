export type CwdKind = 'repo' | 'worktree' | 'integration'
export interface SessionConfig {
  /** 角色名，同时是会话名的后缀（`<slug>-<role>`）；worker 可自定义，如 ui-worker */
  role: string
  model: string
  cwd: CwdKind
  envProfile: string
  /** 'worker'：干活的会话。缺省时 `worker-N` 推断为 worker（兼容旧配置） */
  kind?: 'worker'
  /** worker 取任务的过滤说明（markdown）；空 / 缺省 = 通用 worker */
  taskFilter?: string
}
/** 创建 worktree 后在其目录中执行的钩子脚本。 */
export interface WorktreeSetup {
  /** 相对仓库根目录或绝对路径，如 `./scripts/bootstrap.sh`；用 `bash -lc` 在新 worktree 中执行 */
  command: string
  /** 超时秒数，默认 900 */
  timeoutSec?: number
}
export type ExtraPrompts = { common?: string; worker?: string } & Record<string, string | undefined>
export interface ProjectConfig {
  slug: string
  name: string
  repoPath: string
  mainBranch: string
  goal: string
  worktreeRoot: string
  /** 创建 worktree 后的钩子脚本（选填） */
  worktreeSetup?: WorktreeSetup
  /** 项目级附加提示词（markdown）：common 给所有会话，worker 给所有 worker，其余键按角色名 */
  extraPrompts?: ExtraPrompts
  sessions: SessionConfig[]
}
export interface EnvProfile {
  name: string
  set: Record<string, string>
  clear: string[]
}

export type DiscussionStatus = 'needs-user' | 'discussing' | 'settled'
export interface Discussion {
  id: string
  title: string
  status: DiscussionStatus
  createdBy: string
  subscribers: string[]
  linkedDocs: string[]
  createdAt: string
  updatedAt: string
  body: string // 问题陈述 + "## 讨论记录" 及其下全部条目
}
export type TaskStatus =
  | 'todo'
  | 'claimed'
  | 'in_progress'
  | 'review'
  | 'rejected'
  | 'merged'
  | 'done'
  | 'cancelled'
export type RejectionReason = 'conflict' | 'checks_failed' | 'other'
export interface Rejection {
  reason: RejectionReason
  at: string
  conflicts?: string[]
  note?: string
  /** 失败命令的输出尾部（reason=checks_failed） */
  checkOutput?: string
}
export type Priority = 'P0' | 'P1' | 'P2'
export interface Task {
  id: string
  title: string
  status: TaskStatus
  priority: Priority
  createdBy: string
  assignee?: string
  /** 指定执行者（会话名）：指定后只有它能认领 */
  worker?: string
  branch?: string
  conflicts?: string[]
  /** 曾进入过 review（提交过合并请求）：此后不能直接标为 done */
  reviewed?: boolean
  /** 最近一次合并被打回的结构化原因 */
  lastRejection?: Rejection
  /** reviewer 合并通过时附的（非阻塞）需求一致性意见 */
  reviewNote?: string
  createdAt: string
  updatedAt: string
  body: string
}
export type EventKind =
  | 'user_input'
  | 'routed'
  | 'post_to_user'
  | 'message_to_user'
  | 'question_to_user'
  | 'input_resent'
  | 'task_review'
  | 'worktree_setup'
  | 'memory_updated'
  | 'discussion_created'
  | 'discussion_replied'
  | 'discussion_status'
  | 'task_created'
  | 'task_updated'
  | 'merge_requested'
  | 'merge_result'
  | 'session_started'
  | 'session_status'
  | 'session_env_mismatch'
  | 'release'
  | 'error'
export interface FlagshipEvent {
  seq: number
  ts: string
  actor: string
  kind: EventKind
  ref?: string
  /** routed 事件：被转发的那条 user_input 的 seq（输入 id） */
  inputSeq?: number
  /** user_input 事件：用户用 @ 指名的会话名（app 解析，triage 原样转发给它们） */
  mentions?: string[]
  text: string
}

export type SessionStatus = 'busy' | 'idle' | 'waiting' | 'offline' | 'starting' | 'failed'
export interface SessionRuntime {
  name: string
  role: string
  model: string
  cwd: string
  bgId?: string
  sessionId?: string
  status: SessionStatus
  envOk?: boolean
  error?: string
  /** worktree 初始化钩子失败的原因；成功或重跑成功后清除 */
  setupError?: string
  /** 巡检（watchdog）发现的异常原因：卡住 / 意外离线 / 集成目录不干净 / MCP 异常；问题消失后清除 */
  alert?: string
}
export interface AgentListEntry {
  // `claude agents --json` 一行
  id: string
  sessionId: string
  name?: string
  cwd: string
  kind: string
  pid?: number
  status?: string
  state?: string
}
