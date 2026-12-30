import { z } from 'zod'
import type { AgentOp, JsonValue } from '../../shared/agentControl'
import { MODEL_SLOTS, normalizeModelProfiles } from '../../shared/modelProfiles'
import { normalizeSmartProfiles } from '../../shared/smartProfiles'
import type { AppSettings, CustomModelProvider, SettingsPatch } from '../../shared/types'
import { validateCustomProfile } from '../session/modelProvider'
import type { AgentToolHandler } from './agentControlService'

/**
 * R2 工具（TK-358）：`flagship_app_settings_update` 与 `flagship_model_upsert`，都改应用设置（settings.json）。
 * 一个改动 = 设置的一个顶层键，或「顶层键:子键」（如 `modelProviders:glm`）；null = 恢复默认 / 删除。
 * 写入复用界面入口 updateSettings（整体校验、被会话使用中的 Provider 不能删等规则都在那里）。
 * Model Provider 的 base URL 变更会在 diff 里红色标出（warn）；密钥值不经过这里（见 flagship_secret_set）。
 */

export const APP_SETTINGS_TOOL = 'flagship_app_settings_update'
export const MODEL_UPSERT_TOOL = 'flagship_model_upsert'

export interface SettingsDeps {
  settings: () => AppSettings
  update: (patch: SettingsPatch) => Promise<void>
}

const pos = z.number().int().nonnegative()
/** 应用设置里允许 agent 修改的键（模型相关见 flagship_model_upsert；密钥、claudePath、MCP 端口、内部状态不开放） */
export const APP_SETTING_SCHEMAS = {
  autoUpdate: z.boolean(),
  hotUpdate: z.boolean(),
  releaseBranch: z.string().min(1),
  notifications: z.boolean(),
  taskReviewIntervalMin: pos,
  gitAutoFetchMin: pos,
  watchdog: z.record(z.string(), z.union([z.number(), z.boolean()])),
  contextWindow: z.object({ default: z.number().int().positive().optional(), extended: z.number().int().positive().optional(), models: z.record(z.string(), z.number().int().positive()).optional() }).strict(),
  longRunExclude: z.array(z.string()),
  agentsPoll: z.object({ steadyMs: pos.optional(), fastMs: pos.optional(), idleMs: pos.optional(), fastHoldMs: pos.optional() }).strict(),
  terminalAttach: z.object({ idleMin: pos.optional(), maxResident: pos.optional() }).strict(),
  dispatch: z.object({ maxConcurrent: z.number().int().positive().optional() }).strict(),
  runMode: z.enum(['default', 'poor', 'efficiency']),
  autoRestartStaleSessions: z.boolean(),
  backgroundStatusLine: z.boolean(),
  showActivity: z.boolean(),
  coordinator: z.boolean(),
  coordinatorResources: z.boolean(),
  coordinatorSlot: z.enum(MODEL_SLOTS),
  disabledSessionPlugins: z.array(z.string()),
  preventIdleSleep: z.boolean(),
  hangGuard: z.boolean(),
  sleepGuardNotBeforeHours: z.number().nonnegative(),
  defaultModel: z.string().min(1),
  terminal: z.object({ fontSize: z.number().positive().optional(), lineHeight: z.number().positive().optional() }).strict(),
  sessionEnv: z.record(z.string(), z.string()),
  costPrices: z.record(z.string(), z.unknown())
} as const
export type AppSettingKey = keyof typeof APP_SETTING_SCHEMAS
export const APP_SETTING_KEYS = Object.keys(APP_SETTING_SCHEMAS) as AppSettingKey[]

const clone = (v: unknown): JsonValue => (v === undefined ? null : (JSON.parse(JSON.stringify(v)) as JsonValue))
const same = (a: JsonValue, b: JsonValue): boolean => JSON.stringify(sort(a)) === JSON.stringify(sort(b))
function sort(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(sort)
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
  return v
}

/** 字段 `key` 或 `key:sub` 的当前值 */
export function settingValue(s: AppSettings, field: string): JsonValue {
  const [key, sub] = field.split(':') as [string, string | undefined]
  const top = (s as Record<string, unknown>)[key]
  if (sub === undefined) return clone(top)
  if (top === undefined || top === null || typeof top !== 'object') return null
  return clone((top as Record<string, unknown>)[sub])
}

const LABEL: Record<string, string> = {
  modelProviders: 'Model Provider',
  modelProfiles: '模型 Profile',
  smartProfiles: '智能 Profile',
  defaultModelProvider: '默认 Model Provider',
  defaultModelProfile: '默认模型 Profile'
}

function appOp(s: AppSettings, field: string, after: JsonValue, label: string, warn = false): AgentOp | undefined {
  const before = settingValue(s, field)
  if (same(before, after)) return undefined
  return { target: 'app-settings', targetLabel: '应用设置', field, fieldLabel: label, before, after, ...(warn ? { warn: true } : {}) }
}

