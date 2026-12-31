import type { Priority } from './types'
import type { ChatState } from './setupChat'
import { isTaskLevel, type TaskLevel } from './dispatchRules'
import { CHECK_ITEM_IDS, checkConfigured, checkLabel, DEFAULT_CHECK_SWITCHES, type CheckItem } from './checkSetup'
import { normalizeMergeChecks, type MergeChecks } from './mergeChecks'
import { normalizeIcon, type ProjectIcon } from './projectIcon'
import { setupSlugOf, SLUG_RE } from './projectDefaults'
import { DEFAULT_IDLE_MIN, type AutoHibernate } from './hibernate'
import { normalizeAutoHibernate, parsePortableField, PORTABLE_LABELS, type PortableProjectSettings, type PortableSessionSettings } from './projectSettingsFile'
import type { ExtraPrompts } from './types'
import { DEFAULT_WORKER_COUNTS, isWorkerCount, type WorkerCounts } from './workerCounts'

/**
 * 建项目助手的预览草案（D-96 场景一，TK-472）：助手会话通过专用 MCP 工具写入，用户在预览区逐条编辑；
 * 点「创建项目」时一次性用它建项目、写 D-1 与首批讨论 / 任务。草案只在内存里，不写看板（没有 draft 状态）。
 * 纯函数：主进程（MCP 工具、助手服务）与界面共用同一套操作与校验。
 */

export interface SetupDraftSettings {
  /** 项目名称 */
  name: string
  /** 主工作分支（必填，D-94 O-2：要和用户确认） */
  mainBranch: string
  /** 项目目标（一两句话，写进项目配置） */
  goal: string
  /** 项目标识（选填；空 = 按名称 / 仓库目录名自动生成，TK-478） */
  slug?: string
  /** 仓库目录（TK-481）：助手进程的 cwd；改它要经助手服务校验并重启助手进程，不能只改草案 */
  repoPath?: string
  /** 发布分支（选填；空 = 与主工作分支相同） */
  releaseBranch?: string
  /** 项目图标（选填；空 = 按名称与标识自动生成） */
  icon?: ProjectIcon
  /** worktree 根目录（选填；空 = 默认 ~/.flagship/worktrees/<标识>） */
  worktreeRoot?: string
  /** worktree 初始化命令（选填；空 = 不配置） */
  worktreeSetup?: string
  /** 合并前检查（选填；空 = 不设置，reviewer 回退读仓库 CLAUDE.md） */
  mergeChecks?: MergeChecks
  /** 助手对合并检查的说明，一两句，给用户看 */
  mergeChecksSummary?: string
  /** 创建后让 Architect 配置哪几项检查；不设 = 只有合并检查 */
  checkSwitches?: CheckItem[]
  /** 模型 Profile（选填；空 / @default = 全局默认 Profile） */
  modelProfile?: string
  // 以下五项表单式的新建项目里没有，只来自仓库的项目设置文件（TK-23），或助手按用户要求修改
  /** 主题色（#rrggbb；空 = 自动分配） */
  themeColor?: string
  /** Artifact 目录（仓库内相对路径；空 = 不启用） */
  artifactDir?: string
  /** 附加提示词：common / worker / 角色名 → markdown */
  extraPrompts?: ExtraPrompts
  /** 项目空闲自动休眠；空 = 默认（开启、10 分钟） */
  autoHibernate?: AutoHibernate
  /** 会话列表（可移植字段）；空 = 默认会话 */
  sessions?: PortableSessionSettings[]
  /** 各档 worker 数量（TK-619，用户在预览区改）；空 = 默认 1 / 2 / 2；有会话列表时不用它 */
  workers?: WorkerCounts
}

