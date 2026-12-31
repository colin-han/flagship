import type { ModelSlot } from '@shared/modelProfiles'
import { DEFAULT_RESEARCH_SLOT } from '@shared/research'
import { NEW_PROJECT_HASH } from '@shared/startupIntent'
import type { ProjectIcon } from '@shared/projectIcon'
import { EXTRA_PROMPT_MAX, normalizeExtraPrompts } from '@shared/extraPrompts'
import { isThemeColor } from '@shared/projectTheme'
import { hibernateEnabled, MAX_IDLE_MIN } from '@shared/hibernate'
import type { CreateProjectResult, PreflightRequest } from '@shared/ipc'
import type { ExtraPrompts, ProjectConfig, ProjectSettingsPatch, SessionConfig } from '@shared/types'
import { newProjectSessions, parseWorkerCounts, type WorkerCountsInput } from '@shared/workerCounts'
import { HEAD_BASE, type PreflightFixId, type PreflightItem, type PreflightLevel } from '@shared/projectPreflight'
import { normalizeSubRepos, sameSubRepos, withoutLegacyBranch, type SubRepoConfig } from '@shared/subRepos'
import { subReposFormOf, subReposOfForm, type SubRepoForm } from './subReposLogic'
import { mergeChecksFormOf, mergeChecksOfForm, sameMergeChecks, type MergeChecksForm } from './mergeChecksLogic'

export { defaultProfileName, profileChoiceOf, SLUG_RE, slugify } from '@shared/projectDefaults'
import { SLUG_RE } from '@shared/projectDefaults'
import { checkConfigured, DEFAULT_CHECK_SWITCHES, type CheckConfig, type CheckItem } from '@shared/checkSetup'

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
  /** 合并前检查（TK-421，选填；全部留空 = 不设置，reviewer 回退读仓库 CLAUDE.md） */
  mergeChecks?: MergeChecksForm
  /** 打开了哪几项检查；没填命令的创建后由 Architect 配置。缺省 = 只有合并检查 */
  checkSwitches?: readonly CheckItem[]
  /** 引用的模型 Profile（TK-298 起必选；空串 = 还没选，表单按 {@link defaultProfileName} 取默认） */
  modelProfile?: string
  /** 各档 worker 数量的原文（TK-619）；缺省 = 用默认会话里的 worker */
  workers?: WorkerCountsInput
}



/** 「默认 Profile」选项的文字（项目设置 / 新建项目下拉的第一项）。 */
export function defaultProfileOptionText(defaultProfile: string | undefined): string {
  return defaultProfile === undefined ? '默认 Profile（未设置）' : `默认 Profile（当前：${defaultProfile}）`
}


/** 新建项目表单里已经填好的检查 */
export function formChecks(form: Pick<NewProjectFormValues, 'mergeChecks'>): CheckConfig {
  const r = form.mergeChecks ? mergeChecksOfForm(form.mergeChecks) : undefined
  return r?.ok && r.value ? { mergeChecks: r.value } : {}
}
/** 创建后要交给 Architect 配置的检查 */
export const formCheckSwitches = (form: Pick<NewProjectFormValues, 'mergeChecks' | 'checkSwitches'>): CheckItem[] => (form.checkSwitches ?? DEFAULT_CHECK_SWITCHES).filter((k) => !checkConfigured(formChecks(form), k))

export function buildProjectConfig(form: NewProjectFormValues, baseSessions: SessionConfig[]): ProjectConfig {
  const checks = form.mergeChecks ? mergeChecksOfForm(form.mergeChecks) : undefined
  const mergeChecks = checks?.ok ? checks.value : undefined
  const workers = form.workers ? parseWorkerCounts(form.workers) : undefined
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
    ...(mergeChecks ? { mergeChecks } : {}),
    ...(form.modelProfile?.trim() ? { modelProfile: form.modelProfile.trim() } : {}),
    // 会话全部绑定槽位（TK-298）：写死的 model / modelProvider 保持默认值，只作槽位无法解析时的回退；显示名与编号由主进程按槽位生成
    sessions: newProjectSessions(baseSessions, Boolean(form.modelProfile?.trim()), workers?.ok ? workers.value : undefined)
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
  if (form.workers) {
    const workers = parseWorkerCounts(form.workers)
    if (!workers.ok) return workers.error
  }
  if (form.mergeChecks) {
    const checks = mergeChecksOfForm(form.mergeChecks)
    if (!checks.ok) return checks.error
  }
  return null
}

