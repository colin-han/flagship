/**
 * 手机远程（D-48 / TK-267）的协议类型：电脑 ↔ 中继 ↔ 手机。规格见 docs/requirements/mobile.md 第 4、5、7、10 节。
 * 中继只见 {@link RemoteWireMessage}（密文）；快照与指令的明文只存在于电脑和手机上。
 */

/** 线上格式（加密后的 JSON）：AES-256-GCM，iv 随机 96 位，AAD = `channelId|kind|seq`。 */
export interface RemoteWireMessage {
  v: 1
  seq: number
  /** base64url */
  iv: string
  /** base64url（密文 + 16 字节认证标签） */
  ct: string
}

export type RemoteMessageKind = 'snapshot' | 'command'

/** 讨论表单题目（与桌面端 discussionForm 同构，手机端按同样题型渲染）。 */
export interface RemoteFormQuestion {
  id: string
  prompt: string
  type: 'single' | 'multi' | 'text'
  options?: string[]
  recommended?: number[]
  allowOther?: boolean
  optional?: boolean
}

export interface RemoteNeedsUser {
  id: string
  title: string
  /** markdown，截断到 {@link REMOTE_BODY_LIMIT} 字节 */
  body: string
  questions?: RemoteFormQuestion[]
  /** 表单键（答复时回传）；没有表单时省略 */
  formKey?: string
  since: string
}

export interface RemoteSession {
  name: string
  /** 对外标签 `W-n（显示名）`（带编号的会话） */
  label?: string
  role: string
  status: string
  tier?: 'H' | 'M' | 'L'
  task?: string
  disabled?: boolean
  problem?: string
}

export interface RemoteProject {
  slug: string
  name: string
  state: 'running' | 'hibernated' | 'closed'
  needsUser: RemoteNeedsUser[]
  sessions: RemoteSession[]
  active: Array<{ id: string; title: string; status: string; assignee?: string; assigneeLabel?: string; level?: number }>
  pendingCount: number
  roadmap: Array<{ id: string; title: string; status: string; finished: number; total: number }>
  monitorAlerts: Array<{ monitor: string; ts: string; text: string }>
}

export interface RemoteAck {
  cmdId: string
  ok: boolean
  message: string
  at: string
}

export interface RemoteSnapshot {
  v: 1
  generatedAt: string
  appVersion: string
  quota?: {
    fiveHour?: { usedPct: number; resetsAt?: string }
    weekly?: { usedPct: number; resetsAt?: string }
    updatedAt: string
    source: string
  }
  projects: RemoteProject[]
  acks: RemoteAck[]
}

/** 表单答复：题目 id → 选中的选项下标与自由文本（与桌面端表单作答同构）。 */
export type RemoteFormAnswers = Record<string, { picked: number[]; text?: string }>

export type RemoteCommand = { id: string; ts: string; project: string } & (
  | { type: 'answer'; discussionId: string; formKey?: string; answers?: RemoteFormAnswers; text?: string }
  | { type: 'message'; text: string }
  | { type: 'session'; session: string; action: 'pause' | 'resume' | 'restart' }
)

/** needsUser 正文的上限（UTF-8 字节）。 */
export const REMOTE_BODY_LIMIT = 4096
/** Monitor 告警：近 24 小时、最多 20 条、每条不超过 300 字。 */
export const MONITOR_ALERT_WINDOW_MS = 24 * 3600_000
export const MONITOR_ALERT_MAX = 20
export const MONITOR_ALERT_CHARS = 300
/** 快照里保留的最近指令结果条数。 */
export const REMOTE_ACKS_MAX = 20
/** 指令时间戳早于这么久就拒绝（防重放）。 */
export const COMMAND_MAX_AGE_MS = 10 * 60_000
/** 记住最近这么多个指令 id 去重。 */
export const COMMAND_DEDUP_SIZE = 1000

/** 把字符串截断到 maxBytes 个 UTF-8 字节以内（不切断多字节字符），被截断时加省略号。 */
export function truncateUtf8(s: string, maxBytes: number): string {
  const enc = new TextEncoder()
  if (enc.encode(s).length <= maxBytes) return s
  const suffix = '…'
  const budget = maxBytes - enc.encode(suffix).length
  let used = 0
  let out = ''
  for (const ch of s) {
    const n = enc.encode(ch).length
    if (used + n > budget) break
    used += n
    out += ch
  }
  return out + suffix
}

/** 按字符数（码点）截断，被截断时加省略号。 */
export function truncateChars(s: string, max: number): string {
  const chars = [...s]
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('')}…`
}

/** 二维码内容：`https://<中继>/m/#c=<channelId>&k=<K>&t=<phoneToken>`（三者 base64url）。`#` 后的片段不会发给服务器。 */
export function pairingUrl(relayUrl: string, channelId: string, key: string, phoneToken: string): string {
  return `${relayUrl.replace(/\/+$/, '')}/m/#c=${channelId}&k=${key}&t=${phoneToken}`
}

/** 校验并规整中继地址：只接受 https（本机 127.0.0.1 / localhost 允许 http，便于测试）；去掉末尾斜杠。 */
export function normalizeRelayUrl(raw: string): string {
  const s = raw.trim()
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new Error('中继地址不是合法的 URL')
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]'
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new Error('中继地址必须是 https（手机端 WebCrypto 只能在 HTTPS 下使用）')
  if (u.search || u.hash) throw new Error('中继地址不能带查询参数或 # 片段')
  if (u.username || u.password) throw new Error('中继地址不能包含用户名或密码')
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}
