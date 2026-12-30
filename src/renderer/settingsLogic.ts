import type { ConnectionResult, SettingsView } from '@shared/ipc'
import type { ModelPrice } from '@shared/cost'
import type { CustomModelProvider, SettingsPatch, WatchdogThresholds } from '@shared/types'
import { isEnvName, maskEnvLine, splitEnvAssignment } from '@shared/envNames'
import { DEFAULT_RUN_MODE, type RunMode } from '@shared/dispatchRules'
import { DEFAULT_MAIN_ENTRY_VIEW, type MainEntryView } from '@shared/conversationGroups'
import { DEFAULT_TRIAGE_ROUTER, MAX_JEV_CONFIDENCE, MIN_JEV_CONFIDENCE, type TriageRouter } from '@shared/triageRouter'
import { DEFAULT_DISABLED_SESSION_PLUGINS, disabledSessionPlugins, PLUGIN_ID_RE } from '@shared/sessionPlugins'

export const WATCHDOG_FIELDS: Array<{ key: Exclude<keyof WatchdogThresholds, 'enabled'>; label: string; unit: string }> = [
  { key: 'intervalSec', label: '巡检间隔', unit: '秒' },
  { key: 'stuckBusyMin', label: '忙碌多久才可能算卡住', unit: '分钟' },
  { key: 'stuckSilentMin', label: '无输出多久才算卡住', unit: '分钟' },
  { key: 'offlineMin', label: '离线 / 失败多久后告警', unit: '分钟' },
  { key: 'dirtyMin', label: '集成目录不干净多久后告警', unit: '分钟' },
  { key: 'dedupeMin', label: '同一问题多久内不重复告警', unit: '分钟' },
  { key: 'mcpFailures', label: 'MCP 自检连续失败几次后告警', unit: '次' },
  { key: 'taskOwnerOfflineMin', label: '任务负责人离线多久后告警', unit: '分钟' },
  { key: 'taskMultiInProgress', label: '同一负责人同时进行几个任务时告警', unit: '个' },
  { key: 'taskReviewMergedMin', label: '任务分支已合入但仍在 review 多久没有合并结果时告警', unit: '分钟' },
  { key: 'taskReviewStaleMin', label: '任务在 review 多久没有合并结果时告警', unit: '分钟' },
  { key: 'discussionAnsweredMin', label: '讨论停在“已回答”多久后提醒订阅者处理', unit: '分钟' },
  { key: 'discussionNeedsUserMin', label: '讨论停在“等待回答”多久后提醒 architect 催问或关闭', unit: '分钟' },
  { key: 'mergeStaleMin', label: '合并进行多久后提示“合并长时间未完成”', unit: '分钟' },
  { key: 'longRunMin', label: '会话下的命令运行多久后显示为长时间运行', unit: '分钟' },
  { key: 'overloadFactor', label: '系统过载：load average 超过 CPU 核数的几倍', unit: '倍' },
  { key: 'overloadMin', label: '系统过载：持续多久才提示', unit: '分钟' }
]

/** 设置表单（数值用字符串，空串 = 恢复默认）。 */
export interface SettingsForm {
  notifications: boolean
  autoUpdate: boolean
  hotUpdate: boolean
  autoRestartStaleSessions: boolean
  backgroundStatusLine: boolean
  showActivity: boolean
  coordinator: boolean
  coordinatorResources: boolean
  /** 会话中禁用的插件，一行一个 */
  disabledPlugins: string
  preventIdleSleep: boolean
  hangGuard: boolean
  /** 运行模式（TK-365） */
  runMode: RunMode
  triageRouter: TriageRouter
  mainEntryView: MainEntryView
  jevConfidence: string
  sleepGuardNotBeforeHours: string
  selfProject: string
  releaseBranch: string
  claudePath: string
  /** 项目归档压缩包目录（D-69）；空 = 默认 <数据目录>/archives/ */
  archiveDir: string
  mcpPort: string
  defaultModel: string
  taskReviewIntervalMin: string
  gitAutoFetchMin: string
  watchdogEnabled: boolean
  watchdog: Record<string, string>
  fontSize: string
  lineHeight: string
}

