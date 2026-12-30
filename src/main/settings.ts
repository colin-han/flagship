import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { SettingEffect } from '../shared/ipc'
import type { AppSettings, CustomModelProvider, SettingsPatch, WatchdogThresholds } from '../shared/types'
import { PLUGIN_ID_RE } from '../shared/sessionPlugins'
import { sanitizeEnvNameList } from '../shared/envNames'
import { normalizeRecentCustomModels } from '../shared/modelName'
import { isRunMode } from '../shared/dispatchRules'
import { isMainEntryView } from '../shared/conversationGroups'
import { isJevConfidence, isTriageRouter, MAX_JEV_CONFIDENCE, MIN_JEV_CONFIDENCE } from '../shared/triageRouter'
import { MODEL_SLOTS, normalizeModelProfiles, type ModelSlot } from '../shared/modelProfiles'
import { normalizeSmartProfiles } from '../shared/smartProfiles'
import { validateCustomProfile } from './session/modelProvider'
import { writeFileAtomic } from './store/atomicFile'
import { backupBeforeMigration, migrateSettingsRaw } from './migrations/modelProviderRename'
import { migrateSlotProviders, readProjectSlotInfos } from './migrations/slotProvider'
import { DEFAULT_WATCHDOG } from './watchdog'
import { DEFAULT_AGENTS_POLL, type AgentsPollIntervals } from './session/agentsPoller'

export type { AppSettings }

export type { SettingsPatch }

export const DEFAULT_SELF_PROJECT = 'flagship'
export const DEFAULT_RELEASE_BRANCH = 'main'
export const DEFAULT_TERMINAL = { fontSize: 14, lineHeight: 1.35 } as const
export const TERMINAL_LIMITS = { fontSize: { min: 8, max: 32 }, lineHeight: { min: 1, max: 2.5 } } as const

const MODEL_RE = /^[A-Za-z0-9][\w.:[\]-]{0,99}$/

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** settings.json 的 watchdog：enabled 为布尔，其余为正数（秒 / 分钟 / 次数）；未知字段报错。 */
function parseWatchdog(raw: unknown, file: string): Partial<WatchdogThresholds> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 watchdog 必须是对象`)
  const out: Partial<WatchdogThresholds> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'enabled') {
      if (typeof v !== 'boolean') throw new Error(`${file} 中 watchdog.enabled 必须是布尔值`)
      out.enabled = v
    } else if (k in DEFAULT_WATCHDOG) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`${file} 中 watchdog.${k} 必须是正数`)
      ;(out as Record<string, number>)[k] = v
    } else {
      throw new Error(`${file} 中 watchdog 不支持字段 ${k}`)
    }
  }
  return out
}

/** settings.json 的 agentsPoll：steadyMs / fastMs / idleMs / fastHoldMs 均为不小于 1000 的整数毫秒；未知字段报错。 */
function parseAgentsPoll(raw: unknown, file: string): AppSettings['agentsPoll'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 agentsPoll 必须是对象`)
  const out: Partial<AgentsPollIntervals> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in DEFAULT_AGENTS_POLL)) throw new Error(`${file} 中 agentsPoll 不支持字段 ${k}`)
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1000) throw new Error(`${file} 中 agentsPoll.${k} 必须是不小于 1000 的整数（毫秒）`)
    ;(out as Record<string, number>)[k] = v
  }
  return out
}

/** settings.json 的 terminalAttach：idleMin 为不小于 1 的整数（分钟），maxResident 为不小于 0 的整数；未知字段报错。 */
function parseTerminalAttach(raw: unknown, file: string): AppSettings['terminalAttach'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 terminalAttach 必须是对象`)
  const out: NonNullable<AppSettings['terminalAttach']> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k !== 'idleMin' && k !== 'maxResident') throw new Error(`${file} 中 terminalAttach 不支持字段 ${k}`)
    const min = k === 'idleMin' ? 1 : 0
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new Error(`${file} 中 terminalAttach.${k} 必须是不小于 ${min} 的整数`)
    out[k] = v
  }
  return out
}

/** settings.json 的 dispatch：maxConcurrent 为不小于 1 的整数；未知字段报错。 */
function parseDispatch(raw: unknown, file: string): AppSettings['dispatch'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 dispatch 必须是对象`)
  const out: NonNullable<AppSettings['dispatch']> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k !== 'maxConcurrent') throw new Error(`${file} 中 dispatch 不支持字段 ${k}`)
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`${file} 中 dispatch.maxConcurrent 必须是不小于 1 的整数`)
    out.maxConcurrent = v
  }
  return out
}