/** 设置的部分更新：字符串传空串 = 恢复默认；icon / mergeChecks 传 null = 恢复默认。 */
export interface SetupSettingsPatch {
  name?: string
  mainBranch?: string
  goal?: string
  slug?: string
  repoPath?: string
  releaseBranch?: string
  icon?: ProjectIcon | null
  worktreeRoot?: string
  worktreeSetup?: string
  mergeChecks?: MergeChecks | null
  mergeChecksSummary?: string
  checkSwitches?: CheckItem[]
  modelProfile?: string
  /** 以下五项传 null = 恢复默认 */
  themeColor?: string
  artifactDir?: string
  extraPrompts?: ExtraPrompts | null
  autoHibernate?: AutoHibernate | null
  sessions?: PortableSessionSettings[] | null
  workers?: WorkerCounts
}

/** 创建后要交给 Architect 配置的检查：已经填好的不用 */
export const draftCheckSwitches = (s: Pick<SetupDraftSettings, 'mergeChecks' | 'checkSwitches'>): CheckItem[] =>
  (s.checkSwitches ?? DEFAULT_CHECK_SWITCHES).filter((k) => !checkConfigured({ ...(s.mergeChecks ? { mergeChecks: s.mergeChecks } : {}) }, k))

export interface DraftDiscussion {
  /** 草案内的编号（d1、d2…），用于编辑 / 删除 */
  key: string
  title: string
  body: string
}

export interface DraftTask {
  key: string
  title: string
  body: string
  priority: Priority
  level: TaskLevel
}

export interface SetupDraft {
  settings: SetupDraftSettings
  /** D-1 需求初稿（markdown）；为空时 D-1 用项目目标 */
  requirement: string
  discussions: DraftDiscussion[]
  tasks: DraftTask[]
  /** 修改计数（每次操作 +1，界面据此判断是否有更新） */
  rev: number
  /** 仓库里已有的项目设置文件（TK-23）：主工作分支确认后读取，其可移植设置已作为草案的初始值；界面与给助手的摘要据此标明来源 */
  repoFile?: SetupRepoFile
}

/** 仓库的项目设置文件（`.flagship/settings-<主工作分支>.json`）在草案里的记录。 */
export interface SetupRepoFile {
  path: string
  savedAt: string
  /** 文件里的可移植设置 */
  settings: PortableProjectSettings
  /** 没有采用的项及原因（如模型 Profile 本机没有） */
  skipped: string[]
}

export const emptyDraft = (settings: Partial<SetupDraftSettings> = {}): SetupDraft => ({
  settings: { name: '', mainBranch: '', goal: '', ...settings },
  requirement: '',
  discussions: [],
  tasks: [],
  rev: 0
})

/** 草案的修改操作：MCP 工具与预览区编辑都转成它。 */
export type DraftOp =
  | { op: 'settings'; patch: SetupSettingsPatch }
  | { op: 'requirement'; text: string }
  | { op: 'discussion'; key?: string; title: string; body: string }
  | { op: 'task'; key?: string; title: string; body: string; priority?: Priority; level?: number }
  | { op: 'remove'; key: string }

export const PRIORITIES: readonly Priority[] = ['P0', 'P1', 'P2']
/** 首批讨论 / 任务的数量上限（防止助手失控刷屏）。 */
export const MAX_DRAFT_ITEMS = 30
const TITLE_MAX = 120

function nextKey(prefix: 'd' | 't', used: readonly { key: string }[]): string {
  const nums = used.map((x) => Number(x.key.slice(1))).filter((n) => Number.isInteger(n))
  return `${prefix}${Math.max(0, ...nums) + 1}`
}

function cleanTitle(raw: string): string {
  const t = raw.replace(/\s+/g, ' ').trim()
  if (t === '') throw new Error('标题不能为空')
  if (t.length > TITLE_MAX) throw new Error(`标题过长（最多 ${TITLE_MAX} 字）`)
  return t
}

const SINGLE_LINE_FIELDS = ['name', 'mainBranch', 'slug', 'releaseBranch', 'modelProfile', 'worktreeSetup'] as const
const isAbsPath = (p: string): boolean => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)

