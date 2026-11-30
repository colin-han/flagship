import { NEW_PROJECT_HASH } from '@shared/startupIntent'
import type { ProjectIcon } from '@shared/projectIcon'
import { EXTRA_PROMPT_MAX, normalizeExtraPrompts } from '@shared/extraPrompts'
import { normalizeArtifactDir } from '@shared/artifacts'
import { isThemeColor } from '@shared/projectTheme'
import { hibernateEnabled, MAX_IDLE_MIN, type AutoHibernate } from '@shared/hibernate'
import type { CreateProjectResult, PreflightRequest } from '@shared/ipc'
import { USE_DEFAULT } from '@shared/modelProfiles'
import type { ExtraPrompts, ProjectConfig, SessionConfig } from '@shared/types'
import { parseKeywordText } from '@shared/crossProject'
import { defaultSlotOfRole, MIGRATION_DEFAULT_PROFILE } from '@shared/workerIdentity'
import type { PreflightFixId, PreflightItem, PreflightLevel } from '@shared/projectPreflight'

/** 与主进程 projectStore 的 slug 规则一致，仅用于即时反馈。 */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/

export interface NewProjectFormValues {
  name: string
  slug: string
  repoPath: string
  mainBranch: string
  /** 发布分支（选填，空 = 与主工作分支相同） */
  releaseBranch?: string
  /** 项目图标（选填，缺省自动生成默认图标） */
  icon?: ProjectIcon
  goal: string
  worktreeRoot: string
  /** 创建 worktree 后执行的初始化命令（选填，空表示不配置） */
  worktreeSetup?: string
  /** 引用的模型 Profile（TK-298 起必选；空串 = 还没选，表单按 {@link defaultProfileName} 取默认） */
  modelProfile?: string
}

/** 新项目默认引用的 Profile：`Claude Official` 存在就用它，否则第一个；一个都没有返回 undefined。 */
export function defaultProfileName(names: readonly string[]): string | undefined {
  return names.includes(MIGRATION_DEFAULT_PROFILE) ? MIGRATION_DEFAULT_PROFILE : names[0]
}

/**
 * 新建项目表单当前应选的 Profile（TK-332）：用户选了默认（@default）且默认 Profile 存在 → @default；选了存在的 Profile → 它；
 * 否则有默认 Profile → @default，再否则按 {@link defaultProfileName}。
 */
export function profileChoiceOf(current: string, names: readonly string[], defaultProfile: string | undefined): string {
  const defaultOk = defaultProfile !== undefined && names.includes(defaultProfile)
  if (current === USE_DEFAULT && defaultOk) return USE_DEFAULT
  if (current !== '' && current !== USE_DEFAULT && names.includes(current)) return current
  return defaultOk ? USE_DEFAULT : (defaultProfileName(names) ?? '')
}

/** 「默认 Profile」选项的文字（项目设置 / 新建项目下拉的第一项）。 */
export function defaultProfileOptionText(defaultProfile: string | undefined): string {
  return defaultProfile === undefined ? '默认 Profile（未设置）' : `默认 Profile（当前：${defaultProfile}）`
}

/** 名称 → slug：小写 ASCII，非字母数字转 '-'，合并并去掉首尾 '-'，须以字母开头，最长 31。 */
export function slugify(name: string): string {
  let s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (s === '') return ''
  if (!/^[a-z]/.test(s)) s = `p-${s}`
  return s.slice(0, 31).replace(/-+$/, '')
}