/** settings.json 的 contextWindow：default / extended 为正整数（token 数）；未知字段报错。 */
function parseContextWindow(raw: unknown, file: string): AppSettings['contextWindow'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 contextWindow 必须是对象`)
  const out: NonNullable<AppSettings['contextWindow']> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'models') {
      if (!isRecord(v)) throw new Error(`${file} 中 contextWindow.models 必须是对象（模型 id 前缀 → 上限）`)
      const models: Record<string, number> = {}
      for (const [prefix, n] of Object.entries(v)) {
        if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) throw new Error(`${file} 中 contextWindow.models.${prefix} 必须是正整数`)
        models[prefix] = n
      }
      out.models = models
      continue
    }
    if (k !== 'default' && k !== 'extended') throw new Error(`${file} 中 contextWindow 不支持字段 ${k}`)
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new Error(`${file} 中 contextWindow.${k} 必须是正整数`)
    out[k] = v
  }
  return out
}

/** settings.json 的 costPrices：模型 id → { input, output, cacheWrite, cacheRead }（每百万 token 的单价，非负数；可选 currency: "USD"（缺省）或 "CNY"）；未知字段报错。 */
function parseCostPrices(raw: unknown, file: string): AppSettings['costPrices'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 costPrices 必须是对象`)
  const out: NonNullable<AppSettings['costPrices']> = {}
  for (const [model, v] of Object.entries(raw)) {
    if (!isRecord(v)) throw new Error(`${file} 中 costPrices.${model} 必须是对象`)
    const price: { input: number; output: number; cacheWrite: number; cacheRead: number; currency?: 'USD' | 'CNY' } = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
    for (const [k, n] of Object.entries(v)) {
      if (k === 'currency') {
        if (n !== 'USD' && n !== 'CNY') throw new Error(`${file} 中 costPrices.${model}.currency 必须是 "USD" 或 "CNY"`)
        price.currency = n
        continue
      }
      if (!(k in price)) throw new Error(`${file} 中 costPrices.${model} 不支持字段 ${k}`)
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`${file} 中 costPrices.${model}.${k} 必须是非负数`)
      price[k as 'input' | 'output' | 'cacheWrite' | 'cacheRead'] = n
    }
    out[model] = price
  }
  return out
}

function parseTerminal(raw: unknown, file: string): AppSettings['terminal'] {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 terminal 必须是对象`)
  const out: NonNullable<AppSettings['terminal']> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k !== 'fontSize' && k !== 'lineHeight') throw new Error(`${file} 中 terminal 不支持字段 ${k}`)
    const { min, max } = TERMINAL_LIMITS[k]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Error(`${file} 中 terminal.${k} 必须是 ${min}-${max} 之间的数字`)
    out[k] = v
  }
  return out
}

const stringList = (v: unknown, label: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${label} 必须是字符串数组`)
  return v as string[]
}

function parseModelProviders(raw: unknown, file: string): Record<string, CustomModelProvider> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 modelProviders 必须是对象`)
  const out: Record<string, CustomModelProvider> = {}
  for (const [name, p] of Object.entries(raw)) {
    if (!isRecord(p)) throw new Error(`${file} 中 modelProviders.${name} 必须是对象`)
    const set = p['set'] === undefined ? {} : p['set']
    if (!isRecord(set) || Object.values(set).some((v) => typeof v !== 'string')) throw new Error(`${file} 中 modelProviders.${name}.set 必须是字符串到字符串的对象`)
    const profile: CustomModelProvider = {
      set: set as Record<string, string>,
      clear: p['clear'] === undefined ? [] : stringList(p['clear'], `${file} 中 modelProviders.${name}.clear`),
      secretKeys: p['secretKeys'] === undefined ? [] : stringList(p['secretKeys'], `${file} 中 modelProviders.${name}.secretKeys`)
    }
    validateCustomProfile(name, profile)
    out[name] = profile
  }
  return out
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN_SESSION_ENV_RE = /^(ANTHROPIC_|CLAUDE_)|TOKEN|SECRET|KEY|PASSWORD/i

function parseSessionEnv(raw: unknown, file: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 sessionEnv 必须是对象`)
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(raw)) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`${file} 中 sessionEnv 的键 ${k} 不是合法的环境变量名`)
    if (FORBIDDEN_SESSION_ENV_RE.test(k)) throw new Error(`${file} 中 sessionEnv 不允许键 ${k}（只能放非敏感配置）`)
    if (typeof val !== 'string') throw new Error(`${file} 中 sessionEnv.${k} 必须是字符串`)
    out[k] = val
  }
  return out
}