/** 把部分更新写进设置，返回新设置（不修改入参）；不合法抛错（中文原因）。 */
function applySettingsPatch(target: SetupDraftSettings, patch: SetupSettingsPatch): SetupDraftSettings {
  const out: SetupDraftSettings = { ...target }
  if (patch.goal !== undefined) out.goal = patch.goal.trim()
  for (const k of SINGLE_LINE_FIELDS) {
    const v = patch[k]
    if (v === undefined) continue
    const t = v.replace(/\s+/g, ' ').trim()
    if (k === 'name' || k === 'mainBranch') out[k] = t
    else if (t === '') delete out[k]
    else out[k] = t
  }
  for (const k of ['repoPath', 'worktreeRoot'] as const) {
    const v = patch[k]
    if (v === undefined) continue
    const t = v.trim()
    if (t === '') delete out[k]
    else out[k] = t
  }
  if (patch.icon !== undefined) {
    if (patch.icon === null) delete out.icon
    else {
      const n = normalizeIcon(patch.icon)
      if (n.warn || !n.icon) throw new Error(`图标不合法：${n.warn ?? '图标名 / 颜色不在图标库 / 预设中'}`)
      out.icon = n.icon
    }
  }
  if (patch.mergeChecks !== undefined) {
    const mc = patch.mergeChecks === null ? undefined : normalizeMergeChecks(patch.mergeChecks)
    if (mc) out.mergeChecks = mc
    else delete out.mergeChecks
    // 命令变了，原来的说明就不对了
    delete out.mergeChecksSummary
    if (mc && patch.mergeChecksSummary?.trim()) out.mergeChecksSummary = patch.mergeChecksSummary.trim()
  }
  if (patch.checkSwitches !== undefined) out.checkSwitches = CHECK_ITEM_IDS.filter((k) => patch.checkSwitches?.includes(k))
  if (patch.themeColor !== undefined) {
    if (patch.themeColor.trim() === '') delete out.themeColor
    else out.themeColor = parsePortableField('themeColor', patch.themeColor.trim())
  }
  if (patch.artifactDir !== undefined) {
    if (patch.artifactDir.trim() === '') delete out.artifactDir
    else out.artifactDir = parsePortableField('artifactDir', patch.artifactDir.trim())
  }
  if (patch.extraPrompts !== undefined) {
    if (patch.extraPrompts === null) delete out.extraPrompts
    else out.extraPrompts = parsePortableField('extraPrompts', patch.extraPrompts)
  }
  if (patch.autoHibernate !== undefined) {
    if (patch.autoHibernate === null) delete out.autoHibernate
    else out.autoHibernate = parsePortableField('autoHibernate', patch.autoHibernate)
  }
  if (patch.workers !== undefined) {
    const { H, M, L } = patch.workers
    if (![H, M, L].every(isWorkerCount)) throw new Error('各档 worker 数量必须是 0–5 的整数')
    if (H === DEFAULT_WORKER_COUNTS.H && M === DEFAULT_WORKER_COUNTS.M && L === DEFAULT_WORKER_COUNTS.L) delete out.workers
    else out.workers = { H, M, L }
  }
  if (patch.sessions !== undefined) {
    if (patch.sessions === null) delete out.sessions
    else out.sessions = parsePortableField('sessions', patch.sessions)
  }
  if (/\s/.test(out.mainBranch)) throw new Error('主工作分支名不能含空白')
  if (out.mainBranch.startsWith('-')) throw new Error('主工作分支名不能以 - 开头')
  if (out.releaseBranch !== undefined && (/\s/.test(out.releaseBranch) || out.releaseBranch.startsWith('-'))) throw new Error('发布分支名不能含空白、不能以 - 开头')
  if (out.slug !== undefined && !SLUG_RE.test(out.slug)) throw new Error('标识（slug）需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31')
  if (out.repoPath !== undefined && !isAbsPath(out.repoPath)) throw new Error('仓库目录必须是绝对路径')
  if (out.worktreeRoot !== undefined && !isAbsPath(out.worktreeRoot)) throw new Error('worktree 根目录必须是绝对路径')
  if (out.worktreeSetup !== undefined && out.worktreeSetup.length > 1000) throw new Error('worktree 初始化命令过长')
  return out
}

