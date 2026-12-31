/**
 * 条件资源（docs/requirements/condition-resources.md，D-136）：某个外部条件（如 VPN）现在能不能用，由检查脚本判断。
 * 没有使用者和队列。这里只放数据模型与纯函数。
 */

export const CONDITION_ID_RE = /^CD-\d+$/
export const isConditionId = (id: string): boolean => CONDITION_ID_RE.test(id)

export const DEFAULT_CONDITION_INTERVAL_SEC = 60
/** 连续这么多次结果相同才切换状态 */
export const CONDITION_CONFIRM = 2
/** 脚本无法执行连续这么多次后通知用户 */
export const CONDITION_FAIL_NOTIFY = 3
export const CONDITION_SCRIPT_MAX = 8000
export const CONDITION_USAGE_MAX = 300
/** 建任务 / 接受任务时附带的资源列表总长上限 */
export const CONDITION_HINT_MAX = 1200

/** 说明会进入其他会话的上下文：控制字符与换行都压成一个空格 */
export const cleanConditionText = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()

export interface ConditionScriptProposal {
  script: string
  name: string
  intervalSec: number
  submittedAt: string
}

export interface ConditionDef {
  /** CD-n（本机唯一，删除后不复用） */
  id: string
  host: string
  kind: 'condition'
  name: string
  intervalSec: number
  /** 什么任务需要它（选填）。只是给人和会话看的说明，改它不用重新批准脚本 */
  usage?: string
  /** 已生效（用户填写或批准过）的检查脚本；Architect 新提交、还没批准的资源没有 */
  script?: string
  /** Architect 提交、等用户批准的内容 */
  pending?: ConditionScriptProposal
}

/** 用户批准 / 拒绝时看到的内容 */
export type ConditionSeen = Pick<ConditionScriptProposal, 'script' | 'name' | 'intervalSec'>

export interface ConditionInput {
  name: string
  script?: string
  intervalSec?: number
  /** 空串 = 清掉 */
  usage?: string
}

/** Architect 的提交：带 id 且只改说明时可以只传 usage */
export type ConditionSubmit = Partial<ConditionInput> & { id?: string }

export type ConditionStatus = 'unknown' | 'available' | 'unavailable'

/** 持久化的部分：只在状态切换时写 */
export interface ConditionState {
  resource: string
  status: ConditionStatus
  /** 切到这个状态时那次检查的时间与说明 */
  at?: string
  detail?: string
}

export interface ConditionLocks {
  nextId: number
  states: ConditionState[]
}

export interface ConditionCheckResult {
  ok: boolean
  /** 脚本本身无法执行（找不到命令、没有权限） */
  failed?: boolean
  /** 输出第一行 / 失败原因（已清理，按不可信文本对待） */
  detail?: string
}

/** 界面快照里的一个条件资源 */
export interface ConditionView extends ConditionDef {
  status: ConditionStatus
  detail?: string
  /** 最近一次检查（没有在定期检查时是以前的时间） */
  checkedAt?: string
  /** 此刻是否在定期检查（有未完成的任务依赖它） */
  checking: boolean
  /** 在等它的任务 */
  waiting: { project: string; task: string }[]
}

export const emptyConditionLocks = (): ConditionLocks => ({ nextId: 1, states: [] })
export const normalizeConditionLocks = (l: Partial<ConditionLocks>): ConditionLocks => ({ ...emptyConditionLocks(), ...l })

export function validateConditionDef(d: ConditionDef, others: readonly ConditionDef[] = []): void {
  if (!isConditionId(d.id)) throw new Error(`条件资源编号应为 CD-n：${d.id}`)
  for (const x of [d, ...(d.pending ? [d.pending] : [])]) {
    if (!x.name.trim()) throw new Error('名称不能为空')
    if (x.name.length > 40) throw new Error('名称最多 40 个字')
    if (/[\r\n]/.test(x.name)) throw new Error('名称不能换行')
    if (!Number.isInteger(x.intervalSec) || x.intervalSec < 10 || x.intervalSec > 3600) throw new Error('检查间隔应为 10–3600 秒的整数')
    if (x.script !== undefined && x.script.length > CONDITION_SCRIPT_MAX) throw new Error(`检查脚本最多 ${CONDITION_SCRIPT_MAX} 个字`)
  }
  if ((d.usage?.length ?? 0) > CONDITION_USAGE_MAX) throw new Error(`「什么任务需要它」最多 ${CONDITION_USAGE_MAX} 个字`)
  const same = others.find((o) => o.id !== d.id && o.name.toLowerCase() === d.name.toLowerCase())
  if (same) throw new Error(`名称「${d.name}」已被 ${same.id} 使用`)
}

/** 任务声明（开工前就要）与挂起等待的条件资源 */
export function conditionsOfTask(t: { resources?: readonly { resource: string }[]; blockedOn?: { resources?: readonly string[] } }): string[] {
  return [...new Set([...(t.resources ?? []).map((c) => c.resource), ...(t.blockedOn?.resources ?? [])].filter(isConditionId))]
}

/** 不能用时给人看的原因；可以用返回 undefined */
export function conditionWaitText(v: Pick<ConditionView, 'name' | 'status' | 'detail' | 'script'> & { fresh: boolean }): string | undefined {
  if (v.script === undefined) return `等用户批准「${v.name}」的检查脚本`
  if (!v.fresh) return `正在检查「${v.name}」`
  return v.status === 'available' ? undefined : `等${v.name}恢复${v.detail ? `（检查脚本输出：${v.detail}）` : ''}`
}

/** 提醒里列出的资源行：只列已批准且填了说明的；超出总长时截断 */
export function conditionHintLines(views: readonly ConditionView[]): string[] {
  const all = views.flatMap((v) => {
    const usage = cleanConditionText(v.usage ?? '').slice(0, CONDITION_USAGE_MAX)
    return v.script !== undefined && usage ? [`- ${v.id} ${cleanConditionText(v.name)}：${usage}`] : []
  })
  const rest = (n: number): string => `（另有 ${n} 个，用 resource_list 查看）`
  const out: string[] = []
  for (const [i, line] of all.entries()) {
    const tail = i + 1 < all.length ? [rest(all.length - i - 1)] : []
    if ([...out, line, ...tail].join('\n').length > CONDITION_HINT_MAX) return [...out, rest(all.length - i)]
    out.push(line)
  }
  return out
}

/** 去掉脚本原文（给 MCP 用） */
export function withoutScript(v: ConditionView): ConditionView {
  const { script, pending, ...rest } = v
  return { ...rest, ...(script !== undefined ? { script: '' } : {}), ...(pending ? { pending: { ...pending, script: '' } } : {}) }
}