/** 校验解析后的 settings.json 内容（只认已知字段，未知字段忽略）；不合法抛出带文件路径的错误。 */
export function parseSettings(parsed: unknown, file: string): AppSettings {
  if (!isRecord(parsed)) throw new Error(`${file} 必须是 JSON 对象`)
  const { hangGuard, claudePath, mcpPort, selfProject, notifications, autoUpdate, hotUpdate, signingNoticeDismissed, releaseBranch, taskReviewIntervalMin, gitAutoFetchMin, watchdog, contextWindow, costPrices, defaultModel, recentCustomModels, terminal, modelProviders, sessionEnv, autoRestartStaleSessions, backgroundStatusLine, showActivity, coordinator, coordinatorResources, coordinatorSlot, disabledSessionPlugins, preventIdleSleep, sleepGuardNotBeforeHours, longRunExclude, agentsPoll, terminalAttach, dispatch, runMode, triageRouter, jevConfidence, mainEntryView, archiveDir, modelProfiles, defaultModelProvider, defaultModelProfile, smartProfiles } = parsed
  if (claudePath !== undefined && (typeof claudePath !== 'string' || claudePath === '')) {
    throw new Error(`${file} 中 claudePath 必须是非空字符串`)
  }
  if (mcpPort !== undefined && (typeof mcpPort !== 'number' || !Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535)) {
    throw new Error(`${file} 中 mcpPort 必须是 1-65535 的整数`)
  }
  if (selfProject !== undefined && (typeof selfProject !== 'string' || selfProject === '')) {
    throw new Error(`${file} 中 selfProject 必须是非空字符串`)
  }
  if (notifications !== undefined && typeof notifications !== 'boolean') {
    throw new Error(`${file} 中 notifications 必须是布尔值`)
  }
  if (autoUpdate !== undefined && typeof autoUpdate !== 'boolean') {
    throw new Error(`${file} 中 autoUpdate 必须是布尔值`)
  }
  if (hotUpdate !== undefined && typeof hotUpdate !== 'boolean') {
    throw new Error(`${file} 中 hotUpdate 必须是布尔值`)
  }
  if (signingNoticeDismissed !== undefined && typeof signingNoticeDismissed !== 'boolean') {
    throw new Error(`${file} 中 signingNoticeDismissed 必须是布尔值`)
  }
  if (releaseBranch !== undefined && (typeof releaseBranch !== 'string' || releaseBranch === '')) {
    throw new Error(`${file} 中 releaseBranch 必须是非空字符串`)
  }
  if (taskReviewIntervalMin !== undefined && (typeof taskReviewIntervalMin !== 'number' || !Number.isInteger(taskReviewIntervalMin) || taskReviewIntervalMin < 0)) {
    throw new Error(`${file} 中 taskReviewIntervalMin 必须是非负整数（分钟，0 = 关闭）`)
  }
  if (gitAutoFetchMin !== undefined && (typeof gitAutoFetchMin !== 'number' || !Number.isInteger(gitAutoFetchMin) || gitAutoFetchMin < 0)) {
    throw new Error(`${file} 中 gitAutoFetchMin 必须是非负整数（分钟，0 = 关闭）`)
  }
  if (longRunExclude !== undefined && (!Array.isArray(longRunExclude) || longRunExclude.some((x) => typeof x !== 'string' || x === ''))) {
    throw new Error(`${file} 中 longRunExclude 必须是非空字符串数组`)
  }
  if (archiveDir !== undefined && (typeof archiveDir !== 'string' || !isAbsolute(archiveDir))) {
    throw new Error(`${file} 中 archiveDir 必须是绝对路径`)
  }
  if (runMode !== undefined && !isRunMode(runMode)) {
    throw new Error(`${file} 中 runMode 必须是 "default"、"poor" 或 "efficiency"`)
  }
  if (triageRouter !== undefined && !isTriageRouter(triageRouter)) {
    throw new Error(`${file} 中 triageRouter 必须是 "haiku" 或 "jev"`)
  }
  if (mainEntryView !== undefined && !isMainEntryView(mainEntryView)) {
    throw new Error(`${file} 中 mainEntryView 必须是 "timeline" 或 "grouped"`)
  }
  if (jevConfidence !== undefined && !isJevConfidence(jevConfidence)) {
    throw new Error(`${file} 中 jevConfidence 必须是 ${MIN_JEV_CONFIDENCE}–${MAX_JEV_CONFIDENCE} 之间的数`)
  }
  if (hangGuard !== undefined && typeof hangGuard !== 'boolean') {
    throw new Error(`${file} 中 hangGuard 必须是布尔值`)
  }
  if (preventIdleSleep !== undefined && typeof preventIdleSleep !== 'boolean') {
    throw new Error(`${file} 中 preventIdleSleep 必须是布尔值`)
  }
  if (sleepGuardNotBeforeHours !== undefined && (typeof sleepGuardNotBeforeHours !== 'number' || !Number.isFinite(sleepGuardNotBeforeHours) || sleepGuardNotBeforeHours < 0)) {
    throw new Error(`${file} 中 sleepGuardNotBeforeHours 必须是非负数（小时）`)
  }
  if (showActivity !== undefined && typeof showActivity !== 'boolean') {
    throw new Error(`${file} 中 showActivity 必须是布尔值`)
  }
  if (coordinator !== undefined && typeof coordinator !== 'boolean') {
    throw new Error(`${file} 中 coordinator 必须是布尔值`)
  }
  if (coordinatorResources !== undefined && typeof coordinatorResources !== 'boolean') {
    throw new Error(`${file} 中 coordinatorResources 必须是布尔值`)
  }
  if (coordinatorSlot !== undefined && !(MODEL_SLOTS as readonly unknown[]).includes(coordinatorSlot)) {
    throw new Error(`${file} 中 coordinatorSlot 必须是 ${MODEL_SLOTS.join(' / ')}`)
  }
  if (backgroundStatusLine !== undefined && typeof backgroundStatusLine !== 'boolean') {
    throw new Error(`${file} 中 backgroundStatusLine 必须是布尔值`)
  }
  if (disabledSessionPlugins !== undefined && (!Array.isArray(disabledSessionPlugins) || disabledSessionPlugins.some((x) => typeof x !== 'string' || !PLUGIN_ID_RE.test(x)))) {
    throw new Error(`${file} 中 disabledSessionPlugins 必须是 name@marketplace 形式的字符串数组`)
  }
  if (autoRestartStaleSessions !== undefined && typeof autoRestartStaleSessions !== 'boolean') {
    throw new Error(`${file} 中 autoRestartStaleSessions 必须是布尔值`)
  }
  for (const [key, v] of [['defaultModelProvider', defaultModelProvider], ['defaultModelProfile', defaultModelProfile]] as const) {
    if (v !== undefined && (typeof v !== 'string' || v.trim() === '' || v.length > 100 || v.startsWith('@'))) throw new Error(`${file} 中 ${key} 必须是非空名称，且不能以 @ 开头`)
  }
  if (defaultModel !== undefined && (typeof defaultModel !== 'string' || !MODEL_RE.test(defaultModel))) {
    throw new Error(`${file} 中 defaultModel 不是合法的模型名`)
  }
  if (recentCustomModels !== undefined && (!Array.isArray(recentCustomModels) || recentCustomModels.some((x) => typeof x !== 'string'))) {
    throw new Error(`${file} 中 recentCustomModels 必须是字符串数组`)
  }
  return {
    claudePath,
    mcpPort,
    selfProject,
    notifications,
    autoUpdate,
    hotUpdate,
    signingNoticeDismissed,
    releaseBranch,
    taskReviewIntervalMin,
    gitAutoFetchMin,
    watchdog: parseWatchdog(watchdog, file),
    contextWindow: parseContextWindow(contextWindow, file),
    costPrices: parseCostPrices(costPrices, file),
    defaultModel,
    // TK-217：列表由 app 自动维护，手改的预设别名 / 非法模型名在这里静默过滤，不阻塞整个设置加载
    recentCustomModels: recentCustomModels === undefined ? undefined : normalizeRecentCustomModels(recentCustomModels),
    autoRestartStaleSessions,
    backgroundStatusLine,
    showActivity,
    coordinator,
    coordinatorResources,
    coordinatorSlot: coordinatorSlot as ModelSlot | undefined,
    disabledSessionPlugins,
    preventIdleSleep,
    hangGuard,
    sleepGuardNotBeforeHours,
    longRunExclude,
    agentsPoll: parseAgentsPoll(agentsPoll, file),
    terminalAttach: parseTerminalAttach(terminalAttach, file),
    dispatch: parseDispatch(dispatch, file),
    runMode,
    triageRouter,
    jevConfidence,
    mainEntryView,
    archiveDir,
    terminal: parseTerminal(terminal, file),
    modelProviders: parseModelProviders(modelProviders, file),
    sessionEnv: parseSessionEnv(sessionEnv, file),
    // 模型 Profile（TK-278）：加载时整体校验，不合法直接报错（配置损坏应让用户看到，而不是静默回退）
    modelProfiles: modelProfiles === undefined ? undefined : normalizeModelProfiles(modelProfiles, `${file} 中 modelProfiles`),
    // 智能 Profile（TK-333）：映射目标必须是已有的静态 Profile
    smartProfiles:
      smartProfiles === undefined
        ? undefined
        : normalizeSmartProfiles(smartProfiles, new Set(Object.keys(modelProfiles === undefined ? {} : normalizeModelProfiles(modelProfiles, `${file} 中 modelProfiles`))), `${file} 中 smartProfiles`),
    defaultModelProvider,
    defaultModelProfile
  } as AppSettings
}