/** 仓库的项目设置文件能写进草案的字段：可移植字段全部（slug / 仓库目录 / worktree 目录 / 主工作分支不在文件里）。 */
const FILE_KEYS = Object.keys(PORTABLE_LABELS) as (keyof typeof PORTABLE_LABELS)[]

/** 改名称：标识若是按旧名称 / 仓库目录名自动生成的就清掉，让它跟着新名称重新生成；用户填过的保留。 */
function renamed(s: SetupDraftSettings, name: string): SetupDraftSettings {
  const out: SetupDraftSettings = { ...s, name }
  if (s.slug !== undefined && s.slug === setupSlugOf(s.name, s.repoPath ?? '')) delete out.slug
  return out
}

/**
 * 用仓库的项目设置文件预填草案（TK-23）：可移植字段整份来自文件（文件里没有的即恢复默认），slug / 仓库目录 /
 * worktree 目录 / 主工作分支不动。以下情况不采用该项（保持原值）并记入 skipped：文件引用的模型 Profile 本机没有
 * （opts.unknownProfile；采用会让创建失败）、图标 / 发布分支 / 自动休眠不合法。
 */
export function applyRepoFileToDraft(draft: SetupDraft, file: { path: string; savedAt: string; settings: PortableProjectSettings }, opts: { unknownProfile?: string } = {}): SetupDraft {
  const fs = file.settings
  const skipped: string[] = []
  const settings: SetupDraftSettings = renamed(draft.settings, fs.name)
  for (const k of FILE_KEYS) if (k !== 'name') delete settings[k]
  settings.goal = fs.goal
  if (fs.releaseBranch !== undefined) {
    if (/\s/.test(fs.releaseBranch) || fs.releaseBranch.startsWith('-')) skipped.push(`发布分支「${fs.releaseBranch}」不合法，未采用`)
    else settings.releaseBranch = fs.releaseBranch
  }
  if (fs.icon !== undefined) {
    const n = normalizeIcon(fs.icon)
    if (n.warn || !n.icon) skipped.push('项目图标不合法，未采用')
    else settings.icon = n.icon
  }
  if (fs.themeColor !== undefined) settings.themeColor = fs.themeColor
  if (fs.artifactDir !== undefined) settings.artifactDir = fs.artifactDir
  if (fs.worktreeSetup !== undefined) settings.worktreeSetup = fs.worktreeSetup.command // 草案里只有命令；超时等其余设置不带过来
  if (fs.mergeChecks !== undefined) settings.mergeChecks = fs.mergeChecks
  if (fs.extraPrompts !== undefined) settings.extraPrompts = fs.extraPrompts
  if (fs.sessions !== undefined) settings.sessions = fs.sessions
  if (fs.autoHibernate !== undefined) {
    const h = normalizeAutoHibernate(fs.autoHibernate)
    if (h === undefined) skipped.push('自动休眠设置不合法，未采用')
    else if (Object.keys(h).length > 0) settings.autoHibernate = h
  }
  if (fs.modelProfile !== undefined && opts.unknownProfile === undefined) settings.modelProfile = fs.modelProfile
  else if (opts.unknownProfile !== undefined) {
    if (draft.settings.modelProfile !== undefined) settings.modelProfile = draft.settings.modelProfile // 不采用：保持原值
    skipped.push(`模型 Profile「${opts.unknownProfile}」本机没有，未采用`)
  }
  return { ...draft, settings, repoFile: { path: file.path, savedAt: file.savedAt, settings: fs, skipped }, rev: draft.rev + 1 }
}