export function formOf(view: SettingsView): SettingsForm {
  const s = view.settings
  return {
    notifications: s.notifications ?? true,
    autoUpdate: s.autoUpdate ?? true,
    hotUpdate: s.hotUpdate ?? true,
    autoRestartStaleSessions: s.autoRestartStaleSessions ?? true,
    backgroundStatusLine: s.backgroundStatusLine ?? false,
    showActivity: s.showActivity ?? true,
    coordinator: s.coordinator ?? false,
    coordinatorResources: s.coordinatorResources ?? false,
    disabledPlugins: disabledSessionPlugins(s.disabledSessionPlugins).join('\n'),
    preventIdleSleep: s.preventIdleSleep ?? true,
    hangGuard: s.hangGuard ?? true,
    runMode: s.runMode ?? DEFAULT_RUN_MODE,
    triageRouter: s.triageRouter ?? DEFAULT_TRIAGE_ROUTER,
    mainEntryView: s.mainEntryView ?? DEFAULT_MAIN_ENTRY_VIEW,
    jevConfidence: s.jevConfidence === undefined ? '' : String(s.jevConfidence),
    sleepGuardNotBeforeHours: s.sleepGuardNotBeforeHours === undefined ? '' : String(s.sleepGuardNotBeforeHours),
    selfProject: s.selfProject ?? '',
    releaseBranch: s.releaseBranch ?? '',
    claudePath: s.claudePath ?? '',
    archiveDir: s.archiveDir ?? '',
    mcpPort: s.mcpPort === undefined ? '' : String(s.mcpPort),
    defaultModel: s.defaultModel ?? '',
    taskReviewIntervalMin: s.taskReviewIntervalMin === undefined ? '' : String(s.taskReviewIntervalMin),
    gitAutoFetchMin: s.gitAutoFetchMin === undefined ? '' : String(s.gitAutoFetchMin),
    watchdogEnabled: s.watchdog?.enabled ?? true,
    watchdog: Object.fromEntries(WATCHDOG_FIELDS.map((f) => [f.key, s.watchdog?.[f.key] === undefined ? '' : String(s.watchdog[f.key])])),
    fontSize: s.terminal?.fontSize === undefined ? '' : String(s.terminal.fontSize),
    lineHeight: s.terminal?.lineHeight === undefined ? '' : String(s.terminal.lineHeight)
  }
}

export type FieldErrors = Partial<Record<string, string>>

function num(raw: string, label: string, errors: FieldErrors, key: string, ok: (n: number) => boolean, hint: string): number | undefined {
  const t = raw.trim()
  if (t === '') return undefined
  const n = Number(t)
  if (!Number.isFinite(n) || !ok(n)) {
    errors[key] = `${label}${hint}`
    return undefined
  }
  return n
}