export function buildProjectConfig(form: NewProjectFormValues, baseSessions: SessionConfig[]): ProjectConfig {
  return {
    slug: form.slug.trim(),
    name: form.name.trim(),
    repoPath: form.repoPath.trim(),
    mainBranch: form.mainBranch.trim(),
    ...(form.releaseBranch?.trim() ? { releaseBranch: form.releaseBranch.trim() } : {}),
    ...(form.icon ? { icon: form.icon } : {}),
    goal: form.goal,
    worktreeRoot: form.worktreeRoot.trim(),
    ...(form.worktreeSetup?.trim() ? { worktreeSetup: { command: form.worktreeSetup.trim() } } : {}),
    ...(form.modelProfile?.trim() ? { modelProfile: form.modelProfile.trim() } : {}),
    // 会话全部绑定槽位（TK-298）：写死的 model / modelProvider 保持默认值，只作槽位无法解析时的回退；显示名与编号由主进程按槽位生成
    sessions: baseSessions.map((s) => {
      const slot = form.modelProfile?.trim() ? defaultSlotOfRole(s.role) : undefined
      return slot ? { ...s, profileSlot: slot } : { ...s }
    })
  }
}

/** 去掉 Electron 给 invoke 错误加的 "Error invoking remote method '…': XxxError: " 前缀，只留后端原文（多行保留）。 */
export function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
}

/** 创建按钮不可用的原因；表单可提交时为 null。 */
export function missingReason(form: NewProjectFormValues): string | null {
  if (form.name.trim() === '') return '请填写名称'
  if (!SLUG_RE.test(form.slug)) return '请填写合法的标识（slug）'
  if (form.repoPath.trim() === '') return '请填写仓库路径'
  if (form.mainBranch.trim() === '') return '请填写主工作分支'
  if (form.worktreeRoot.trim() === '') return '请填写 worktree 根目录'
  if ((form.modelProfile ?? '').trim() === '') return '请先在设置页创建模型 Profile'
  return null
}

export interface ProjectSettingsForm {
  name: string
  goal: string
  /** 发布分支；空 = 与主工作分支相同（清除） */
  releaseBranch: string
  /** 项目图标；undefined = 用默认图标（清除） */
  icon: ProjectIcon | undefined
  /** 防发错项目的匹配词（逗号 / 换行分隔），空表示没有 */
  keywords: string
  /** 主题色（#rrggbb）；空 = 自动分配（清除） */
  themeColor: string
  /** 空表示不配置（清除） */
  worktreeSetup: string
  /** 空表示用默认（900 秒） */
  timeoutSec: string
  /** 附加提示词：common / worker / 角色名 → markdown（空白表示没有） */
  extra: Record<string, string>
  /** 项目空闲自动休眠（TK-133） */
  hibernateEnabled: boolean
  /** 空闲分钟数（空 = 默认 10） */
  hibernateIdleMin: string
  /** 引用的模型 Profile（TK-278）；空 = 不使用 */
  modelProfile: string
  /** Artifact 目录（TK-340）：仓库内相对路径；空 = 关闭 */
  artifactDir: string
}