/** `flagship_app_settings_update`：settings 是 键 → 新值（null = 恢复默认）。 */
export function planAppSettingsUpdate(deps: SettingsDeps, input: Record<string, unknown>): AgentOp[] {
  const s = deps.settings()
  const ops: AgentOp[] = []
  for (const [key, raw] of Object.entries(input)) {
    const schema = (APP_SETTING_SCHEMAS as Record<string, z.ZodTypeAny>)[key]
    if (!schema) throw new Error(`应用设置 ${key} 不允许通过此工具修改（可改：${APP_SETTING_KEYS.join('、')}；模型相关用 flagship_model_upsert；密钥用 flagship_secret_set）`)
    let after: JsonValue = null
    if (raw !== null) {
      const parsed = schema.safeParse(raw)
      if (!parsed.success) throw new Error(`应用设置 ${key} 的值不合法：${parsed.error.issues.map((i) => `${i.path.join('.') || '值'} ${i.message}`).join('；')}`)
      after = clone(parsed.data)
    }
    const op = appOp(s, key, after, key)
    if (op) ops.push(op)
  }
  if (ops.length === 0) throw new Error('没有任何改动（传入的值与当前值相同）')
  return ops
}

export interface ModelUpsertInput {
  /** Provider 名 → 定义（null = 删除）；set 只放非敏感值（含 ANTHROPIC_BASE_URL），token 类变量只登记在 secretKeys（值用 flagship_secret_set 写） */
  providers?: Record<string, { set?: Record<string, string>; clear?: string[]; secretKeys?: string[] } | null>
  /** Profile 名 → 6 个槽位（null = 删除）；槽位可带 contextLimit（省略 = 缺省 400k，0 = 不限，TK-59） */
  profiles?: Record<string, Record<string, { model: string; modelProvider: string; contextLimit?: number }> | null>
  smartProfiles?: Record<string, unknown>
  defaultModelProvider?: string | null
  defaultModelProfile?: string | null
}

/** `flagship_model_upsert`：生成改动；Provider / Profile 的校验与界面保存时同一套，不合法直接报错不进入确认。 */
export function planModelUpsert(deps: SettingsDeps, input: ModelUpsertInput): AgentOp[] {
  const s = deps.settings()
  const ops: AgentOp[] = []
  const push = (op: AgentOp | undefined): void => void (op && ops.push(op))
  for (const [name, def] of Object.entries(input.providers ?? {})) {
    const field = `modelProviders:${name}`
    if (def === null) {
      push(appOp(s, field, null, `${LABEL.modelProviders} ${name}`))
      continue
    }
    const p: CustomModelProvider = { set: def.set ?? {}, clear: def.clear ?? [], secretKeys: def.secretKeys ?? [] }
    validateCustomProfile(name, p)
    const before = settingValue(s, field)
    const oldUrl = (before as { set?: Record<string, string> } | null)?.set?.['ANTHROPIC_BASE_URL']
    const newUrl = p.set['ANTHROPIC_BASE_URL']
    const urlChanged = oldUrl !== newUrl
    const label = `${LABEL.modelProviders} ${name}${urlChanged ? `（base URL：${oldUrl ?? '（无）'} → ${newUrl ?? '（无）'}）` : ''}`
    push(appOp(s, field, clone(p), label, urlChanged))
  }
  for (const [name, def] of Object.entries(input.profiles ?? {})) {
    const field = `modelProfiles:${name}`
    if (def === null) push(appOp(s, field, null, `${LABEL.modelProfiles} ${name}`))
    else {
      const norm = normalizeModelProfiles({ [name]: def })[name]
      push(appOp(s, field, clone(norm), `${LABEL.modelProfiles} ${name}`))
    }
  }
  if (input.smartProfiles !== undefined) {
    const staticNames = new Set([...Object.keys(s.modelProfiles ?? {}), ...Object.keys(input.profiles ?? {}).filter((n) => input.profiles?.[n] !== null)])
    for (const [name, def] of Object.entries(input.smartProfiles)) {
      const field = `smartProfiles:${name}`
      if (def === null) push(appOp(s, field, null, `${LABEL.smartProfiles} ${name}`))
      else push(appOp(s, field, clone(normalizeSmartProfiles({ [name]: def }, staticNames)[name]), `${LABEL.smartProfiles} ${name}`))
    }
  }
  for (const k of ['defaultModelProvider', 'defaultModelProfile'] as const) {
    const v = input[k]
    if (v === undefined) continue
    push(appOp(s, k, v === null ? null : v, LABEL[k]))
  }
  if (ops.length === 0) throw new Error('没有任何改动（传入的值与当前值相同）')
  return ops
}

/** 两个工具共用的执行器（字段 `key` 或 `key:sub`） */
export function settingsHandler(deps: SettingsDeps, tool: string): AgentToolHandler {
  return {
    tool,
    read: async (op) => settingValue(deps.settings(), op.field),
    write: async (op, value) => {
      const [key, sub] = op.field.split(':') as [string, string | undefined]
      if (sub === undefined) {
        await deps.update({ [key]: value } as SettingsPatch)
        return
      }
      const cur = ((deps.settings() as Record<string, unknown>)[key] ?? {}) as Record<string, unknown>
      const next: Record<string, unknown> = { ...cur }
      if (value === null) delete next[sub]
      else next[sub] = value
      await deps.update({ [key]: next } as SettingsPatch)
    }
  }
}