/** 校验表单并生成只含变化项的补丁（空串 → null = 恢复默认）；有错误时 patch 为空。 */
export function buildPatch(view: SettingsView, f: SettingsForm): { patch: SettingsPatch; errors: FieldErrors } {
  const errors: FieldErrors = {}
  const cur = view.settings
  const patch: SettingsPatch = {}
  const lim = view.limits.terminal

  const mcpPort = num(f.mcpPort, '端口', errors, 'mcpPort', (n) => Number.isInteger(n) && n >= 1 && n <= 65535, '必须是 1-65535 的整数')
  const review = num(f.taskReviewIntervalMin, '走查间隔', errors, 'taskReviewIntervalMin', (n) => Number.isInteger(n) && n >= 0, '必须是非负整数（分钟，0 = 关闭）')
  const sleepHours = num(f.sleepGuardNotBeforeHours, '暂停任务的计入阈值', errors, 'sleepGuardNotBeforeHours', (n) => n >= 0, '必须是非负数（小时）')
  const gitFetch = num(f.gitAutoFetchMin, '自动 fetch 间隔', errors, 'gitAutoFetchMin', (n) => Number.isInteger(n) && n >= 0, '必须是非负整数（分钟，0 = 关闭）')
  const fontSize = num(f.fontSize, '字号', errors, 'fontSize', (n) => n >= lim.fontSize.min && n <= lim.fontSize.max, `必须在 ${lim.fontSize.min}-${lim.fontSize.max} 之间`)
  const lineHeight = num(f.lineHeight, '行高', errors, 'lineHeight', (n) => n >= lim.lineHeight.min && n <= lim.lineHeight.max, `必须在 ${lim.lineHeight.min}-${lim.lineHeight.max} 之间`)
  const jevConfidence = num(f.jevConfidence, 'Jev 置信度阈值', errors, 'jevConfidence', (n) => n >= MIN_JEV_CONFIDENCE && n <= MAX_JEV_CONFIDENCE, `必须在 ${MIN_JEV_CONFIDENCE}–${MAX_JEV_CONFIDENCE} 之间`)
  const wd: Record<string, number | boolean> = {}
  for (const w of WATCHDOG_FIELDS) {
    const n = num(f.watchdog[w.key] ?? '', w.label, errors, `watchdog.${w.key}`, (v) => v > 0, '必须是正数')
    if (n !== undefined) wd[w.key] = n
  }
  if (!f.watchdogEnabled) wd['enabled'] = false
  if (f.defaultModel.trim() !== '' && !/^[A-Za-z0-9][\w.:[\]-]{0,99}$/.test(f.defaultModel.trim())) errors['defaultModel'] = '模型名不合法'
  const plugins = [...new Set(f.disabledPlugins.split('\n').map((l) => l.trim()).filter((l) => l !== ''))]
  const badPlugin = plugins.find((p) => !PLUGIN_ID_RE.test(p))
  if (badPlugin !== undefined) errors['disabledPlugins'] = `插件名 ${badPlugin} 不合法，应为 name@marketplace`
  if (f.archiveDir.trim() !== '' && !f.archiveDir.trim().startsWith('/') && !/^[A-Za-z]:[\\/]/.test(f.archiveDir.trim())) errors['archiveDir'] = '归档目录必须是绝对路径'
  if (Object.keys(errors).length > 0) return { patch: {}, errors }

  const text = (key: 'selfProject' | 'claudePath' | 'defaultModel' | 'archiveDir', v: string): void => {
    const next = v.trim() === '' ? undefined : v.trim()
    if (next !== cur[key]) patch[key] = next ?? null
  }
  if (f.notifications !== (cur.notifications ?? true)) patch.notifications = f.notifications === true ? null : false
  if (f.autoUpdate !== (cur.autoUpdate ?? true)) patch.autoUpdate = f.autoUpdate === true ? null : false
  if (f.hotUpdate !== (cur.hotUpdate ?? true)) patch.hotUpdate = f.hotUpdate === true ? null : false
  if (f.autoRestartStaleSessions !== (cur.autoRestartStaleSessions ?? true)) patch.autoRestartStaleSessions = f.autoRestartStaleSessions === true ? null : false
  if (f.hangGuard !== (cur.hangGuard ?? true)) patch.hangGuard = f.hangGuard === true ? null : false
  if (f.preventIdleSleep !== (cur.preventIdleSleep ?? true)) patch.preventIdleSleep = f.preventIdleSleep === true ? null : false
  if (f.runMode !== (cur.runMode ?? DEFAULT_RUN_MODE)) patch.runMode = f.runMode === DEFAULT_RUN_MODE ? null : f.runMode
  if (f.triageRouter !== (cur.triageRouter ?? DEFAULT_TRIAGE_ROUTER)) patch.triageRouter = f.triageRouter === DEFAULT_TRIAGE_ROUTER ? null : f.triageRouter
  if (f.mainEntryView !== (cur.mainEntryView ?? DEFAULT_MAIN_ENTRY_VIEW)) patch.mainEntryView = f.mainEntryView === DEFAULT_MAIN_ENTRY_VIEW ? null : f.mainEntryView
  if (jevConfidence !== cur.jevConfidence) patch.jevConfidence = jevConfidence ?? null
  if (sleepHours !== cur.sleepGuardNotBeforeHours) patch.sleepGuardNotBeforeHours = sleepHours ?? null
  if (f.showActivity !== (cur.showActivity ?? true)) patch.showActivity = f.showActivity === true ? null : false
  if (f.coordinator !== (cur.coordinator ?? false)) patch.coordinator = f.coordinator === true ? true : null
  if (f.coordinatorResources !== (cur.coordinatorResources ?? false)) patch.coordinatorResources = f.coordinatorResources === true ? true : null
  if (f.backgroundStatusLine !== (cur.backgroundStatusLine ?? false)) patch.backgroundStatusLine = f.backgroundStatusLine === true ? true : null
  if (JSON.stringify(plugins) !== JSON.stringify(disabledSessionPlugins(cur.disabledSessionPlugins))) {
    patch.disabledSessionPlugins = JSON.stringify(plugins) === JSON.stringify(DEFAULT_DISABLED_SESSION_PLUGINS) ? null : plugins
  }
  text('selfProject', f.selfProject)
  text('claudePath', f.claudePath)
  text('archiveDir', f.archiveDir)
  text('defaultModel', f.defaultModel)
  if (mcpPort !== cur.mcpPort) patch.mcpPort = mcpPort ?? null
  if (review !== cur.taskReviewIntervalMin) patch.taskReviewIntervalMin = review ?? null
  if (gitFetch !== cur.gitAutoFetchMin) patch.gitAutoFetchMin = gitFetch ?? null
  if (JSON.stringify(sorted(wd)) !== JSON.stringify(sorted({ ...cur.watchdog }))) patch.watchdog = Object.keys(wd).length > 0 ? (wd as SettingsPatch['watchdog']) : null
  const term = { ...(fontSize === undefined ? {} : { fontSize }), ...(lineHeight === undefined ? {} : { lineHeight }) }
  if (JSON.stringify(sorted(term)) !== JSON.stringify(sorted({ ...cur.terminal }))) patch.terminal = Object.keys(term).length > 0 ? term : null
  return { patch, errors }
}