export interface ProjectSettingsForm {
  name: string
  goal: string
  /** 发布分支；空 = 与主工作分支相同（清除） */
  releaseBranch: string
  /** 项目图标；undefined = 用默认图标（清除） */
  icon: ProjectIcon | undefined
  /** 主题色（#rrggbb）；空 = 自动分配（清除） */
  themeColor: string
  /** 空表示不配置（清除） */
  worktreeSetup: string
  /** 空表示用默认（900 秒） */
  timeoutSec: string
  /** 合并前检查（TK-421）；全部留空 = 清除 */
  mergeChecks: MergeChecksForm
  /** 附加提示词：common / worker / 角色名 → markdown（空白表示没有） */
  extra: Record<string, string>
  /** 项目空闲自动休眠（TK-133） */
  hibernateEnabled: boolean
  /** 空闲分钟数（空 = 默认 10） */
  hibernateIdleMin: string
  /** 引用的模型 Profile（TK-278）；空 = 不使用 */
  modelProfile: string
  /** 消息直达 Architect（TK-555） */
  directToArchitect: boolean
  /** 调研交给只读临时 agent；要先打开「消息直达 Architect」 */
  research: boolean
  /** 调研助手用的模型槽位 */
  researchSlot: ModelSlot
  /** app 自动合并（TK-557） */
  appMerge: boolean
  pushAfterMerge: boolean
  /** 子仓库列表 */
  subRepos: SubRepoForm[]
}

