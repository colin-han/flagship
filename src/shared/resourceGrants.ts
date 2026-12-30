/**
 * 发放资源前先询问调度方（docs/requirements/resources.md §6.6，D-147 §7）：数据模型与纯函数。
 *
 * app 只在硬条件都满足时提出申请，调度方答复「给」或「先不给 + 原因 + 等什么」。
 * 调度方是谁与这里无关（目前计划是协调者），它只需实现 {@link GrantArbiter}。
 */

/** 独占申请用它的编号 `XR-n`；互斥资源按任务询问（一个任务要的几个资源一起给），用 `<项目 slug>:<TK-n>` */
export type GrantKey = string
export type GrantKind = 'exclusive' | 'mutex'

/** 一条此刻满足硬条件、可以发放的申请 */
export interface GrantItem {
  key: GrantKey
  kind: GrantKind
  project: string
  task: string
  resources: string[]
  /** 申请理由（独占申请才有；来自 agent，只作参考） */
  reason?: string
  /** 任务正持有本机独占（整机都在等它）；先不给就释放独占，改为联合申请 */
  holding?: true
  /** 联合申请：独占和互斥资源一起给，不会只给其中一个 */
  joint?: true
}

/** 「先不给」的原因、等什么、什么时候答复的 */
export interface GrantDeferral {
  reason: string
  wait: GrantWait
  at: string
}

/** 「先不给」时等什么；写了几个就要全部满足 */
export interface GrantWait {
  /** 这些任务都结束（完成 / 合并 / 取消） */
  tasks?: { project: string; task: string }[]
  /** 这些资源都空出来：`local:compute` 或 `MX-n` */
  resources?: string[]
  /** 到这个时间（ISO） */
  until?: string
}

/** 为什么又问一次 */
export type GrantAskWhy = 'condition' | 'hourly' | 'changed'

export interface InquiryItem extends GrantItem {
  /** 答复时原样带回：申请重新询问后版本会变，旧答复作废 */
  version: number
  /** 没有 = 第一次问 */
  why?: GrantAskWhy
  /** 上一次「先不给」的原因与条件 */
  last?: { reason: string; wait: GrantWait }
}

export interface GrantInquiry {
  /** RQ-n */
  id: string
  at: string
  /** 只是重发还没答复的申请，没有新的 */
  retry: boolean
  /** 此刻全部待定的申请 */
  items: InquiryItem[]
}

/** 决定何时发放的一方。只负责把询问送到；答复经 GrantBroker.answer 送回，可以很久以后才来 */
export interface GrantArbiter {
  ask(inquiry: GrantInquiry): Promise<void> | void
}

/** 几个「给」同时答复时，按数组里的先后发放 */
export type GrantAnswer = { key: GrantKey; version: number } & ({ give: true; reason: string } | { give: false; reason: string; wait: GrantWait })

export interface GrantAnswerResult {
  key: GrantKey
  ok: boolean
  /** 没有接受的原因，给调度方看 */
  error?: string
}

/** idle = 现在不满足硬条件，满足后重新询问；new = 等着并进下一次询问 */
export type GrantPhase = 'idle' | 'new' | 'asking' | 'deferred' | 'allowed'
export type GrantBy = 'user' | 'arbiter' | 'timeout'

export interface GrantEntry extends InquiryItem {
  phase: GrantPhase
  /** 最近一次问的时间（ISO） */
  askedAt?: string
  /** 这次询问已经发过几遍 */
  tries?: number
  /** 重试后仍没有答复，已通知用户 */
  unanswered?: true
  /** 持有独占的任务第一次问的时间（ISO）：中途多要资源、重启都不重新计时，有了答复才清掉 */
  holdSince?: string
  /** 从 holdSince 起的这次等待已经按没有答复通知过用户 */
  warned?: true
  /** 放行过（之后可能又撤回）；再多要资源时总时限重新计 */
  released?: true
  /** 互斥资源：询问期间暂时不满足硬条件（如 worker 刚好在忙），到点时不满足就撤回 */
  away?: true
  /** 先不给 */
  deferred?: GrantDeferral
  /** 等的条件已满足（或太久没问），一满足硬条件就再问 */
  due?: true
  allowedBy?: GrantBy
  /** 同一来源里的发放先后 */
  seq?: number
}