function sorted(o: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
}

// ---- Model Provider 文本编辑 ----

export interface ProfileText {
  set: string
  clear: string
  secrets: string
}

export function profileToText(p: CustomModelProvider): ProfileText {
  return {
    set: Object.entries(p.set)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
    clear: p.clear.join('\n'),
    secrets: p.secretKeys.join('\n')
  }
}

const lines = (t: string): string[] =>
  t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))

/** 变量名列表（置空 / 密钥）的校验：每行必须是合法变量名。`KEY=value` 的错误只提 KEY，其余的只提行号，绝不带出这一行的内容（可能是 token）。 */
function nameList(t: string, what: string, valueHint: string): { names: string[] } | { error: string } {
  const out: string[] = []
  const ls = lines(t)
  for (const [i, l] of ls.entries()) {
    if (isEnvName(l)) {
      out.push(l)
      continue
    }
    const a = splitEnvAssignment(l)
    return { error: a ? `${what}只写变量名 ${a.name}，${valueHint}` : `${what}第 ${i + 1} 行不是合法的变量名（字母、数字、下划线，不以数字开头）` }
  }
  return { names: out }
}

/** 文本 → profile：set 每行 KEY=value，clear / secrets 每行一个变量名。格式错误返回 error（错误信息不含任何输入的值）。 */
export function parseProfileText(t: ProfileText): { profile: CustomModelProvider } | { error: string } {
  const set: Record<string, string> = {}
  for (const [i, l] of lines(t.set).entries()) {
    const eq = l.indexOf('=')
    if (eq <= 0) return { error: `设置值第 ${i + 1} 行格式应为 KEY=value` }
    const k = l.slice(0, eq).trim()
    if (!isEnvName(k)) return { error: `设置值第 ${i + 1} 行的变量名不合法（字母、数字、下划线，不以数字开头）` }
    if (Object.hasOwn(set, k)) return { error: `变量 ${k} 重复` }
    set[k] = l.slice(eq + 1).trim()
  }
  const clear = nameList(t.clear, '置空变量', '这里不需要值')
  if ('error' in clear) return clear
  const secrets = nameList(t.secrets, '密钥变量', '值请填在下方密钥框')
  if ('error' in secrets) return secrets
  return { profile: { set, clear: clear.names, secretKeys: secrets.names } }
}

/**
 * 用户在“密钥变量”框里粘贴了 `KEY=value`（TK-206）：把 KEY 留在框里、value 取出来（交给密钥值输入框，不显示、不存进设置）。
 * 只处理 KEY 合法的行；其他行原样保留（交给 parseProfileText 报不含内容的错）。moved = 被取出值的行数。
 */
