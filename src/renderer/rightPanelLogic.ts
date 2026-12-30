import type { Task } from '@shared/types'
import { taskStage } from '@shared/release'
import { noWait, sortOpenTasks, type WaitOf } from './taskRowLogic'
import { childrenOf, topTasks } from './mainView'

export type SectionKey = 'discussions' | 'tasks' | 'doneTasks' | 'pending' | 'archivedDiscussions' | 'git'

/** 默认折叠状态：已完成任务默认收起，其余分段默认展开。 */
export const DEFAULT_COLLAPSED: Record<SectionKey, boolean> = { discussions: false, tasks: false, doneTasks: true, pending: false, archivedDiscussions: true, git: true }

/** 解析 localStorage 中保存的折叠状态；缺失 / 类型不对的字段回退默认值，损坏的 JSON 用默认值。 */
export function parseCollapsed(raw: string | null): Record<SectionKey, boolean> {
  if (!raw) return { ...DEFAULT_COLLAPSED }
  try {
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null) return { ...DEFAULT_COLLAPSED }
    const o = p as Partial<Record<SectionKey, unknown>>
    const pick = (k: SectionKey): boolean => (typeof o[k] === 'boolean' ? o[k] : DEFAULT_COLLAPSED[k])
    return { discussions: pick('discussions'), tasks: pick('tasks'), doneTasks: pick('doneTasks'), pending: pick('pending'), archivedDiscussions: pick('archivedDiscussions'), git: pick('git') }
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

/** 只用到的 Storage 读写子集（便于单测注入）。 */
export interface KvStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 旧的全局键（所有项目共用，TK-436 之前）：新项目第一次读不到自己的键时用它作初值，保留不删。 */
export const LEGACY_COLLAPSED_KEY = 'flagship.rightPanel.collapsed'
export const LEGACY_PHASE_GROUPS_KEY = 'flagship.rightPanel.phaseGroups'
export const collapsedKey = (slug: string): string => `${LEGACY_COLLAPSED_KEY}:${slug}`
export const phaseGroupsKey = (slug: string): string => `${LEGACY_PHASE_GROUPS_KEY}:${slug}`

/** 读某项目的分段折叠状态：自己的键 → 旧全局键 → 默认值；存储抛错用默认值。 */
export function loadCollapsedFor(storage: Pick<KvStorage, 'getItem'>, slug: string): Record<SectionKey, boolean> {
  try {
    return parseCollapsed(storage.getItem(collapsedKey(slug)) ?? storage.getItem(LEGACY_COLLAPSED_KEY))
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

export function saveCollapsedFor(storage: Pick<KvStorage, 'setItem'>, slug: string, state: Record<SectionKey, boolean>): void {
  try {
    storage.setItem(collapsedKey(slug), JSON.stringify(state))
  } catch {
    // 存储不可用时折叠状态仅在本次运行内有效。
  }
}

function parseGroups(raw: string | null): Record<string, boolean> {
  if (!raw) return {}
  try {
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null || Array.isArray(p)) return {}
    return Object.fromEntries(Object.entries(p).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean>
  } catch {
    return {}
  }
}

/** 读某项目的阶段分组折叠状态（groupKey → 是否折叠）：自己的键 → 旧全局键 → 空。 */
export function loadPhaseGroupsFor(storage: Pick<KvStorage, 'getItem'>, slug: string): Record<string, boolean> {
  try {
    return parseGroups(storage.getItem(phaseGroupsKey(slug)) ?? storage.getItem(LEGACY_PHASE_GROUPS_KEY))
  } catch {
    return {}
  }
}

export function savePhaseGroupsFor(storage: Pick<KvStorage, 'setItem'>, slug: string, state: Record<string, boolean>): void {
  try {
    storage.setItem(phaseGroupsKey(slug), JSON.stringify(state))
  } catch {
    // 存储不可用时仅本次运行有效
  }
}

/** 父任务分组的折叠记录（任务号 → 是否收起），按项目存。 */
export const mainFoldsKey = (slug: string): string => `flagship.rightPanel.mainFolds:${slug}`

export function loadMainFoldsFor(storage: Pick<KvStorage, 'getItem'>, slug: string): Record<string, boolean> {
  try {
    return parseGroups(storage.getItem(mainFoldsKey(slug)))
  } catch {
    return {}
  }
}

export function saveMainFoldsFor(storage: Pick<KvStorage, 'setItem'>, slug: string, state: Record<string, boolean>): void {
  try {
    storage.setItem(mainFoldsKey(slug), JSON.stringify(state))
  } catch {
    // 存储不可用时仅本次运行有效
  }
}

/** 右栏页签（TK-31）：固定顺序；「文件」页先占位，后续任务接入内容。 */
export type PanelTab = 'board' | 'git' | 'files'
export const PANEL_TABS: readonly { key: PanelTab; label: string }[] = [
  { key: 'board', label: '看板' },
  { key: 'git', label: 'Git' },
  { key: 'files', label: '文件' }
]
/** 页签快捷键（TK-512）：⇧⌘B 看板 / ⇧⌘G Git / ⇧⌘F 文件；注册表 id 与按键码一一对应。 */
export const PANEL_TAB_SHORTCUTS: Record<PanelTab, { id: string; code: string }> = {
  board: { id: 'panelTabBoard', code: 'KeyB' },
  git: { id: 'panelTabGit', code: 'KeyG' },
  files: { id: 'panelTabFiles', code: 'KeyF' }
}

type TabKeyLike = Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>

/**
 * 解析页签快捷键：主修饰键（mac ⌘ / 其他 Ctrl）+ ⇧ + B / G / F；其他返回 null。
 * 多按了 ⌥、mac 上多按 ⌃ 都不算；用 `code` 判断（与键盘布局、输入法无关）。
 */
export function panelTabShortcut(e: TabKeyLike, isMac: boolean): PanelTab | null {
  if (!(isMac ? e.metaKey : e.ctrlKey) || !e.shiftKey || e.altKey || (isMac && e.ctrlKey)) return null
  const hit = PANEL_TABS.find((t) => PANEL_TAB_SHORTCUTS[t.key].code === e.code)
  return hit ? hit.key : null
}

/**
 * 页签快捷键的效果：右栏展开且当前就是这个页签 → 收起右栏（同 ⌘K）；
 * 否则（右栏收起，或当前在别的页签）→ 展开右栏并切到这个页签。
 */
export function resolvePanelTabShortcut(state: { rightCollapsed: boolean; current: PanelTab }, target: PanelTab): { rightCollapsed: boolean; tab: PanelTab } {
  if (!state.rightCollapsed && state.current === target) return { rightCollapsed: true, tab: state.current }
  return { rightCollapsed: false, tab: target }
}

const isPanelTab = (v: unknown): v is PanelTab => v === 'board' || v === 'git' || v === 'files'

export const parsePanelTab = (raw: string | null): PanelTab => (isPanelTab(raw) ? raw : 'board')

/** 旧的全局页签键不设（页签从一开始就按项目存）；存储键与折叠状态同一前缀风格。 */
export const panelTabKey = (slug: string): string => `flagship.rightPanel.tab:${slug}`

/** 读某项目的当前页签：自己的键 → 「看板」；存储抛错 / 值不合法都回退看板。 */
export function loadPanelTabFor(storage: Pick<KvStorage, 'getItem'>, slug: string): PanelTab {
  try {
    return parsePanelTab(storage.getItem(panelTabKey(slug)))
  } catch {
    return 'board'
  }
}

export function savePanelTabFor(storage: Pick<KvStorage, 'setItem'>, slug: string, tab: PanelTab): void {
  try {
    storage.setItem(panelTabKey(slug), tab)
  } catch {
    // 存储不可用时页签仅在本次运行内有效
  }
}

/** 合并时间（毫秒）：mergedAt，旧任务没有时退回 updatedAt。 */
export const mergedTimeOf = (t: Task): number => {
  const ms = Date.parse(t.mergedAt ?? t.updatedAt)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * 任务拆成三组（TK-67 / TK-159 / TK-194 / TK-200）：未收尾（按 sortOpenTasks 的状态档排序，等待中排在最后，其中等用户处理的排最前）、
 * 待发布（设置了发布分支的 merged，按合并时间倒序）、已完成（released / done / cancelled，以及没设置发布分支时的 merged，按更新时间倒序）。
 * 只返回顶层任务：子任务跟着父任务显示（docs/requirements/subtasks.md §3）。不修改入参。
 */
export function splitTasks(tasks: Task[], now: number, hasRelease = false, waitOf: WaitOf = noWait): { open: Task[]; pending: Task[]; done: Task[] } {
  const stage = (t: Task): ReturnType<typeof taskStage> => taskStage(t, hasRelease)
  const top = topTasks(tasks)
  return {
    // 按状态档排序（等用户处理 → 需要关注 → 执行中 → 待合并 → 待派单 → 其他等待中），同档按优先级、任务号倒序（TK-200）
    open: sortOpenTasks(top.filter((t) => stage(t) === 'open'), now, (id) => childrenOf(id, tasks), waitOf),
    pending: top.filter((t) => stage(t) === 'pending').sort((a, b) => mergedTimeOf(b) - mergedTimeOf(a) || b.id.localeCompare(a.id)),
    done: top.filter((t) => stage(t) === 'done').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  }
}

/** 已完成组每次最多显示的条数，其余点“显示更多”（TK-200）。 */
export const DONE_PAGE_SIZE = 20

/** 取前 limit 条，并给出剩余条数。 */
export function pageSlice<T>(items: readonly T[], limit: number): { shown: T[]; rest: number } {
  return { shown: items.slice(0, limit), rest: Math.max(0, items.length - limit) }
}

/**
 * 待发布组头的提示（TK-448）：主工作分支领先发布分支的提交数（即还没发布的提交，`git rev-list --count <发布分支>..<主工作分支>`）。
 * 没有领先（0 / 未知）时返回 undefined，不显示。
 */
export function pendingAheadText(releaseBranch: string, aheadOfRelease: number | undefined): string | undefined {
  return aheadOfRelease !== undefined && aheadOfRelease > 0 ? `领先 ${releaseBranch} ${aheadOfRelease} 个提交（未发布）` : undefined
}