export type GrantAction = 'give' | 'defer' | 'timeout' | 'user' | 'void' | 'off'

export interface GrantLogEntry {
  at: string
  key: GrantKey
  project: string
  task: string
  resources: string[]
  action: GrantAction
  reason?: string
  wait?: GrantWait
}

export interface GrantsFile {
  version: 1
  nextVersion: number
  nextInquiry: number
  entries: GrantEntry[]
  /** 最近的决定，旧的在前 */
  log: GrantLogEntry[]
}

/** 界面快照 */
export interface GrantsView {
  /** 开关打开且调度方已接入 */
  active: boolean
  entries: GrantEntry[]
  log: GrantLogEntry[]
}

export const GRANT_LOG_MAX = 100
/** 同时冒出来的申请攒这么久，合成一次询问 */
export const GRANT_BATCH_MS = 1000
export const GRANT_ANSWER_MS = 5 * 60_000
/** 最长这么久没有再问过，就问一次 */
export const GRANT_REASK_MS = 60 * 60_000

export const emptyGrants = (): GrantsFile => ({ version: 1, nextVersion: 1, nextInquiry: 1, entries: [], log: [] })

/** 等待条件的说明，如「demo TK-3 结束、到 12/30 22:00」 */
export function grantWaitText(w: GrantWait): string {
  const at = w.until === undefined ? undefined : new Date(w.until)
  const two = (n: number): string => String(n).padStart(2, '0')
  return [
    ...(w.tasks?.length ? [`${w.tasks.map((t) => `${t.project} ${t.task}`).join('、')} 结束`] : []),
    ...(w.resources?.length ? [`${w.resources.join('、')} 空出来`] : []),
    ...(at ? [`到 ${two(at.getMonth() + 1)}/${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`] : [])
  ].join('，并且')
}

/** 「等 demo TK-3 结束」；只等时间时是「到 12/30 22:00」，不写成「等 到」 */
export function grantWaitPhrase(w: GrantWait): string {
  const text = grantWaitText(w)
  return text.startsWith('到 ') ? text : `等 ${text}`
}

/** 一条申请此刻在等什么；已经同意或不在询问中的返回 undefined */
export function grantText(e: Pick<GrantEntry, 'phase' | 'unanswered' | 'deferred'> | undefined): string | undefined {
  if (!e) return undefined
  if (e.phase === 'new' || e.phase === 'asking') return e.unanswered ? '协调者没有答复，继续等' : '正在询问协调者'
  if (e.phase === 'deferred' && e.deferred) return `协调者先不给：${e.deferred.reason}（${grantWaitPhrase(e.deferred.wait)}）`
  return undefined
}

/** 界面上当前生效的询问记录；开关关闭时一律没有 */
export const grantOf = (grants: GrantsView | undefined, key: GrantKey): GrantEntry | undefined => (grants?.active ? grants.entries.find((e) => e.key === key) : undefined)

/** 还在等决定的申请可以点「现在就给」 */
export const canGrantNow = (e: GrantEntry | undefined): boolean => e !== undefined && e.phase !== 'idle' && e.phase !== 'allowed'

/** 界面上显示的决定条数 */
export const GRANT_LOG_SHOWN = 30

const LOG_TEXT: Record<GrantAction, { result: string; by: string }> = {
  give: { result: '给', by: '协调者' },
  defer: { result: '先不给', by: '协调者' },
  user: { result: '现在就给', by: '你' },
  timeout: { result: '没有答复', by: '默认规则' },
  void: { result: '没有发放', by: 'Flagship' },
  off: { result: '不再询问', by: 'Flagship' }
}

export interface GrantLogRow {
  at: string
  project: string
  task: string
  result: string
  reason?: string
  by: string
}

/** 最近的决定，新的在前 */
export function grantLogRows(log: readonly GrantLogEntry[]): GrantLogRow[] {
  return log
    .slice(-GRANT_LOG_SHOWN)
    .reverse()
    .map((e) => {
      const reason = [e.reason, e.wait ? `（${grantWaitPhrase(e.wait)}）` : ''].filter(Boolean).join('')
      return { at: e.at, project: e.project, task: e.task, ...LOG_TEXT[e.action], ...(reason ? { reason } : {}) }
    })
}