export function splitPastedSecrets(text: string): { text: string; values: Record<string, string>; moved: number } {
  const values: Record<string, string> = {}
  let moved = 0
  const out = text.split('\n').map((raw) => {
    const a = splitEnvAssignment(raw.trim())
    if (!a) return raw
    if (a.value !== '') {
      values[a.name] = a.value
      moved++
    }
    return a.name
  })
  return { text: out.join('\n'), values, moved }
}

/** 新建 / 保存 profile 后要写进密钥库的值：只取仍在密钥变量列表里、且非空的。 */
export function secretWrites(names: readonly string[], values: Readonly<Record<string, string>>): Array<[string, string]> {
  return names.flatMap((n): Array<[string, string]> => (values[n] !== undefined && values[n].trim() !== '' ? [[n, values[n].trim()]] : []))
}

/** 密钥变量在密钥库中是否已配置；展示用的名字一律经 maskEnvLine，不合法的行不会原样出现。 */
export function secretStatus(profile: CustomModelProvider, secretKeys: readonly string[]): Array<{ key: string; present: boolean }> {
  return profile.secretKeys.map((key) => ({ key: maskEnvLine(key), present: isEnvName(key) && secretKeys.includes(key) }))
}

/** 测试连接结果的一行文字：成功带延迟与型号，失败带原因（原因里已去掉密钥）。 */
export function connectionResultText(r: ConnectionResult): string {
  if (r.ok) return `连接成功：${r.model}，HTTP ${r.status ?? 200}，${r.latencyMs} ms`
  return `连接失败：${r.error ?? '未知错误'}${r.latencyMs > 0 ? `（${r.latencyMs} ms）` : ''}`
}

/** 导入时密钥库已有不同的同名密钥会被拒绝并要求确认覆盖：根据错误文案判断是否该弹确认。 */
export const isSecretOverwriteError = (message: string): boolean => message.includes('确认覆盖')

/** 生效方式标注。 */
export const EFFECT_LABEL = { immediate: '立即生效', sessions: '之后启动 / 重启的会话生效', 'restart-app': '重启 app 后生效' } as const

/** 终端实际使用的字号 / 行高：用户设置优先，其次设置视图里的缺省值，最后内置默认。 */
export function terminalFontOf(view: SettingsView | null, fallback: { fontSize: number; lineHeight: number }): { fontSize: number; lineHeight: number } {
  const t = view?.settings.terminal
  const d = view?.defaults.terminal ?? fallback
  return { fontSize: t?.fontSize ?? d.fontSize, lineHeight: t?.lineHeight ?? d.lineHeight }
}

/** 新增 worker / 新项目的 worker 会话预选的模型：用户设置的默认模型，其次设置视图的缺省，最后 sonnet。 */
export function defaultModelOf(view: SettingsView | null): string {
  return view?.settings.defaultModel ?? view?.defaults.defaultModel ?? 'sonnet'
}

// ---- 模型 context 上限与价格（D-31 / TK-198）：文本编辑，一行一个模型 ----

/** context 上限 → 文本：`模型前缀 = token 数`。 */
export function contextModelsToText(models: Record<string, number> | undefined): string {
  return Object.entries(models ?? {})
    .map(([k, v]) => `${k} = ${v}`)
    .join('\n')
}

/** 解析 context 上限文本；空文本 = 恢复默认（undefined）。上限必须是正整数，支持 200k / 1m 写法。 */
export function parseContextModels(text: string): { models?: Record<string, number> } | { error: string } {
  const models: Record<string, number> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const i = line.indexOf('=')
    if (i <= 0) return { error: `“${line}”格式应为 模型前缀 = token 数` }
    const key = line.slice(0, i).trim()
    const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(line.slice(i + 1).trim())
    if (!m || key === '') return { error: `“${line}”的上限不是数字（可写 200000、200k、1m）` }
    const n = Math.round(Number(m[1]) * (m[2] === '' ? 1 : m[2].toLowerCase() === 'k' ? 1_000 : 1_000_000))
    if (!Number.isInteger(n) || n <= 0) return { error: `“${line}”的上限必须是正整数` }
    if (Object.hasOwn(models, key)) return { error: `模型 ${key} 重复` }
    models[key] = n
  }
  return Object.keys(models).length > 0 ? { models } : {}
}

