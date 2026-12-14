import type { Priority } from './types'
import type { ChatState } from './setupChat'
import { isTaskLevel, type TaskLevel } from './dispatchRules'
import { normalizeMergeChecks, type MergeChecks } from './mergeChecks'
import { normalizeIcon, type ProjectIcon } from './projectIcon'
import { SLUG_RE } from './projectDefaults'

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
  /** 模型 Profile（选填；空 / @default = 全局默认 Profile） */
  modelProfile?: string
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
  modelProfile?: string
}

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

/** 预览给助手看的摘要（MCP 工具返回值）。 */
export function draftSummary(d: SetupDraft): string {
  const s = d.settings
  const lines = [
    `仓库目录：${s.repoPath || '（未知）'}`,
    `项目名称：${s.name || '（未定）'}`,
    `标识（slug）：${s.slug || '（自动按名称 / 仓库目录名生成）'}`,
    `主工作分支：${s.mainBranch || '（未确认）'}`,
    `发布分支：${s.releaseBranch || '（默认：与主工作分支相同）'}`,
    `项目目标：${s.goal || '（空）'}`,
    `项目图标：${s.icon ? (s.icon.kind === 'file' ? `仓库文件 ${s.icon.path}` : `${s.icon.name} ${s.icon.color}`) : '（默认：按名称与标识自动生成）'}`,
    `worktree 根目录：${s.worktreeRoot || '（默认：~/.flagship/worktrees/<标识>）'}`,
    `worktree 初始化命令：${s.worktreeSetup || '（不配置）'}`,
    `合并前检查：${s.mergeChecks ? `默认档 ${s.mergeChecks.commands.length} 条命令${s.mergeChecks.tiers?.length ? `、${s.mergeChecks.tiers.length} 个分档` : ''}${s.mergeChecks.stress ? '、有压力段' : ''}` : '（不设置：reviewer 读仓库 CLAUDE.md）'}`,
    `模型 Profile：${s.modelProfile || '（默认：全局默认 Profile）'}`,
    `D-1 需求初稿：${d.requirement ? `${d.requirement.length} 字` : '（空）'}`,
    `讨论草案：${d.discussions.length === 0 ? '无' : d.discussions.map((x) => `${x.key}「${x.title}」`).join('、')}`,
    `任务草案：${d.tasks.length === 0 ? '无' : d.tasks.map((x) => `${x.key}「${x.title}」${x.priority} L${x.level}`).join('、')}`
  ]
  const block = draftBlockReason(d)
  lines.push(block ? `还不能创建：${block}` : '可以创建：请用户在右侧预览里检查后点「创建项目」')
  return lines.join('\n')
}