export function settingsFormOf(cfg: ProjectConfig): ProjectSettingsForm {
  return {
    name: cfg.name,
    goal: cfg.goal,
    releaseBranch: cfg.releaseBranch ?? '',
    icon: cfg.icon,
    themeColor: cfg.themeColor ?? '',
    worktreeSetup: cfg.worktreeSetup?.command ?? '',
    timeoutSec: cfg.worktreeSetup?.timeoutSec === undefined ? '' : String(cfg.worktreeSetup.timeoutSec),
    mergeChecks: mergeChecksFormOf(cfg.mergeChecks),
    extra: Object.fromEntries(Object.entries(cfg.extraPrompts ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string')),
    hibernateEnabled: hibernateEnabled(cfg.autoHibernate),
    hibernateIdleMin: cfg.autoHibernate?.idleMin === undefined ? '' : String(cfg.autoHibernate.idleMin),
    modelProfile: cfg.modelProfile ?? '',
    directToArchitect: cfg.directToArchitect === true,
    research: cfg.research === true,
    researchSlot: cfg.researchSlot ?? DEFAULT_RESEARCH_SLOT,
    appMerge: cfg.appMerge === true,
    pushAfterMerge: cfg.pushAfterMerge === true,
    subRepos: subReposFormOf(cfg.subRepos)
  }
}

/** 由 app 合并：打开了开关，或有子仓库（一律由 app 合并） */
export const formAppMerge = (f: Pick<ProjectSettingsForm, 'appMerge' | 'subRepos'>): boolean => f.appMerge || f.subRepos.length > 0

/** 有子仓库时，还没设置检查命令的仓库：改了它们的任务会等着 */
export function reposWithoutChecks(f: Pick<ProjectSettingsForm, 'mergeChecks' | 'subRepos'>): string[] {
  if (f.subRepos.length === 0) return []
  const main = mergeChecksOfForm(f.mergeChecks)
  const subs = subReposOfForm(f.subRepos).filter((r) => r.checks === undefined || r.checks.length === 0)
  return [...(main.ok && !main.value?.commands.length ? ['主仓库'] : []), ...subs.map((r) => r.path)]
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
  const checks = mergeChecksOfForm(f.mergeChecks)
  if (!checks.ok) return checks.error
  if (f.research && !f.directToArchitect) return '「调研交给只读临时 agent」要和「消息直达 Architect」一起打开'
  if (f.appMerge && f.subRepos.length === 0 && !checks.value) return '「app 自动合并」需要先设置合并检查'
  if (f.mergeChecks.verify && !formAppMerge(f)) return '「合并前验证」要先打开「app 自动合并」'
  try {
    normalizeSubRepos(subReposOfForm(f.subRepos), '')
  } catch (e) {
    return errMsg(e)
  }
  void f.modelProfile // 存在性在保存时由 main 校验（可能刚被删）
  for (const [k, v] of Object.entries(f.extra)) {
    if (v.length > EXTRA_PROMPT_MAX) return `附加提示词（${k}）超过 ${EXTRA_PROMPT_MAX} 字符`
  }
  return null
}

/** 只提交有变化的字段；没有变化返回 undefined。 */
export function settingsPatchOf(
  cfg: ProjectConfig,
  f: ProjectSettingsForm
): ProjectSettingsPatch | undefined {
  const patch: ProjectSettingsPatch = {}
  if (f.name.trim() !== cfg.name) patch.name = f.name.trim()
  if (f.goal !== cfg.goal) patch.goal = f.goal
  if (JSON.stringify(f.icon ?? null) !== JSON.stringify(cfg.icon ?? null)) patch.icon = f.icon ?? null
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
  const checks = mergeChecksOfForm(f.mergeChecks)
  if (checks.ok && !sameMergeChecks(checks.value, cfg.mergeChecks)) patch.mergeChecks = checks.value ?? null
  const nextExtra = normalizeExtraPrompts(f.extra)
  if (JSON.stringify(sortKeys(nextExtra)) !== JSON.stringify(sortKeys(cfg.extraPrompts))) patch.extraPrompts = nextExtra ?? null
  const idleMin = f.hibernateIdleMin.trim() === '' ? undefined : Number(f.hibernateIdleMin)
  if (f.hibernateEnabled !== hibernateEnabled(cfg.autoHibernate) || idleMin !== cfg.autoHibernate?.idleMin) {
    // 回到默认（开启 + 默认分钟）时清除配置
    patch.autoHibernate = f.hibernateEnabled && idleMin === undefined ? null : { enabled: f.hibernateEnabled, ...(idleMin === undefined ? {} : { idleMin }) }
  }
  if (f.modelProfile !== (cfg.modelProfile ?? '')) patch.modelProfile = f.modelProfile === '' ? null : f.modelProfile
  if (f.directToArchitect !== (cfg.directToArchitect === true)) patch.directToArchitect = f.directToArchitect ? true : null
  if (f.research !== (cfg.research === true)) patch.research = f.research ? true : null
  if (f.researchSlot !== (cfg.researchSlot ?? DEFAULT_RESEARCH_SLOT)) patch.researchSlot = f.researchSlot === DEFAULT_RESEARCH_SLOT ? null : f.researchSlot
  if (f.appMerge !== (cfg.appMerge === true)) patch.appMerge = f.appMerge ? true : null
  if (f.pushAfterMerge !== (cfg.pushAfterMerge === true)) patch.pushAfterMerge = f.pushAfterMerge ? true : null
  if (JSON.stringify(f.subRepos) !== JSON.stringify(subReposFormOf(cfg.subRepos))) {
    const next = subReposPatch(f.subRepos, cfg.mainBranch)
    // 待决定的原工作分支由 app 维护，不随表单提交
    if (next && !sameSubRepos(next, withoutLegacyBranch(cfg.subRepos))) patch.subRepos = next.length > 0 ? next : null
  }
  return Object.keys(patch).length > 0 ? patch : undefined
}

/** 子仓库列表规整后的值；不合法返回 undefined（原因由 settingsFormProblem 显示） */
function subReposPatch(form: readonly SubRepoForm[], mainBranch: string): SubRepoConfig[] | undefined {
  try {
    return normalizeSubRepos(subReposOfForm(form), mainBranch) ?? []
  } catch {
    return undefined
  }
}

function sortKeys(o: ExtraPrompts | undefined): Array<[string, string | undefined]> {
  return Object.entries(o ?? {})
    .filter(([, v]) => v !== undefined && v.trim() !== '')
    .sort(([a], [b]) => a.localeCompare(b))
}

export type FormOutcome =
  | { kind: 'done' }
  | { kind: 'confirmBranch'; branch: string; branches: string[]; suggested?: string }
  | { kind: 'askRemote'; ask: RemoteAsk }
  | { kind: 'error'; message: string }

/** 创建时连不上主仓库的远端；带 remotes = 没有 origin，要选用哪个 */
export interface RemoteAsk {
  message: string
  remotes?: string[]
}

/** 「主工作分支不存在」确认框的状态（TK-519）：可选基线分支与默认选中项。 */
export interface BranchConfirm {
  branch: string
  branches: string[]
  suggested?: string
}

/**
 * 确认框里默认选中的基线：建议基线 → 列表第一个 → 仓库没有本地分支时从当前 HEAD 提交创建（HEAD）。
 * 选项列表：本地分支；没有本地分支时只有 HEAD。
 */
export function defaultBaseOf(c: BranchConfirm): string {
  return c.suggested ?? c.branches[0] ?? HEAD_BASE
}
export function baseChoicesOf(c: BranchConfirm): { value: string; label: string }[] {
  return c.branches.length > 0 ? c.branches.map((b) => ({ value: b, label: b })) : [{ value: HEAD_BASE, label: '当前 HEAD 提交' }]
}

/** 把 createProject 的结构化结果映射为表单状态：主分支缺失时进入确认区，其余失败显示错误。 */
export function nextFormState(result: CreateProjectResult): FormOutcome {
  if (result.ok) return { kind: 'done' }
  if (result.code === 'BRANCH_MISSING' && result.branch) {
    return { kind: 'confirmBranch', branch: result.branch, branches: result.baseBranches ?? [], ...(result.suggestedBase !== undefined ? { suggested: result.suggestedBase } : {}) }
  }
  if (result.code === 'REMOTE_UNREACHABLE') return { kind: 'askRemote', ask: { message: result.message } }
  if (result.code === 'REMOTE_CHOICE') return { kind: 'askRemote', ask: { message: result.message, remotes: result.remotes ?? [] } }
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
