import type { FlagshipEvent } from '../shared/types'
import { STUCK_USER_LABEL, WATCHDOG_PREFIX } from './watchdog'
import { AGENT_CONFIRM_PREFIX, AGENT_NOTIFY_REF_PREFIX } from '../shared/agentControl'

/** 一条待发的系统通知。ref 是点击后在详情抽屉打开的对象：讨论 D-n、任务 TK-n 或 `session:<会话名>`。 */
export interface NotificationCandidate {
  /** 去重键：同一对象的同类通知 1 分钟内只发一次 */
  key: string
  title: string
  body: string
  ref: string
}

const USER_ACTOR = 'user'
/** 与 setupEventText('主工作目录', …) 的开头一致 */
const INTEGRATION_SETUP_FAILED = 'worktree 初始化失败（主工作目录）'
/** 改名前（集成目录）写入的旧事件文字，兼容仍在事件日志里的记录 */
const LEGACY_INTEGRATION_SETUP_FAILED = 'worktree 初始化失败（集成目录）'

/**
 * 事件 → 通知（同步可判定的三类）：讨论变为 needs-user、合并被驳回（冲突或检查失败）、会话失败 / 环境自检不一致。
 * 用户自己的操作不通知；讨论创建时是否 needs-user 事件里没有，由调用方查看板后用 {@link needsUserCandidate}。
 */
export function classifyEvent(e: FlagshipEvent, projectName: string, sessionNames: ReadonlySet<string>): NotificationCandidate | undefined {
  if (e.actor === USER_ACTOR) return undefined
  switch (e.kind) {
    case 'discussion_status': {
      if (!e.ref || !/状态变为 needs-user\b/.test(e.text)) return undefined
      return needsUserCandidate(e.ref, projectName, e.text)
    }
    case 'merge_result': {
      if (!e.ref || !e.text.includes('被驳回')) return undefined
      return { key: `merge:${e.ref}`, title: `${projectName}：合并失败`, body: e.text, ref: e.ref }
    }
    case 'agent_request': {
      // agent 操控（TK-356）：等用户确认的请求（免确认执行的不通知）；点击打开项目窗口，弹窗自动出现
      if (!e.ref || !e.text.startsWith(AGENT_CONFIRM_PREFIX)) return undefined
      return { key: `agent:${e.ref}`, title: `${projectName}：agent 请求确认（${e.ref}）`, body: e.text.slice(AGENT_CONFIRM_PREFIX.length), ref: `${AGENT_NOTIFY_REF_PREFIX}${e.ref}` }
    }
    case 'session_env_mismatch':
      return e.ref ? sessionCandidate(e.ref, projectName, `环境自检不一致：${e.text}`) : undefined
    case 'session_status': {
      if (!e.ref || !/→ failed$/.test(e.text.trim())) return undefined
      return sessionCandidate(e.ref, projectName, e.text)
    }
    case 'notice': {
      // 巡检告警降级后（本机看板 TK-27）：warn 级的仍发系统通知（照旧），info 级（任务一致性提示、重复报告）不打扰
      if (e.level !== 'warn') return undefined
      // fallthrough：与 error 的巡检告警同一套处理
    }
    case 'error': {
      // 巡检告警（watchdog）：`巡检：<标签>：<详情>`，ref 是出问题的会话（项目级问题挂在 triage 名下）。
      if (e.text.startsWith(WATCHDOG_PREFIX) && e.ref) {
        const [label, ...rest] = e.text.slice(WATCHDOG_PREFIX.length).split('：')
        return { key: `watchdog:${e.ref}:${label}`, // 「长时间卡住」详情里已写显示名，标题不再带内部会话名（TK-537）
        title: label === STUCK_USER_LABEL ? `${projectName}：${label}` : `${projectName}：${label}（${e.ref}）`, body: rest.join('：'), ref: `session:${e.ref}` }
      }
      // 主工作目录初始化失败（TK-607）：不挂在某个会话上，点击只打开项目（原因在项目设置里看）
      if (e.text.startsWith(INTEGRATION_SETUP_FAILED) || e.text.startsWith(LEGACY_INTEGRATION_SETUP_FAILED)) return { key: 'integration-setup', title: `${projectName}：主工作目录初始化失败`, body: e.text, ref: '' }
      // 会话启动失败（状态直接置为 failed，不一定有 session_status 事件）。
      if (!e.ref || !sessionNames.has(e.ref) || !(e.text.includes('启动失败') || e.text.includes('初始化失败'))) return undefined
      return sessionCandidate(e.ref, projectName, e.text)
    }
    default:
      return undefined
  }
}

export function needsUserCandidate(discussionId: string, projectName: string, detail: string): NotificationCandidate {
  return { key: `discussion:${discussionId}`, title: `${projectName}：${discussionId} 等你回复`, body: detail, ref: discussionId }
}

function sessionCandidate(session: string, projectName: string, detail: string): NotificationCandidate {
  // 同一会话的 failed 状态与启动失败错误会连续出现，共用一个去重键。
  return { key: `session:${session}`, title: `${projectName}：会话异常（${session}）`, body: detail, ref: `session:${session}` }
}

export const DEDUPE_MS = 60_000

export interface NotifierDeps {
  /** settings.notifications（默认 true） */
  enabled: boolean
  /** 真正发出系统通知；点击回调由调用方接到"聚焦项目窗口并打开详情" */
  show: (n: { title: string; body: string; slug: string; ref: string }) => void
  /** app 窗口处于前台且显示该项目时不发 */
  isForeground: (slug: string) => boolean
  now?: () => number
  dedupeMs?: number
}

/** 去重与前台抑制；返回是否实际发出。 */
export class Notifier {
  private readonly last = new Map<string, number>()

  constructor(private readonly deps: NotifierDeps) {}

  notify(slug: string, c: NotificationCandidate): boolean {
    if (!this.deps.enabled) return false
    if (this.deps.isForeground(slug)) return false
    const now = (this.deps.now ?? Date.now)()
    const key = `${slug}:${c.key}`
    const prev = this.last.get(key)
    if (prev !== undefined && now - prev < (this.deps.dedupeMs ?? DEDUPE_MS)) return false
    this.last.set(key, now)
    // 只保留还在去重窗口内的记录，避免长期运行时无限增长。
    for (const [k, t] of this.last) if (now - t >= (this.deps.dedupeMs ?? DEDUPE_MS)) this.last.delete(k)
    this.deps.show({ title: c.title, body: c.body, slug, ref: c.ref })
    return true
  }
}