const settingsFile = (dataDir: string): string => join(dataDir, 'settings.json')

function readRaw(dataDir: string): Record<string, unknown> {
  const file = settingsFile(dataDir)
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw new Error(`解析 ${file} 失败（JSON 损坏）：${errMsg(e)}`, { cause: e })
  }
  if (!isRecord(parsed)) throw new Error(`${file} 必须是 JSON 对象`)
  // 数据迁移（先备份再原子改写，幂等）：env profile → Model Provider 改名（TK-285）；槽位 modelProvider 必填（TK-288）
  const renamed = migrateSettingsRaw(parsed)
  const slotted = migrateSlotProviders(renamed.raw, readProjectSlotInfos(dataDir))
  const migrated = slotted.raw
  if (renamed.changed || slotted.changed) {
    const backup = backupBeforeMigration(file)
    const tmp = `${file}.migrating`
    writeFileSync(tmp, `${JSON.stringify(migrated, null, 2)}\n`)
    renameSync(tmp, file)
    if (renamed.changed) console.log(`[迁移] ${file}：envProfiles / envProfile 已迁移为 modelProviders / modelProvider（备份 ${backup}）`)
    if (slotted.changed) console.log(`[迁移] ${file}：Profile 槽位缺少的 modelProvider 已补全（备份 ${backup}）`)
    for (const n of slotted.notes) console.warn(`[迁移] ${n}`)
  }
  return migrated
}

