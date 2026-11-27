import type { CustomModelProvider } from '@shared/types'
import type { ModelProfiles } from '@shared/modelProfiles'
import { MODEL_SLOTS, USE_DEFAULT } from '@shared/modelProfiles'
import { isEnvName, splitEnvAssignment } from '@shared/envNames'
import { parseProfileText, profileToText } from './settingsLogic'

/**
 * Model Provider 的结构化编辑（TK-327）：设置值是键值表格、置空变量是标签、密钥变量按行列出。
 * 校验错误一律不带出任何输入的值（可能是 token）。
 */

export interface KvRow {
  /** 行的稳定 key（React 列表用） */
  id: number
  key: string
  value: string
}

export interface ProviderDraft {
  rows: KvRow[]
  clear: string[]
  secrets: string[]
}

let rowSeq = 0
export const newRow = (key = '', value = ''): KvRow => ({ id: ++rowSeq, key, value })

export function draftOf(p: CustomModelProvider): ProviderDraft {
  return { rows: Object.entries(p.set).map(([k, v]) => newRow(k, v)), clear: [...p.clear], secrets: [...p.secretKeys] }
}

/** 草稿 → provider：空行忽略；变量名不合法、重复时报错（只提变量名或行号）。 */
export function providerOfDraft(d: ProviderDraft): { profile: CustomModelProvider } | { error: string } {
  const set: Record<string, string> = {}
  let n = 0
  for (const r of d.rows) {
    const k = r.key.trim()
    const v = r.value.trim()
    if (k === '' && v === '') continue
    n++
    if (!isEnvName(k)) return { error: `设置值第 ${n} 行的变量名不合法（字母、数字、下划线，不以数字开头）` }
    if (Object.hasOwn(set, k)) return { error: `变量 ${k} 重复` }
    set[k] = v
  }
  for (const c of d.clear) if (!isEnvName(c)) return { error: '置空变量里有不合法的变量名' }
  for (const s of d.secrets) if (!isEnvName(s)) return { error: '密钥变量里有不合法的变量名' }
  const dup = d.secrets.find((s, i) => d.secrets.indexOf(s) !== i)
  if (dup) return { error: `密钥变量 ${dup} 重复` }
  const both = Object.keys(set).find((k) => d.secrets.includes(k))
  if (both) return { error: `${both} 已列为密钥变量，不要再写进设置值` }
  return { profile: { set, clear: [...new Set(d.clear)], secretKeys: d.secrets } }
}

/** 表格 ↔ 文本（“以文本编辑”切换）。文本解析失败时返回 error，界面保持文本模式。 */
export const rowsToText = (rows: readonly KvRow[]): string =>
  rows
    .filter((r) => r.key.trim() !== '' || r.value.trim() !== '')
    .map((r) => `${r.key.trim()}=${r.value.trim()}`)
    .join('\n')

export function rowsOfText(text: string): { rows: KvRow[] } | { error: string } {
  const r = parseProfileText({ ...profileToText({ set: {}, clear: [], secretKeys: [] }), set: text })
  if ('error' in r) return r
  return { rows: Object.entries(r.profile.set).map(([k, v]) => newRow(k, v)) }
}

/** 标签输入：把输入框里的内容（逗号 / 空白分隔）拆成变量名，并入已有列表（去重）；不合法的返回 invalid。 */
export function addChips(list: readonly string[], input: string): { list: string[]; invalid: string[] } {
  const parts = input.split(/[\s,，]+/).filter((p) => p !== '')
  const invalid = parts.filter((p) => !isEnvName(p))
  const ok = parts.filter((p) => isEnvName(p))
  return { list: [...new Set([...list, ...ok])], invalid: invalid.map(() => '（不合法的变量名）') }
}

/**
 * 密钥变量名框里误粘了 `KEY=value`（TK-206 同理）：名字留下，值交给密钥值框，不显示、不存进设置。
 * 返回 null 表示不是赋值形式（按普通名字处理）。
 */
export function splitSecretPaste(input: string): { name: string; value: string } | null {
  const a = splitEnvAssignment(input.trim())
  return a && a.value !== '' ? a : null
}

export type ProviderHealth = 'ok' | 'missing-secret' | 'untested' | 'failed'

/** 卡片标题行的状态：缺少密钥优先；否则看最近一次测试连接（没测过 = 未测）。 */
export function providerHealth(p: CustomModelProvider, secretKeys: readonly string[], lastTest: boolean | undefined): ProviderHealth {
  if (p.secretKeys.some((k) => !secretKeys.includes(k))) return 'missing-secret'
  if (lastTest === undefined) return 'untested'
  return lastTest ? 'ok' : 'failed'
}

export const HEALTH_LABEL: Record<ProviderHealth, string> = { ok: '连通正常', 'missing-secret': '缺少密钥', untested: '连通性未测', failed: '连接失败' }

/** 引用某个 provider 的 Model Profile（任一槽位用到即算），按名字排序。 */
export function profilesUsingProvider(profiles: ModelProfiles | undefined, provider: string, defaultProvider?: string): string[] {
  // 槽位选了「默认 provider」（@default，TK-332）时，按当前默认 provider 计入
  const matches = (v: string | undefined): boolean => v === provider || (v === USE_DEFAULT && defaultProvider === provider)
  return Object.keys(profiles ?? {})
    .filter((n) => MODEL_SLOTS.some((s) => matches(profiles?.[n]?.[s]?.modelProvider)))
    .sort()
}

/** 「被 … 使用」一行文字：Profile 与会话分开列，会话多时只给数量。 */
export function usageText(profiles: readonly string[], sessions: readonly string[]): string {
  const parts: string[] = []
  if (profiles.length > 0) parts.push(`Profile ${profiles.join('、')}`)
  if (sessions.length > 0) parts.push(sessions.length <= 3 ? `会话 ${sessions.join('、')}` : `${sessions.length} 个会话`)
  return parts.length > 0 ? `被 ${parts.join('，')} 使用` : '未被使用'
}