/** 换了仓库 / 主工作分支后新组合没有设置文件：把预填的字段恢复成预填前的值（base），其余设置沿用草案当前的。 */
export function restoreRepoFile(draft: SetupDraft, base: SetupDraftSettings): SetupDraft {
  const settings = renamed(draft.settings, base.name)
  for (const k of FILE_KEYS) {
    if (k !== 'name') delete settings[k]
  }
  if (base.goal !== undefined) settings.goal = base.goal
  if (base.releaseBranch !== undefined) settings.releaseBranch = base.releaseBranch
  if (base.icon !== undefined) settings.icon = base.icon
  if (base.themeColor !== undefined) settings.themeColor = base.themeColor
  if (base.artifactDir !== undefined) settings.artifactDir = base.artifactDir
  if (base.worktreeSetup !== undefined) settings.worktreeSetup = base.worktreeSetup
  if (base.mergeChecks !== undefined) settings.mergeChecks = base.mergeChecks
  if (base.extraPrompts !== undefined) settings.extraPrompts = base.extraPrompts
  if (base.autoHibernate !== undefined) settings.autoHibernate = base.autoHibernate
  if (base.modelProfile !== undefined) settings.modelProfile = base.modelProfile
  if (base.sessions !== undefined) settings.sessions = base.sessions
  const { repoFile: _drop, ...rest } = draft
  void _drop
  return { ...rest, settings, rev: draft.rev + 1 }
}

/** 当前值仍与仓库设置文件一致的字段（界面标「来自仓库文件」，给助手的摘要据此提醒不要改动）；改过的不再标。 */
export function repoFileFields(draft: SetupDraft | null): Array<keyof typeof PORTABLE_LABELS> {
  if (!draft?.repoFile) return []
  const s = draft.settings as unknown as Record<string, unknown>
  const f = draft.repoFile.settings as unknown as Record<string, unknown>
  // 草案里的 worktree 初始化只有命令（文件里还可能有超时等）；图标按规整后的值比较
  const same = (k: keyof typeof PORTABLE_LABELS): boolean => {
    if (!(k in f)) return false
    if (k === 'worktreeSetup') return s[k] === ((f[k] as { command?: string } | undefined)?.command ?? undefined)
    if (k === 'icon') return JSON.stringify(normalizeIcon(s[k] as ProjectIcon).icon ?? null) === JSON.stringify(normalizeIcon(f[k] as ProjectIcon).icon ?? null)
    return JSON.stringify(s[k] ?? null) === JSON.stringify(f[k] ?? null)
  }
  return FILE_KEYS.filter(same)
}

/** 一个会话的摘要：角色（档位）· 模型 · Model Provider · 运行目录。 */
export function describeSession(s: PortableSessionSettings): string {
  const cwd = s.cwd === 'repo' ? '仓库目录' : s.cwd === 'worktree' ? 'worktree' : '主工作目录'
  return [s.role + (s.tier ? `（${s.tier}）` : ''), s.model, s.modelProvider, cwd].join(' · ')
}

/** 自动休眠设置的摘要。 */
export function describeAutoHibernate(h: AutoHibernate): string {
  return h.enabled === false ? '关闭' : `开启，空闲 ${h.idleMin ?? DEFAULT_IDLE_MIN} 分钟`
}

/** 应用一个操作，返回新草案（不修改入参）；不合法时抛错，草案不变。 */
export function applyDraftOp(draft: SetupDraft, op: DraftOp): SetupDraft {
  const next: SetupDraft = { ...draft, settings: { ...draft.settings }, discussions: [...draft.discussions], tasks: [...draft.tasks], rev: draft.rev + 1 }
  switch (op.op) {
    case 'settings': {
      next.settings = applySettingsPatch(next.settings, op.patch)
      return next
    }
    case 'requirement':
      next.requirement = op.text.trim()
      return next
    case 'discussion': {
      const item: DraftDiscussion = { key: op.key ?? nextKey('d', next.discussions), title: cleanTitle(op.title), body: op.body.trim() }
      const i = next.discussions.findIndex((d) => d.key === item.key)
      if (i >= 0) next.discussions[i] = item
      else if (op.key !== undefined) throw new Error(`没有讨论草案 ${op.key}`)
      else if (next.discussions.length >= MAX_DRAFT_ITEMS) throw new Error(`讨论草案最多 ${MAX_DRAFT_ITEMS} 条`)
      else next.discussions.push(item)
      return next
    }
    case 'task': {
      const prev = op.key === undefined ? undefined : next.tasks.find((t) => t.key === op.key)
      if (op.key !== undefined && !prev) throw new Error(`没有任务草案 ${op.key}`)
      const priority = op.priority ?? prev?.priority ?? 'P1'
      if (!PRIORITIES.includes(priority)) throw new Error('priority 必须是 P0 / P1 / P2')
      const level = op.level ?? prev?.level ?? 3
      if (!isTaskLevel(level)) throw new Error('level 必须是 1–5 的整数（1 最难）')
      const item: DraftTask = { key: prev?.key ?? nextKey('t', next.tasks), title: cleanTitle(op.title), body: op.body.trim(), priority, level }
      if (prev) next.tasks[next.tasks.indexOf(prev)] = item
      else if (next.tasks.length >= MAX_DRAFT_ITEMS) throw new Error(`任务草案最多 ${MAX_DRAFT_ITEMS} 条`)
      else next.tasks.push(item)
      return next
    }
    case 'remove': {
      const before = next.discussions.length + next.tasks.length
      next.discussions = next.discussions.filter((d) => d.key !== op.key)
      next.tasks = next.tasks.filter((t) => t.key !== op.key)
      if (next.discussions.length + next.tasks.length === before) throw new Error(`草案里没有 ${op.key}`)
      return next
    }
  }
}