/** 历史数据迁移结果（TK-206）：值只在内存里传递，用于写入密钥库，不进日志。 */
export interface ModelProviderMigration {
  /** 被清理的 profile 名 */
  profiles: string[]
  /** 从不合法的 `KEY=value` 项里取出的密钥值（变量名 → 值，仅来自 secretKeys） */
  secrets: Record<string, string>
  /** 清理掉的项数 */
  dropped: number
}

/**
 * 清理 settings.json 里 modelProviders 的 clear / secretKeys：把 `KEY=value` 之类的不合法项剔除（早期版本在“密钥变量”框误填
 * `KEY=token` 时会把整行当变量名存下来）。`KEY=value` 保留 KEY 并把 value 交给调用方写入密钥库；其余丢弃。不修改入参。
 */
export function sanitizeRawModelProviders(raw: Record<string, unknown>): { raw: Record<string, unknown>; migration: ModelProviderMigration | undefined } {
  const profiles = raw['modelProviders']
  if (!isRecord(profiles)) return { raw, migration: undefined }
  const migration: ModelProviderMigration = { profiles: [], secrets: {}, dropped: 0 }
  const out: Record<string, unknown> = {}
  for (const [name, p] of Object.entries(profiles)) {
    if (!isRecord(p) || !Array.isArray(p['secretKeys'] ?? []) || !Array.isArray(p['clear'] ?? [])) {
      out[name] = p
      continue
    }
    const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    const secrets = sanitizeEnvNameList(strs(p['secretKeys']))
    const clear = sanitizeEnvNameList(strs(p['clear']))
    const setKeys = isRecord(p['set']) ? Object.keys(p['set']) : []
    // 清理后可能与另一个列表重名（校验不允许同一变量出现在多个列表里）：以密钥为准
    const clearNames = clear.names.filter((k) => !secrets.names.includes(k) && !setKeys.includes(k))
    const dropped = secrets.dropped + clear.dropped
    if (dropped === 0 && clearNames.length === clear.names.length) {
      out[name] = p
      continue
    }
    migration.profiles.push(name)
    migration.dropped += dropped
    Object.assign(migration.secrets, secrets.moved) // clear 里的值不是密钥，直接丢弃
    out[name] = { ...p, clear: clearNames, secretKeys: secrets.names }
  }
  return migration.profiles.length === 0 ? { raw, migration: undefined } : { raw: { ...raw, modelProviders: out }, migration }
}

