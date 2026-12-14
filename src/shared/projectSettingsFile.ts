import { normalizeExtraPrompts } from './extraPrompts'
import { normalizeMergeChecks } from './mergeChecks'
import { MODEL_SLOTS } from './modelProfiles'
import type { ProjectIcon } from './projectIcon'
import type { MergeChecks } from './mergeChecks'
import type { WorkerTier } from './dispatchRules'
import type { ModelSlot } from './modelProfiles'
import type { CwdKind, ExtraPrompts, ProjectConfig, SessionConfig, WorktreeSetup } from './types'
import { normalizeArtifactDir } from './artifacts'
import { MAX_IDLE_MIN, type AutoHibernate } from './hibernate'

/**
 * 项目设置保存到 git 仓库（D-6 / TK-21）：`.flagship/settings-<主工作分支>.json`。
 * 纯共享层：文件名、可移植字段的序列化 / 解析 / 应用 / 差异；文件读写与提交在主进程。
 * 文件里只有可移植字段——slug、仓库路径、本机运行状态（workerId / disabled 等）一律不进文件；
 * 密钥本来就不在 ProjectConfig 里，序列化结果因此也不会有任何 token / 密钥。
 */

export const SETTINGS_FILE_VERSION = 1

/** 文件名：`.flagship/settings-<主工作分支>.json`，分支名里的 `/` 换成 `_`。 */
export function settingsFileName(mainBranch: string): string {
  return `.flagship/settings-${mainBranch.replace(/\//g, '_')}.json`
}

/** 会话配置里可移植的字段（以 SessionConfig 实际字段为准，逐个判断；workerId / disabled 是本机运行状态）。 */
export interface PortableSessionSettings {
  role: string
  model: string
  modelProvider: string
  cwd: CwdKind
  kind?: 'worker' | 'monitor'
  tier?: WorkerTier
  profileSlot?: ModelSlot
  contextLimit?: number
  displayName?: string
}

/** 项目设置里可移植的字段。 */
export interface PortableProjectSettings {
  name: string
  goal: string
  releaseBranch?: string
  icon?: ProjectIcon
  themeColor?: string
  artifactDir?: string
  worktreeSetup?: WorktreeSetup
  mergeChecks?: MergeChecks
  extraPrompts?: ExtraPrompts
  autoHibernate?: AutoHibernate
  modelProfile?: string
  sessions: PortableSessionSettings[]
}

/** `.flagship/settings-<主工作分支>.json` 的整体结构。 */
export interface ProjectSettingsFile {
  version: number
  savedAt: string
  settings: PortableProjectSettings
}

/** 字段路径层面的差异项（供界面列出会变动的项；local / repo 为截断后的 JSON 摘要）。 */
export interface SettingsDiffEntry {
  path: string
  /** changed = 两侧都有但不同（含一侧缺失）；added = 文件里有、本地没有的会话；removed = 本地有、文件里没有的会话 */
  kind: 'changed' | 'added' | 'removed'
  local?: string
  repo?: string
}

/** 可移植项目字段的固定顺序（稳定的键顺序，避免无意义 diff）。 */
const PROJECT_KEYS = ['name', 'goal', 'releaseBranch', 'icon', 'themeColor', 'artifactDir', 'worktreeSetup', 'mergeChecks', 'extraPrompts', 'autoHibernate', 'modelProfile', 'sessions'] as const
/** 会话可移植字段的固定顺序。 */
const SESSION_KEYS = ['role', 'model', 'modelProvider', 'cwd', 'kind', 'tier', 'profileSlot', 'contextLimit', 'displayName'] as const

/** 按固定键顺序挑出对象里存在的键（undefined 的键不出现）。 */
function pickOrdered<T extends object>(source: T, keys: readonly (keyof T)[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    const v = source[k]
    if (v !== undefined) out[k as string] = v
  }
  return out
}

const compactJson = (v: unknown): string => JSON.stringify(v)

/** 值的摘要（供差异列表展示）：截断到 200 字符。 */
const brief = (v: unknown): string | undefined => {
  if (v === undefined) return undefined
  const s = compactJson(v)
  return s.length > 200 ? `${s.slice(0, 197)}…` : s
}

/** 校验失败：立即抛错（不部分应用），message 直接面向用户。 */
function bad(msg: string): Error {
  return new Error(`设置文件不合法：${msg}`)
}

/** 校验为对象，否则抛错。 */
function asRecord(v: unknown, msg: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad(msg)
  return v as Record<string, unknown>
}

/** 校验为非空字符串，否则抛错。 */
function asStr(v: unknown, msg: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw bad(msg)
  return v
}

/** 可选字符串字段：有则校验类型。 */
function optStr(v: unknown, msg: string): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw bad(msg)
  return v
}

