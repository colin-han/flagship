import { isWorker } from './roles'
import type { ExtraPrompts, SessionConfig } from './types'

export const EXTRA_PROMPT_MAX = 20_000
const KEY_RE = /^(?:common|worker|[a-z][a-z0-9-]{0,30})$/

/** 校验并规整附加提示词：键只能是 common / worker / 角色名，值为字符串且不超长；空白值丢弃；全空返回 undefined。 */
export function normalizeExtraPrompts(raw: unknown): ExtraPrompts | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('附加提示词必须是对象')
  const out: ExtraPrompts = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!KEY_RE.test(k)) throw new Error(`附加提示词的键 ${k} 不合法（只能是 common、worker 或角色名）`)
    if (v === undefined) continue
    if (typeof v !== 'string') throw new Error(`附加提示词 ${k} 必须是字符串`)
    if (v.length > EXTRA_PROMPT_MAX) throw new Error(`附加提示词 ${k} 超过 ${EXTRA_PROMPT_MAX} 字符`)
    if (v.trim() !== '') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 某个附加提示词键影响的角色：common → 全部；worker → 所有 worker 类会话；其他 → 同名角色。 */
export function rolesAffectedBy(key: string, sessions: readonly SessionConfig[]): string[] {
  if (key === 'common') return sessions.map((s) => s.role)
  if (key === 'worker') return sessions.filter(isWorker).map((s) => s.role)
  return sessions.filter((s) => s.role === key).map((s) => s.role)
}

/** 新旧附加提示词之间内容有变化的键。 */
export function changedExtraKeys(before: ExtraPrompts | undefined, after: ExtraPrompts | undefined): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  return [...keys].filter((k) => (before?.[k] ?? '') !== (after?.[k] ?? '')).sort()
}