/** 还不能创建项目的原因（null = 可以创建）。 */
export function draftBlockReason(d: SetupDraft): string | null {
  if (d.settings.name.trim() === '') return '还没有项目名称'
  if (d.settings.mainBranch.trim() === '') return '还没有确认主工作分支'
  return null
}

/** 一次性创建时写进看板的内容（D-1 正文 + 首批讨论 / 任务）。 */
export interface ProjectSeed {
  /** D-1 正文；缺省用项目目标 */
  requirement?: string
  discussions: { title: string; body: string }[]
  tasks: { title: string; body: string; priority: Priority; level: TaskLevel }[]
}

export function seedOfDraft(d: SetupDraft): ProjectSeed {
  return {
    ...(d.requirement.trim() ? { requirement: d.requirement } : {}),
    discussions: d.discussions.map(({ title, body }) => ({ title, body })),
    tasks: d.tasks.map(({ title, body, priority, level }) => ({ title, body, priority, level }))
  }
}

/** 校验 seed（建项目前、写任何文件之前调用）：标题非空、优先级与级别合法、数量不超限。 */
export function validateSeed(seed: ProjectSeed): void {
  if (seed.discussions.length > MAX_DRAFT_ITEMS || seed.tasks.length > MAX_DRAFT_ITEMS) throw new Error(`首批讨论 / 任务各最多 ${MAX_DRAFT_ITEMS} 条`)
  for (const d of seed.discussions) cleanTitle(d.title)
  for (const t of seed.tasks) {
    cleanTitle(t.title)
    if (!PRIORITIES.includes(t.priority)) throw new Error(`任务「${t.title}」的优先级不合法`)
    if (!isTaskLevel(t.level)) throw new Error(`任务「${t.title}」的级别不合法`)
  }
}

/** 建项目助手启动结果（IPC） */
export interface SetupAssistantStartResult {
  id: string
  /** 助手会话名（claude -n），创建项目时记进 ProjectConfig.setupAssistantSession 供成本归属（TK-475） */
  sessionName: string
  draft: SetupDraft
  /** 聊天记录（开场时 app 代发的指令不显示） */
  chat: ChatState
}

/** 助手结束的原因：closed = 用户取消；created = 项目已创建（进程意外退出不算结束，见聊天事件 exited） */
export type SetupAssistantEndReason = 'closed' | 'created'

/**
 * 预览给助手看的摘要（MCP 工具返回值）。仍与仓库项目设置文件一致的设置标着「（来自仓库文件）」，
 * 末尾说明这些设置除非用户要求否则不要改动（TK-23）。
 */