/** 可选枚举字段。 */
function optEnum<T extends string>(v: unknown, allowed: readonly T[], msg: string): T | undefined {
  if (v === undefined) return undefined
  if (!(allowed as readonly string[]).includes(v as string)) throw bad(msg)
  return v as T
}

/** 解析并整体校验一个会话配置；任何不合法都抛错。 */
function parseSession(raw: unknown, index: number): PortableSessionSettings {
  const r = asRecord(raw, `sessions[${index}] 不是对象`)
  for (const k of Object.keys(r)) if (!(SESSION_KEYS as readonly string[]).includes(k)) throw bad(`sessions[${index}] 有未知字段 ${k}`)
  const role = asStr(r.role, `sessions[${index}].role 不合法`)
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(role)) throw bad(`sessions[${index}].role 不合法`)
  const model = asStr(r.model, `sessions[${index}].model 缺失或不合法`)
  const modelProvider = asStr(r.modelProvider, `sessions[${index}].modelProvider 缺失或不合法`)
  const cwd = optEnum<CwdKind>(r.cwd, ['repo', 'worktree', 'integration'], `sessions[${index}].cwd 不合法`)
  if (cwd === undefined) throw bad(`sessions[${index}].cwd 缺失或不合法`)
  const out: PortableSessionSettings = { role, model, modelProvider, cwd }
  const kind = optEnum(r.kind, ['worker', 'monitor'] as const, `sessions[${index}].kind 不合法`)
  if (kind !== undefined) out.kind = kind
  const tier = optEnum(r.tier, ['H', 'M', 'L'] as const, `sessions[${index}].tier 不合法`)
  if (tier !== undefined) out.tier = tier
  const profileSlot = optEnum<ModelSlot>(r.profileSlot, MODEL_SLOTS, `sessions[${index}].profileSlot 不合法`)
  if (profileSlot !== undefined) out.profileSlot = profileSlot
  if (r.contextLimit !== undefined) {
    if (typeof r.contextLimit !== 'number' || !Number.isInteger(r.contextLimit) || r.contextLimit <= 0) throw bad(`sessions[${index}].contextLimit 不合法`)
    out.contextLimit = r.contextLimit
  }
  const displayName = optStr(r.displayName, `sessions[${index}].displayName 不合法`)
  if (displayName !== undefined) {
    if (displayName.length > 40) throw bad(`sessions[${index}].displayName 不合法`)
    out.displayName = displayName
  }
  return out
}

