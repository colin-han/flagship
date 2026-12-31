/**
 * agent 操控 Flagship（D-67 / TK-356）：写入类 MCP 调用先生成待确认请求 C-n，由用户在界面上允许后 app 执行。
 * 详见 docs/requirements/agent-control.md。
 */
import { FLAGSHIP_EVENT } from './messagePrefix'

/** 风险级别：R1 本项目、可逆（可 30 分钟免确认）；R2 高风险（始终逐次确认） */
export type AgentLevel = 'R1' | 'R2'

/**
 * 请求状态：
 * - pending：等用户确认；
 * - approved：已允许并执行成功；
 * - rejected：用户拒绝；
 * - stale：执行前发现目标已变化（当前值与「改前」不同），作废；
 * - expired：30 分钟没有处理，作废；
 * - failed：执行出错（已回滚能回滚的部分）。
 */
export type AgentRequestStatus = 'pending' | 'approved' | 'rejected' | 'stale' | 'expired' | 'failed'

export const AGENT_REQUEST_STATUS_LABEL: Record<AgentRequestStatus, string> = {
  pending: '待确认',
  approved: '已允许并执行',
  rejected: '已拒绝',
  stale: '已作废（目标已变化）',
  expired: '已作废（超时）',
  failed: '执行失败'
}

/** 时间线上「等用户确认」的请求事件的文本前缀（系统通知据此只提醒需要确认的请求） */
export const AGENT_CONFIRM_PREFIX = '请求确认 '
/** 系统通知点击后的引用前缀：打开项目窗口即可（确认弹窗自动出现），不打开详情 */
export const AGENT_NOTIFY_REF_PREFIX = 'agent:'

/** 待确认请求的有效期（§4：30 分钟没有处理即作废） */
export const AGENT_REQUEST_TTL_MS = 30 * 60_000
/** R1 免确认授权的有效期（§5） */
export const AGENT_GRANT_TTL_MS = 30 * 60_000

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** 一项改动：某个对象的某个字段，改前 → 改后（执行前核对改前值，失败时写回改前值回滚） */
export interface AgentOp {
  /** 对象标识（工具内部用，如会话的角色名） */
  target: string
  /** 对象的显示名（弹窗用，如 `W-2（W-M-1）`） */
  targetLabel: string
  field: string
  fieldLabel: string
  before: JsonValue
  after: JsonValue
  /** 密钥类字段：界面只显示变量名，不显示值 */
  secret?: boolean
  /** 工具执行时用的完整数据（非密钥；界面不显示，如新建项目的完整配置）。密钥值绝不放这里 */
  payload?: JsonValue
  /** 需要用户特别留意的改动（如 Model Provider 的 base URL 变更）：弹窗里红色醒目标出 */
  warn?: boolean
}

export interface AgentRequest {
  /** `C-n`，项目内自增 */
  id: string
  seq: number
  /** 调用者会话名 */
  caller: string
  /** 调用者显示：`W-0（Architect）` */
  callerLabel: string
  tool: string
  level: AgentLevel
  /** 目标项目 slug 与名字 */
  project: string
  projectName: string
  ops: AgentOp[]
  /** 调用者给的理由（必填） */
  reason: string
  /** 给用户看的一两句说明：命令看不懂也知道要做什么（改检查命令时必填） */
  summary?: string
  /** 用户允许后还没有全部生效，正在试跑：说明这一点 */
  held?: string
  status: AgentRequestStatus
  /** ISO 时间 */
  createdAt: string
  expiresAt: string
  decidedAt?: string
  /** 谁做的决定：user = 用户；grant = 沿用免确认授权；app = 超时 / 作废等 */
  decidedBy?: 'user' | 'grant' | 'app'
  /** 用户拒绝 / 允许时附的备注 */
  note?: string
  /** 允许时勾选了「30 分钟内同类不再确认」（只对 R1 有效） */
  grant?: boolean
  /** 免确认执行时沿用的授权来自哪个请求 */
  viaGrant?: string
  /** 执行结果说明 / 作废原因 */
  result?: string
  error?: string
  /** 回滚失败的改动（failed 时） */
  rollbackFailures?: string[]
}

/** R1 免确认授权：会话 + 工具 + 项目，30 分钟；会话重启 / app 重启后失效 */
export interface AgentGrant {
  session: string
  sessionLabel: string
  tool: string
  project: string
  /** 授权来自哪个请求（用户允许时勾选） */
  from: string
  grantedAt: string
  expiresAt: string
}

/** 用户对请求的决定 */
export interface AgentDecision {
  approve: boolean
  note?: string
  /** 允许时：30 分钟内同类不再确认（只对 R1 有效） */
  grant?: boolean
}

/** 改动值的显示（密钥只显示是否设置） */
export function formatAgentValue(v: JsonValue, secret?: boolean): string {
  if (secret) return v === null || v === '' ? '（未设置）' : '（已设置）'
  if (v === null) return '（无）'
  if (typeof v === 'string') return v === '' ? '（空）' : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

/** 改动的一行摘要：`W-2（W-M-1）显示名：a → b` */
export function agentOpLine(op: AgentOp): string {
  return `${op.targetLabel} ${op.fieldLabel}：${formatAgentValue(op.before, op.secret)} → ${formatAgentValue(op.after, op.secret)}`
}

/** 结构化比较（JSON 值；对象按键比较，不看键顺序） */
export function sameJson(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((x, i) => sameJson(x, b[i]))
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined)
    const kb = Object.keys(b).filter((k) => b[k] !== undefined)
    return ka.length === kb.length && ka.every((k) => sameJson(a[k], b[k]))
  }
  return false
}

/** 注入给调用会话的结果事件文本（`[flagship-event] C-n …`） */
export function agentResultMessage(r: AgentRequest): string {
  const head = `${FLAGSHIP_EVENT} ${r.id}（${r.tool}）`
  switch (r.status) {
    case 'approved':
      return `${head} ${r.decidedBy === 'grant' ? `已执行（免确认：沿用 ${r.viaGrant ?? ''} 的授权）` : r.held ? '用户已允许' : '已允许并执行'}${r.note ? `；用户备注：${r.note}` : ''}。${r.result ?? ''}`
    case 'rejected':
      return `${head} 已被用户拒绝${r.note ? `，备注：${r.note}` : '（无备注）'}。没有做任何改动；如仍需要，请先与用户沟通。`
    case 'stale':
      return `${head} 已作废：${r.result ?? '目标已变化'}。没有做任何改动；请重新读取当前值后再发起。`
    case 'expired':
      return `${head} 已作废：30 分钟内没有处理。没有做任何改动；如仍需要请重新发起。`
    case 'failed':
      return `${head} 执行失败：${r.error ?? '未知错误'}${r.rollbackFailures && r.rollbackFailures.length > 0 ? `；以下改动未能回滚：${r.rollbackFailures.join('；')}` : '；已生效的部分已回滚'}`
    case 'pending':
      return `${head} 待用户确认`
  }
}