/**
 * 同步读取 settings.json（启动早期、app ready 之前调用）；不存在返回 {}，格式错误抛出。
 * modelProviders 里历史遗留的不合法变量名会先清理（内存里立即生效），并通过 onMigrate 交给调用方写入密钥库与落盘（TK-206）。
 */
export function loadSettings(dataDir: string, onMigrate?: (m: ModelProviderMigration) => void): AppSettings {
  const { raw, migration } = sanitizeRawModelProviders(readRaw(dataDir))
  if (migration) onMigrate?.(migration)
  return stripUndefined(parseSettings(raw, settingsFile(dataDir)))
}

function stripUndefined(s: AppSettings): AppSettings {
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) as AppSettings
}

/**
 * 把补丁合并进 settings.json：补丁里的值为 null 表示删除该项（恢复默认）；文件中补丁没涉及的项（含未知项）原样保留。
 * 合并结果先整体校验再原子写入，校验失败不改文件。返回合并后生效的设置。
 */
export async function saveSettings(dataDir: string, patch: SettingsPatch): Promise<AppSettings> {
  const file = settingsFile(dataDir)
  const merged: Record<string, unknown> = { ...sanitizeRawModelProviders(readRaw(dataDir)).raw } // 磁盘上历史遗留的不合法项不应阻塞保存
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete merged[k]
    else if (v !== undefined) merged[k] = v
  }
  const effective = stripUndefined(parseSettings(merged, file))
  await writeFileAtomic(file, `${JSON.stringify(merged, null, 2)}\n`)
  return effective
}

/** 项目归档压缩包目录（D-69）：设置 archiveDir，空 = `<数据目录>/archives/`。 */
export function resolveArchiveDir(settings: Pick<AppSettings, 'archiveDir'>, dataDir: string): string {
  const dir = settings.archiveDir?.trim()
  return dir ? dir : join(dataDir, 'archives')
}

/** 各设置项修改后的生效方式（界面据此标注）。 */
export const SETTING_EFFECTS: Record<string, SettingEffect> = {
  notifications: 'restart-app',
  autoUpdate: 'restart-app',
  hotUpdate: 'immediate',
  signingNoticeDismissed: 'immediate',
  releaseBranch: 'restart-app',
  selfProject: 'restart-app',
  claudePath: 'restart-app',
  mcpPort: 'restart-app',
  watchdog: 'restart-app',
  autoRestartStaleSessions: 'immediate',
  backgroundStatusLine: 'sessions',
  showActivity: 'immediate',
  coordinator: 'immediate',
  coordinatorResources: 'immediate',
  coordinatorSlot: 'immediate',
  disabledSessionPlugins: 'sessions',
  preventIdleSleep: 'immediate',
  hangGuard: 'immediate',
  sleepGuardNotBeforeHours: 'immediate',
  longRunExclude: 'immediate',
  agentsPoll: 'restart-app',
  terminalAttach: 'immediate',
  dispatch: 'immediate',
  runMode: 'immediate',
  triageRouter: 'immediate',
  jevConfidence: 'immediate',
  mainEntryView: 'immediate',
  archiveDir: 'immediate',
  contextWindow: 'sessions',
  costPrices: 'immediate',
  taskReviewIntervalMin: 'immediate',
  gitAutoFetchMin: 'immediate',
  defaultModel: 'immediate',
  recentCustomModels: 'immediate',
  terminal: 'immediate',
  modelProviders: 'sessions',
  modelProfiles: 'sessions',
  defaultModelProvider: 'sessions',
  defaultModelProfile: 'sessions',
  smartProfiles: 'sessions',
  // 登录 shell 环境与 sessionEnv 只在 app 启动时合并一次
  sessionEnv: 'restart-app'
}