export function draftSummary(d: SetupDraft): string {
  const s = d.settings
  const from = new Set<string>(repoFileFields(d))
  const mark = (k: keyof typeof PORTABLE_LABELS): string => (from.has(k) ? '（来自仓库文件）' : '')
  const lines = [
    `仓库目录：${s.repoPath || '（未知）'}`,
    `项目名称：${s.name || '（未定）'}${mark('name')}`,
    `标识（slug）：${s.slug || '（自动按名称 / 仓库目录名生成）'}`,
    `主工作分支：${s.mainBranch || '（未确认）'}`,
    `发布分支：${s.releaseBranch || '（默认：与主工作分支相同）'}${mark('releaseBranch')}`,
    `项目目标：${s.goal || '（空）'}${mark('goal')}`,
    `项目图标：${s.icon ? (s.icon.kind === 'file' ? `仓库文件 ${s.icon.path}` : `${s.icon.name} ${s.icon.color}`) : '（默认：按名称与标识自动生成）'}${mark('icon')}`,
    `主题色：${s.themeColor || '（默认：自动分配）'}${mark('themeColor')}`,
    `Artifact 目录：${s.artifactDir || '（默认：不启用）'}${mark('artifactDir')}`,
    `worktree 根目录：${s.worktreeRoot || '（默认：~/.flagship/worktrees/<标识>）'}`,
    `worktree 初始化命令：${s.worktreeSetup || '（不配置）'}${mark('worktreeSetup')}`,
    `合并前检查：${s.mergeChecks ? `默认档 ${s.mergeChecks.commands.length} 条命令${s.mergeChecks.tiers?.length ? `、${s.mergeChecks.tiers.length} 个分档` : ''}${s.mergeChecks.full ? `、全量测试 ${s.mergeChecks.full.commands.length} 条命令` : ''}${s.mergeChecks.verify ? `、合并前验证${s.mergeChecks.verify.enabled ? '（打开）' : '（没打开）'}` : ''}${s.mergeChecks.quick ? '、有直改检查设置' : ''}` : '（没填）'}${mark('mergeChecks')}`,
    `创建后由 Architect 配置的检查：${draftCheckSwitches(s).map(checkLabel).join('、') || '无'}`,
    `附加提示词：${s.extraPrompts ? Object.keys(s.extraPrompts).join('、') : '（无）'}${mark('extraPrompts')}`,
    `自动休眠：${s.autoHibernate ? describeAutoHibernate(s.autoHibernate) : '（默认：开启，空闲 10 分钟）'}${mark('autoHibernate')}`,
    `模型 Profile：${s.modelProfile || '（默认：全局默认 Profile）'}${mark('modelProfile')}`,
    `会话：${s.sessions ? s.sessions.map(describeSession).join('；') : '（默认会话）'}${mark('sessions')}`,
    ...(s.workers && !s.sessions ? [`Worker 数量（用户在预览里选的）：H ${s.workers.H}、M ${s.workers.M}、L ${s.workers.L}`] : []),
    `D-1 需求初稿：${d.requirement ? `${d.requirement.length} 字` : '（空）'}`,
    `讨论草案：${d.discussions.length === 0 ? '无' : d.discussions.map((x) => `${x.key}「${x.title}」`).join('、')}`,
    `任务草案：${d.tasks.length === 0 ? '无' : d.tasks.map((x) => `${x.key}「${x.title}」${x.priority} L${x.level}`).join('、')}`
  ]
  const block = draftBlockReason(d)
  lines.push(block ? `还不能创建：${block}` : '可以创建：请用户在右侧预览里检查后点「创建项目」')
  if (d.repoFile && from.size > 0) {
    const names = [...from].map((k) => PORTABLE_LABELS[k as keyof typeof PORTABLE_LABELS]).join('、')
    const notUsed = d.repoFile.skipped.length > 0 ? `没有采用的：${d.repoFile.skipped.join('；')}。` : ''
    lines.push(`以上标着「来自仓库文件」的设置（${names}）读自仓库的 ${d.repoFile.path}，是这个仓库之前保存过的项目设置：除非用户要求，否则不要改动；用户要求改时照常用 setup_settings 改，并在对话里说明改了什么。${notUsed}`)
  }
  return lines.join('\n')
}