export function settingsFormOf(cfg: ProjectConfig): ProjectSettingsForm {
  return {
    name: cfg.name,
    goal: cfg.goal,
    releaseBranch: cfg.releaseBranch ?? '',
    icon: cfg.icon,
    keywords: (cfg.keywords ?? []).join('、'),
    themeColor: cfg.themeColor ?? '',
    worktreeSetup: cfg.worktreeSetup?.command ?? '',
    timeoutSec: cfg.worktreeSetup?.timeoutSec === undefined ? '' : String(cfg.worktreeSetup.timeoutSec),
    extra: Object.fromEntries(Object.entries(cfg.extraPrompts ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string')),
    hibernateEnabled: hibernateEnabled(cfg.autoHibernate),
    hibernateIdleMin: cfg.autoHibernate?.idleMin === undefined ? '' : String(cfg.autoHibernate.idleMin),
    modelProfile: cfg.modelProfile ?? '',
    artifactDir: cfg.artifactDir ?? ''
  }
}

/** 表单校验：不合法返回原因，合法返回 null。 */
export function settingsFormProblem(f: ProjectSettingsForm): string | null {
  if (f.name.trim() === '') return '项目名称不能为空'
  if (f.themeColor !== '' && !isThemeColor(f.themeColor)) return '主题色必须是 #rrggbb'
  if (/[\r\n]/.test(f.worktreeSetup)) return 'worktree 初始化命令必须是单行'
  if (f.timeoutSec.trim() !== '') {
    const n = Number(f.timeoutSec)
    if (!Number.isInteger(n) || n < 1 || n > 86_400) return '超时必须是 1-86400 之间的整数（秒）'
  }
  if (f.hibernateIdleMin.trim() !== '') {
    const n = Number(f.hibernateIdleMin)
    if (!Number.isInteger(n) || n < 1 || n > MAX_IDLE_MIN) return `休眠空闲时间必须是 1-${MAX_IDLE_MIN} 之间的整数（分钟）`
  }
  void f.modelProfile // 存在性在保存时由 main 校验（可能刚被删）
  if (f.artifactDir.trim() !== '') {
    const r = normalizeArtifactDir(f.artifactDir)
    if ('error' in r) return r.error
  }
  for (const [k, v] of Object.entries(f.extra)) {
    if (v.length > EXTRA_PROMPT_MAX) return `附加提示词（${k}）超过 ${EXTRA_PROMPT_MAX} 字符`
  }
  return null
}

/** 只提交有变化的字段；没有变化返回 undefined。 */
export function settingsPatchOf(
  cfg: ProjectConfig,
  f: ProjectSettingsForm
): { name?: string; goal?: string; releaseBranch?: string | null; icon?: ProjectIcon | null; themeColor?: string | null; keywords?: string[] | null; worktreeSetup?: { command: string; timeoutSec?: number } | null; extraPrompts?: ExtraPrompts | null; autoHibernate?: AutoHibernate | null; modelProfile?: string | null; artifactDir?: string | null } | undefined {
  const patch: { name?: string; goal?: string; releaseBranch?: string | null; icon?: ProjectIcon | null; themeColor?: string | null; keywords?: string[] | null; worktreeSetup?: { command: string; timeoutSec?: number } | null; extraPrompts?: ExtraPrompts | null; autoHibernate?: AutoHibernate | null; modelProfile?: string | null; artifactDir?: string | null } = {}
  if (f.name.trim() !== cfg.name) patch.name = f.name.trim()
  if (f.goal !== cfg.goal) patch.goal = f.goal
  if (JSON.stringify(f.icon ?? null) !== JSON.stringify(cfg.icon ?? null)) patch.icon = f.icon ?? null
  const keywords = parseKeywordText(f.keywords)
  if (JSON.stringify(keywords) !== JSON.stringify(cfg.keywords ?? [])) patch.keywords = keywords.length > 0 ? keywords : null
  if (f.releaseBranch.trim() !== (cfg.releaseBranch ?? '')) patch.releaseBranch = f.releaseBranch.trim() === '' ? null : f.releaseBranch.trim()
  if (f.themeColor !== (cfg.themeColor ?? '')) patch.themeColor = f.themeColor === '' ? null : f.themeColor
  const command = f.worktreeSetup.trim()
  const timeout = f.timeoutSec.trim() === '' ? undefined : Number(f.timeoutSec)
  const before = cfg.worktreeSetup
  if (command === '') {
    if (before) patch.worktreeSetup = null
  } else if (before?.command !== command || before?.timeoutSec !== timeout) {
    patch.worktreeSetup = { command, ...(timeout === undefined ? {} : { timeoutSec: timeout }) }
  }
  const nextExtra = normalizeExtraPrompts(f.extra)
  if (JSON.stringify(sortKeys(nextExtra)) !== JSON.stringify(sortKeys(cfg.extraPrompts))) patch.extraPrompts = nextExtra ?? null
  const idleMin = f.hibernateIdleMin.trim() === '' ? undefined : Number(f.hibernateIdleMin)
  if (f.hibernateEnabled !== hibernateEnabled(cfg.autoHibernate) || idleMin !== cfg.autoHibernate?.idleMin) {
    // 回到默认（开启 + 默认分钟）时清除配置
    patch.autoHibernate = f.hibernateEnabled && idleMin === undefined ? null : { enabled: f.hibernateEnabled, ...(idleMin === undefined ? {} : { idleMin }) }
  }
  if (f.modelProfile !== (cfg.modelProfile ?? '')) patch.modelProfile = f.modelProfile === '' ? null : f.modelProfile
  if (f.artifactDir.trim() !== (cfg.artifactDir ?? '')) patch.artifactDir = f.artifactDir.trim() === '' ? null : f.artifactDir.trim()
  return Object.keys(patch).length > 0 ? patch : undefined
}

function sortKeys(o: ExtraPrompts | undefined): Array<[string, string | undefined]> {
  return Object.entries(o ?? {})
    .filter(([, v]) => v !== undefined && v.trim() !== '')
    .sort(([a], [b]) => a.localeCompare(b))
}

export type FormOutcome =
  | { kind: 'done' }
  | { kind: 'confirmBranch'; branch: string }
  | { kind: 'error'; message: string }

/** 把 createProject 的结构化结果映射为表单状态：主分支缺失时进入确认区，其余失败显示错误。 */
export function nextFormState(result: CreateProjectResult): FormOutcome {
  if (result.ok) return { kind: 'done' }
  if (result.code === 'BRANCH_MISSING' && result.branch) return { kind: 'confirmBranch', branch: result.branch }
  return { kind: 'error', message: result.message }
}

/**
 * 启动意图（TK-155）：窗口带 NEW_PROJECT_HASH 且尚未绑定项目时，打开新建项目表单。
 * 恢复上次窗口、从项目菜单打开项目都不带该 hash，不会弹表单。返回是否打开了表单。
 */
export function applyStartupIntent(hash: string, hasProject: boolean, openNewProject: () => void): boolean {
  if (hash !== NEW_PROJECT_HASH || hasProject) return false
  openNewProject()
  return true
}

// ---- 预检（TK-210） ----

export const PREFLIGHT_ICON: Record<PreflightLevel, string> = { ok: '✓', warn: '⚠', error: '✗' }

/** 预检依赖的表单字段：任一变化就重新预检。仓库路径为空时不预检（返回 null）。 */
export function preflightRequestOf(form: NewProjectFormValues): PreflightRequest | null {
  const repoPath = form.repoPath.trim()
  const mainBranch = form.mainBranch.trim()
  if (repoPath === '' || !repoPath.startsWith('/') || mainBranch === '' || form.worktreeRoot.trim() === '') return null
  const rel = form.releaseBranch?.trim()
  const profile = form.modelProfile?.trim()
  // 所选模型 Profile 决定预检探测哪些 modelProvider 的凭据
  return {
    repoPath,
    mainBranch,
    ...(rel ? { releaseBranch: rel } : {}),
    worktreeRoot: form.worktreeRoot.trim(),
    ...(form.name.trim() ? { name: form.name.trim() } : {}),
    ...(profile ? { modelProfile: profile } : {})
  }
}

/** 勾选的修复 id（默认全选，skipped 里的取消勾选）。 */
export function selectedFixes(items: PreflightItem[], skipped: ReadonlySet<PreflightFixId>): PreflightFixId[] {
  return items.flatMap((i) => (i.fix && !skipped.has(i.fix.id) ? [i.fix.id] : []))
}

/**
 * 预检对"创建"按钮的影响：存在未解决的 ✗ 时返回原因（可一键补全的 ✗ 也要先补全或改选）。
 * 预检还没结果（null）或只有 ⚠ 时不阻止——createProject 里还有最后一道校验。
 */
export function preflightBlockReason(items: PreflightItem[] | null): string | null {
  const bad = items?.find((i) => i.level === 'error')
  return bad ? `预检未通过：${bad.title}` : null
}
