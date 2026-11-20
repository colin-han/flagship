import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SettingEffect } from '../shared/ipc'
import type { AppSettings, CustomEnvProfile, SettingsPatch, WatchdogThresholds } from '../shared/types'
import { PLUGIN_ID_RE } from '../shared/sessionPlugins'
import { validateCustomProfile } from './session/envProfile'
import { writeFileAtomic } from './store/atomicFile'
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

function parseEnvProfiles(raw: unknown, file: string): Record<string, CustomEnvProfile> | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new Error(`${file} 中 envProfiles 必须是对象`)
  const out: Record<string, CustomEnvProfile> = {}
  for (const [name, p] of Object.entries(raw)) {
    if (!isRecord(p)) throw new Error(`${file} 中 envProfiles.${name} 必须是对象`)
    const set = p['set'] === undefined ? {} : p['set']
    if (!isRecord(set) || Object.values(set).some((v) => typeof v !== 'string')) throw new Error(`${file} 中 envProfiles.${name}.set 必须是字符串到字符串的对象`)
    const profile: CustomEnvProfile = {
      set: set as Record<string, string>,
      clear: p['clear'] === undefined ? [] : stringList(p['clear'], `${file} 中 envProfiles.${name}.clear`),
      secretKeys: p['secretKeys'] === undefined ? [] : stringList(p['secretKeys'], `${file} 中 envProfiles.${name}.secretKeys`)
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
  const { claudePath, mcpPort, selfProject, notifications, autoUpdate, hotUpdate, releaseBranch, taskReviewIntervalMin, gitAutoFetchMin, watchdog, contextWindow, costPrices, defaultModel, terminal, envProfiles, sessionEnv, autoRestartStaleSessions, backgroundStatusLine, disabledSessionPlugins, preventIdleSleep, sleepGuardNotBeforeHours, longRunExclude, agentsPoll, terminalAttach, dispatch } = parsed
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
  if (preventIdleSleep !== undefined && typeof preventIdleSleep !== 'boolean') {
    throw new Error(`${file} 中 preventIdleSleep 必须是布尔值`)
  }
  if (sleepGuardNotBeforeHours !== undefined && (typeof sleepGuardNotBeforeHours !== 'number' || !Number.isFinite(sleepGuardNotBeforeHours) || sleepGuardNotBeforeHours < 0)) {
    throw new Error(`${file} 中 sleepGuardNotBeforeHours 必须是非负数（小时）`)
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
  if (defaultModel !== undefined && (typeof defaultModel !== 'string' || !MODEL_RE.test(defaultModel))) {
    throw new Error(`${file} 中 defaultModel 不是合法的模型名`)
  }
  return {
    claudePath,
    mcpPort,
    selfProject,
    notifications,
    autoUpdate,
    hotUpdate,
    releaseBranch,
    taskReviewIntervalMin,
    gitAutoFetchMin,
    watchdog: parseWatchdog(watchdog, file),
    contextWindow: parseContextWindow(contextWindow, file),
    costPrices: parseCostPrices(costPrices, file),
    defaultModel,
    autoRestartStaleSessions,
    backgroundStatusLine,
    disabledSessionPlugins,
    preventIdleSleep,
    sleepGuardNotBeforeHours,
    longRunExclude,
    agentsPoll: parseAgentsPoll(agentsPoll, file),
    terminalAttach: parseTerminalAttach(terminalAttach, file),
    dispatch: parseDispatch(dispatch, file),
    terminal: parseTerminal(terminal, file),
    envProfiles: parseEnvProfiles(envProfiles, file),
    sessionEnv: parseSessionEnv(sessionEnv, file)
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
  return parsed
}

/** 同步读取 settings.json（启动早期、app ready 之前调用）；不存在返回 {}，格式错误抛出。 */
export function loadSettings(dataDir: string): AppSettings {
  return stripUndefined(parseSettings(readRaw(dataDir), settingsFile(dataDir)))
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
  const merged: Record<string, unknown> = { ...readRaw(dataDir) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete merged[k]
    else if (v !== undefined) merged[k] = v
  }
  const effective = stripUndefined(parseSettings(merged, file))
  await writeFileAtomic(file, `${JSON.stringify(merged, null, 2)}\n`)
  return effective
}

/** 各设置项修改后的生效方式（界面据此标注）。 */
export const SETTING_EFFECTS: Record<string, SettingEffect> = {
  notifications: 'restart-app',
  autoUpdate: 'restart-app',
  hotUpdate: 'immediate',
  releaseBranch: 'restart-app',
  selfProject: 'restart-app',
  claudePath: 'restart-app',
  mcpPort: 'restart-app',
  watchdog: 'restart-app',
  autoRestartStaleSessions: 'immediate',
  backgroundStatusLine: 'sessions',
  disabledSessionPlugins: 'sessions',
  preventIdleSleep: 'immediate',
  sleepGuardNotBeforeHours: 'immediate',
  longRunExclude: 'immediate',
  agentsPoll: 'restart-app',
  terminalAttach: 'immediate',
  dispatch: 'immediate',
  contextWindow: 'sessions',
  costPrices: 'immediate',
  taskReviewIntervalMin: 'immediate',
  gitAutoFetchMin: 'immediate',
  defaultModel: 'immediate',
  terminal: 'immediate',
  envProfiles: 'sessions',
  // 登录 shell 环境与 sessionEnv 只在 app 启动时合并一次
  sessionEnv: 'restart-app'
}
