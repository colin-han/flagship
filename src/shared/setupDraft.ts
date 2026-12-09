import type { Priority } from './types'
import type { ChatState } from './setupChat'
import { isTaskLevel, type TaskLevel } from './dispatchRules'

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
  | { op: 'settings'; patch: Partial<SetupDraftSettings> }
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

/** 应用一个操作，返回新草案（不修改入参）；不合法时抛错，草案不变。 */
export function applyDraftOp(draft: SetupDraft, op: DraftOp): SetupDraft {
  const next: SetupDraft = { ...draft, settings: { ...draft.settings }, discussions: [...draft.discussions], tasks: [...draft.tasks], rev: draft.rev + 1 }
  switch (op.op) {
    case 'settings': {
      for (const [k, v] of Object.entries(op.patch) as [keyof SetupDraftSettings, string | undefined][]) {
        if (v === undefined) continue
        next.settings[k] = k === 'goal' ? v.trim() : v.replace(/\s+/g, ' ').trim()
      }
      if (/\s/.test(next.settings.mainBranch)) throw new Error('主工作分支名不能含空白')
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
    `项目名称：${s.name || '（未定）'}`,
    `主工作分支：${s.mainBranch || '（未确认）'}`,
    `项目目标：${s.goal || '（空）'}`,
    `D-1 需求初稿：${d.requirement ? `${d.requirement.length} 字` : '（空）'}`,
    `讨论草案：${d.discussions.length === 0 ? '无' : d.discussions.map((x) => `${x.key}「${x.title}」`).join('、')}`,
    `任务草案：${d.tasks.length === 0 ? '无' : d.tasks.map((x) => `${x.key}「${x.title}」${x.priority} L${x.level}`).join('、')}`
  ]
  const block = draftBlockReason(d)
  lines.push(block ? `还不能创建：${block}` : '可以创建：请用户在右侧预览里检查后点「创建项目」')
  return lines.join('\n')
}