/** 价格覆盖 → 文本：`模型 = 输入 输出 缓存写 缓存读 [CNY]`（每百万 token；缺省美元）。 */
export function pricesToText(prices: Record<string, ModelPrice> | undefined): string {
  return Object.entries(prices ?? {})
    .map(([k, p]) => `${k} = ${p.input} ${p.output} ${p.cacheWrite} ${p.cacheRead}${p.currency === 'CNY' ? ' CNY' : ''}`)
    .join('\n')
}

/** 解析价格文本；空文本 = 清除覆盖（undefined）。同名模型沿用原有的分档价（tiers）。 */
export function parsePrices(text: string, existing?: Record<string, ModelPrice>): { prices?: Record<string, ModelPrice> } | { error: string } {
  const prices: Record<string, ModelPrice> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const i = line.indexOf('=')
    if (i <= 0) return { error: `“${line}”格式应为 模型 = 输入 输出 缓存写 缓存读 [USD|CNY]` }
    const key = line.slice(0, i).trim()
    const parts = line.slice(i + 1).trim().split(/\s+/)
    const last = parts[parts.length - 1].toUpperCase()
    const currency = /^[A-Z]+$/.test(last) ? parts.pop() && last : 'USD'
    if ((currency !== 'USD' && currency !== 'CNY') || parts.length < 2 || parts.length > 4) {
      return { error: `“${line}”需要 2–4 个单价（输入 输出 [缓存写 缓存读]）与可选币种 USD / CNY` }
    }
    const nums = parts.map(Number)
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return { error: `“${line}”的单价必须是非负数` }
    if (Object.hasOwn(prices, key)) return { error: `模型 ${key} 重复` }
    const tiers = existing?.[key]?.tiers
    prices[key] = { input: nums[0], output: nums[1], cacheWrite: nums[2] ?? 0, cacheRead: nums[3] ?? 0, ...(currency === 'CNY' ? { currency: 'CNY' as const } : {}), ...(tiers ? { tiers } : {}) }
  }
  return Object.keys(prices).length > 0 ? { prices } : {}
}


// ---- 模型 context 上限与价格：按 Model Provider 归属（D-53） ----

const PROVIDER_MODEL_KEYS = ['ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']

/** 一个 provider 的模型映射里出现的模型名（去重、去空）。 */
export function providerModels(p: Pick<CustomModelProvider, 'set'>): string[] {
  return [...new Set(PROVIDER_MODEL_KEYS.map((k) => p.set[k]?.trim() ?? '').filter((v) => v !== ''))]
}

/** 上限 / 价格的键（模型前缀）归属哪个 provider：模型名以键开头或键以模型名开头；多个匹配取名字排序靠前的；都不匹配返回 null（归「其他模型」）。 */
export function limitOwner(key: string, providers: Readonly<Record<string, CustomModelProvider>>): string | null {
  for (const name of Object.keys(providers).sort()) {
    if (providerModels(providers[name]).some((m) => m.startsWith(key) || key.startsWith(m))) return name
  }
  return null
}

/** 取出归属 owner 的条目 / 把编辑后的条目并回全量（owner 之外的条目原样保留）。 */
export function scopedEntries<T>(all: Readonly<Record<string, T>> | undefined, owner: string | null, providers: Readonly<Record<string, CustomModelProvider>>): Record<string, T> {
  return Object.fromEntries(Object.entries(all ?? {}).filter(([k]) => limitOwner(k, providers) === owner))
}
export function mergeScoped<T>(all: Readonly<Record<string, T>> | undefined, edited: Readonly<Record<string, T>> | undefined, owner: string | null, providers: Readonly<Record<string, CustomModelProvider>>): Record<string, T> | undefined {
  const kept = Object.fromEntries(Object.entries(all ?? {}).filter(([k]) => limitOwner(k, providers) !== owner))
  const out = { ...kept, ...(edited ?? {}) }
  return Object.keys(out).length > 0 ? out : undefined
}
/** 编辑后的键里不归属当前卡片的（保存后会跑到别的卡片，先拦住并提示）。 */
export function foreignKeys(edited: Readonly<Record<string, unknown>> | undefined, owner: string | null, providers: Readonly<Record<string, CustomModelProvider>>): string[] {
  return Object.keys(edited ?? {}).filter((k) => limitOwner(k, providers) !== owner)
}
