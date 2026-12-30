/**
 * 跨项目协调者（docs/requirements/coordinator.md）：主进程与界面共用的类型和纯函数。
 * 它不属于任何项目，对所有项目只读。
 */
import type { ModelSlot } from './modelProfiles'

export const COORDINATOR_NAME = '协调者'
/** 缺省与 M 档 worker 用同一个模型 */
export const DEFAULT_COORDINATOR_SLOT: ModelSlot = 'worker-middle'

export type CoordinatorMessageState = 'queued' | 'running' | 'done' | 'failed'

export interface CoordinatorMessage {
  /** 用户消息是 UUID（也是 claude 会话记录里的编号）；回答是 `a:<问题编号>` */
  id: string
  role: 'user' | 'assistant' | 'notice'
  /** markdown 原文 */
  text: string
  /** ISO */
  at: string
  /** 只有用户消息有 */
  state?: CoordinatorMessageState
  /** 没答成的原因 */
  error?: string
  /** app 发起的事情（role = notice）在界面上显示的一行标题 */
  title?: string
  /** 同组的 app 事情只处理最新的一件：还在排队的旧的直接丢掉 */
  group?: string
  /** 回答 app 发起的事情时给用户的留言：没看过 */
  unread?: boolean
  /** 这条留言在等用户答复 */
  needsReply?: boolean
}

/** dormant = 没有进程，收到消息才启动 */
export type CoordinatorStatus = 'dormant' | 'idle' | 'busy' | 'awaiting-network'

export interface CoordinatorView {
  messages: CoordinatorMessage[]
  status: CoordinatorStatus
  /** 正在做什么，如「正在查任务…」 */
  activity: string | null
}

export type CoordinatorPush = { t: 'view'; view: CoordinatorView } | { t: 'text'; id: string; text: string } | { t: 'memory' } /** 点开了某个项目的编号：那个窗口要让详情露出来 */ | { t: 'opened'; slug: string }

export const answerIdOf = (questionId: string): string => `a:${questionId}`

const TOOL_STATUS: Record<string, string> = {
  project_list: '正在查各项目…',
  waiting_list: '正在查有什么在等你…',
  task_list: '正在查任务…',
  task_get: '正在读任务…',
  discussion_list: '正在查讨论…',
  discussion_get: '正在读讨论…',
  session_list: '正在查会话状态…',
  scheduler_list: '正在查计划任务…',
  resource_list: '正在查资源…',
  quota_get: '正在查额度…',
  request_send: '正在向 Architect 提请求…',
  request_list: '正在查请求…',
  ask_user: '正在给你留言…',
  grant_list: '正在查资源申请…',
  grant_answer: '正在答复资源申请…'
}

export function coordinatorToolStatus(name: string): string {
  const short = name.replace(/^mcp__flagship__/, '')
  return TOOL_STATUS[short] ?? (short.startsWith('memory_') ? '正在看 memory…' : '正在查询…')
}

/** 回答里的引用：`项目标识/编号`，如 `demo/TK-3` */
const REF_RE = /(?<![\w/-])([a-z0-9][a-z0-9-]*)\/((?:TK|D|P|S)-\d+)(?![\w-])/g

export interface CoordinatorRef {
  start: number
  end: number
  slug: string
  ref: string
}

/** 找出文字里指向已知项目的引用。 */
export function findCoordinatorRefs(text: string, slugs: ReadonlySet<string>): CoordinatorRef[] {
  return [...text.matchAll(REF_RE)].filter((m) => slugs.has(m[1])).map((m) => ({ start: m.index, end: m.index + m[0].length, slug: m[1], ref: m[2] }))
}