/** 解析并整体校验设置文件文本；任何不合法都抛错（不部分应用）。 */
export function parseProjectSettings(text: string): ProjectSettingsFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw bad(`不是合法的 JSON（${e instanceof Error ? e.message : String(e)}）`)
  }
  const root = asRecord(parsed, '顶层不是对象')
  for (const k of Object.keys(root)) if (!['version', 'savedAt', 'settings'].includes(k)) throw bad(`顶层有未知字段 ${k}`)
  if (root.version !== SETTINGS_FILE_VERSION) throw bad(`不支持的设置文件版本：${String(root.version)}（当前支持 ${SETTINGS_FILE_VERSION}）`)
  const savedAt = asStr(root.savedAt, 'savedAt 不是有效的 ISO 时间')
  if (Number.isNaN(Date.parse(savedAt))) throw bad('savedAt 不是有效的 ISO 时间')
  const s = asRecord(root.settings, 'settings 不是对象')
  for (const k of Object.keys(s)) if (!(PROJECT_KEYS as readonly string[]).includes(k)) throw bad(`settings 有未知字段 ${k}`)
  // 项目目标是选填的：字段要有，值可以是空字符串（空白串按空处理）；不是字符串才报错
  if (s.goal === undefined) throw bad('settings.goal 缺失（可为空字符串）')
  const goal = typeof s.goal === 'string' && s.goal.trim() === '' ? '' : asStr(s.goal, 'settings.goal 不合法')
  const out: Record<string, unknown> = { name: asStr(s.name, 'settings.name 缺失'), goal }
  const releaseBranch = optStr(s.releaseBranch, 'settings.releaseBranch 不合法')
  if (releaseBranch !== undefined) out.releaseBranch = releaseBranch
  if (s.icon !== undefined) {
    asRecord(s.icon, 'settings.icon 不合法')
    out.icon = s.icon
  }
  const themeColor = optStr(s.themeColor, 'settings.themeColor 不合法')
  if (themeColor !== undefined) {
    if (!/^#[0-9a-fA-F]{6}$/.test(themeColor)) throw bad('settings.themeColor 必须是 #rrggbb')
    out.themeColor = themeColor
  }
  const artifactDir = optStr(s.artifactDir, 'settings.artifactDir 不合法')
  if (artifactDir !== undefined) {
    const r = normalizeArtifactDir(artifactDir)
    if ('error' in r) throw bad(`settings.artifactDir：${r.error}`)
    out.artifactDir = r.dir
  }
  if (s.worktreeSetup !== undefined) {
    const w = asRecord(s.worktreeSetup, 'settings.worktreeSetup 不合法')
    asStr(w.command, 'settings.worktreeSetup.command 不合法')
    out.worktreeSetup = s.worktreeSetup
  }
  if (s.mergeChecks !== undefined) {
    try {
      const mc = normalizeMergeChecks(s.mergeChecks)
      if (!mc) throw bad('settings.mergeChecks 不能为空')
      out.mergeChecks = mc
    } catch (e) {
      throw bad(`settings.mergeChecks：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (s.extraPrompts !== undefined) {
    try {
      const p = normalizeExtraPrompts(s.extraPrompts)
      if (!p) throw bad('settings.extraPrompts 不能为空')
      out.extraPrompts = p
    } catch (e) {
      throw bad(`settings.extraPrompts：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (s.autoHibernate !== undefined) {
    asRecord(s.autoHibernate, 'settings.autoHibernate 不合法')
    out.autoHibernate = s.autoHibernate
  }
  const modelProfile = optStr(s.modelProfile, 'settings.modelProfile 不合法')
  if (modelProfile !== undefined) out.modelProfile = modelProfile
  if (!Array.isArray(s.sessions) || s.sessions.length === 0) throw bad('settings.sessions 缺失或为空')
  out.sessions = (s.sessions as unknown[]).map((x, i) => parseSession(x, i))
  return { version: SETTINGS_FILE_VERSION, savedAt, settings: out as unknown as PortableProjectSettings }
}

/** 把项目配置序列化成设置文件文本（稳定的键顺序）。 */
export function serializeProjectSettings(cfg: ProjectConfig, now: () => Date = () => new Date()): string {
  const settings: Record<string, unknown> = pickOrdered(cfg, PROJECT_KEYS.filter((k) => k !== 'sessions') as unknown as (keyof ProjectConfig)[])
  settings.sessions = cfg.sessions.map((s) => pickOrdered(s, SESSION_KEYS))
  const file: Record<string, unknown> = { version: SETTINGS_FILE_VERSION, savedAt: now().toISOString(), settings }
  return `${JSON.stringify(file, null, 2)}\n`
}

/** 应用设置文件到项目配置：整份覆盖可移植字段；slug / 仓库路径 / 本机运行状态等保持 cfg 原值。 */
export function applyProjectSettings(cfg: ProjectConfig, file: ProjectSettingsFile): ProjectConfig {
  const s = file.settings
  const next: ProjectConfig = { ...cfg }
  // 先清掉全部可移植项目字段，再按文件里有的写入（整份覆盖：文件里缺的即清除）
  for (const k of PROJECT_KEYS) {
    if (k === 'sessions') continue
    delete next[k]
  }
  for (const k of Object.keys(s) as (keyof PortableProjectSettings)[]) {
    if (k === 'sessions') continue
    ;(next as unknown as Record<string, unknown>)[k] = s[k]
  }
  // 会话按 role 对齐：可移植字段来自文件，本机状态（workerId / disabled）保留本地同角色的值
  next.sessions = s.sessions.map((ps) => {
    const local = cfg.sessions.find((x) => x.role === ps.role)
    const sc: SessionConfig = {
      role: ps.role,
      model: ps.model,
      cwd: ps.cwd,
      modelProvider: ps.modelProvider
    }
    if (ps.kind !== undefined) sc.kind = ps.kind
    if (ps.tier !== undefined) sc.tier = ps.tier
    if (ps.profileSlot !== undefined) sc.profileSlot = ps.profileSlot
    if (ps.contextLimit !== undefined) sc.contextLimit = ps.contextLimit
    if (ps.displayName !== undefined) sc.displayName = ps.displayName
    if (local?.workerId !== undefined) sc.workerId = local.workerId
    if (local?.disabled !== undefined) sc.disabled = local.disabled
    return sc
  })
  return next
}

// ---- 新建项目预填（D-6 / TK-23）：仓库里已有该主工作分支的设置文件时，新建项目表单与建项目助手用它做初始值 ----

/** 可移植字段的中文名（「来自仓库文件」清单与校验提示共用）。 */
export const PORTABLE_LABELS = {
  name: '项目名称',
  goal: '项目目标',
  releaseBranch: '发布分支',
  icon: '项目图标',
  themeColor: '主题色',
  artifactDir: 'Artifact 目录',
  worktreeSetup: 'worktree 初始化命令',
  mergeChecks: '合并前检查',
  extraPrompts: '附加提示词',
  autoHibernate: '自动休眠',
  modelProfile: '模型 Profile',
  sessions: '会话列表'
} as const

/** 自动休眠设置的规整与校验（enabled 为布尔值、idleMin 为 1-1440 的整数，不含其他字段）；不合法返回 undefined。 */
export function normalizeAutoHibernate(raw: unknown): AutoHibernate | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (Object.keys(r).some((k) => k !== 'enabled' && k !== 'idleMin')) return undefined
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') return undefined
  if (r.idleMin !== undefined && (typeof r.idleMin !== 'number' || !Number.isInteger(r.idleMin) || r.idleMin < 1 || r.idleMin > MAX_IDLE_MIN)) return undefined
  return { ...(r.enabled !== undefined ? { enabled: r.enabled } : {}), ...(r.idleMin !== undefined ? { idleMin: r.idleMin } : {}) }
}

export type PortableExtraKey = 'themeColor' | 'artifactDir' | 'extraPrompts' | 'autoHibernate' | 'sessions'

/** 校验单个可移植字段时占位的会话（会话列表是设置文件的必填项）。 */
const PLACEHOLDER_SESSION = { role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official' }

/**
 * 校验并规整一个可移植字段（建项目助手改草案时用）：与设置文件同一套解析规则，不另写一套；
 * 不合法抛出中文原因（不带「设置文件不合法：」前缀），规整后为空同样报错。
 */
export function parsePortableField<K extends PortableExtraKey>(key: K, value: unknown): NonNullable<PortableProjectSettings[K]> {
  let out: PortableProjectSettings
  try {
    // 会话列表是必填项：校验别的字段时放一个占位会话；校验会话列表本身时它就是 sessions（为空由解析器报错）
    const settings = key === 'sessions' ? { name: 'draft', goal: '', sessions: value } : { name: 'draft', goal: '', sessions: [PLACEHOLDER_SESSION], [key]: value }
    out = parseProjectSettings(JSON.stringify({ version: SETTINGS_FILE_VERSION, savedAt: '1970-01-01T00:00:00.000Z', settings })).settings
  } catch (e) {
    throw new Error((e instanceof Error ? e.message : String(e)).replaceAll('设置文件不合法：', ''), { cause: e })
  }
  const v = key === 'autoHibernate' ? normalizeAutoHibernate(out[key]) : out[key]
  if (v === undefined) throw new Error(`${PORTABLE_LABELS[key]}不能为空`)
  return v as NonNullable<PortableProjectSettings[K]>
}

/** 来源提示里的保存时间：本地时区的 `YYYY-MM-DD HH:mm`。 */
export function formatSavedTime(iso: string, date: Date = new Date(iso)): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`
}

/** 来源提示：已从仓库的 <路径> 读取项目设置（保存于 <时间>）。 */
export function repoSettingsNotice(path: string, savedAt: string): string {
  return `已从仓库的 ${path} 读取项目设置（保存于 ${formatSavedTime(savedAt)}）`
}

/** 比较项目配置与设置文件：返回字段路径层面的差异列表（空数组 = 一致）。 */
export function diffProjectSettings(cfg: ProjectConfig, file: ProjectSettingsFile): SettingsDiffEntry[] {
  const diff: SettingsDiffEntry[] = []
  const s = file.settings as unknown as Record<string, unknown>
  const c = cfg as unknown as Record<string, unknown>
  for (const k of PROJECT_KEYS) {
    if (k === 'sessions') continue
    const a = c[k]
    const b = s[k]
    if (compactJson(a ?? null) !== compactJson(b ?? null)) {
      diff.push({ path: k, kind: 'changed', local: brief(a), repo: brief(b) })
    }
  }
  const fileByRole = new Map(file.settings.sessions.map((x) => [x.role, x]))
  const localByRole = new Map(cfg.sessions.map((x) => [x.role, x]))
  for (const [role, fs] of fileByRole) {
    const ls = localByRole.get(role)
    if (!ls) {
      diff.push({ path: `sessions[${role}]`, kind: 'added', repo: brief(fs) })
      continue
    }
    const lp = pickOrdered(ls, SESSION_KEYS)
    const fp = pickOrdered(fs, SESSION_KEYS)
    for (const k of SESSION_KEYS) {
      if (compactJson(lp[k] ?? null) !== compactJson(fp[k] ?? null)) {
        diff.push({ path: `sessions[${role}].${k}`, kind: 'changed', local: brief(lp[k]), repo: brief(fp[k]) })
      }
    }
  }
  for (const role of localByRole.keys()) {
    if (!fileByRole.has(role)) diff.push({ path: `sessions[${role}]`, kind: 'removed', local: brief(localByRole.get(role)) })
  }
  return diff
}
