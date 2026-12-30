import { noWait, type WaitOf } from './taskRowLogic'
import type { Discussion, FlagshipEvent, Phase, Scheduler, Task, TaskStatus } from '@shared/types'
import type { MonitorView } from '@shared/monitor'
import { canComment } from '@flagship/board-core'
import { splitDiscussions } from './discussionArchive'
import { splitTasks } from './rightPanelLogic'
import { childrenOf } from './mainView'
import { hasPhases, phaseSections } from './phaseLogic'
import { visibleSchedulers } from './schedulerLogic'
import { visibleMonitors } from './monitorLogic'
import { monitorRef } from './components/labels'

/** 快捷键编号只用 1~9，超出的条目没有快捷键。 */
export const MAX_SHORTCUT_NUMBER = 9

/** monitor / scheduler 的快捷键修饰键（D-18 待用户定论：⌥⌘ / ⌃⌘ / ⇧⌘）；改这里与 {@link AUX_PREFIX} 即可。 */
export const AUX_MOD: 'alt' | 'ctrl' | 'shift' = 'alt'
/** 与 {@link AUX_MOD} 对应的提示前缀（⌃⌥⇧⌘ 顺序）。 */
export const AUX_PREFIX = '⌥⌘'

/** 编号目标：打开哪个详情，以及打开后是否聚焦其输入框。 */

export interface ShortcutTarget {
  ref: string
  /** 打开后聚焦输入框（讨论回复框 / 任务留言框）；留言已关闭的任务为 false。 */
  focus: boolean
}

/** 编号用的任务状态：进行中 / 已打回 / 待审查 / 待认领（不含待发布、已完成；D-18：review 也算）。 */
const NUMBERED_TASK_STATUS: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['in_progress', 'rejected', 'review', 'todo'])

/**
 * ⌘数字的编号目标：右栏"讨论"区的活跃讨论（Pin 在前，不含已归档）在前，其后是进行中 / 待认领的任务（按右栏顺序），
 * 共取前 9 个；有阶段时任务顺序与右栏一致（随时 → 当前阶段 → 未来阶段，TK-194）。不修改入参。
 */
export function primaryTargets(discussions: readonly Discussion[], events: readonly FlagshipEvent[], tasks: readonly Task[], now: number, hasRelease: boolean, phases: readonly Phase[] = [], expanded: (main: Task) => boolean = () => true, waitOf: WaitOf = noWait): ShortcutTarget[] {
  const { active } = splitDiscussions(discussions, events, now)
  const top = hasPhases(phases) ? phaseSections(tasks, phases, now, hasRelease, waitOf).sections.flatMap((s) => s.open) : splitTasks([...tasks], now, hasRelease, waitOf).open
  // 按显示顺序：展开的父任务后面接它的子任务
  const open = top.flatMap((t) => [t, ...(expanded(t) ? childrenOf(t.id, tasks) : [])])
  const out: ShortcutTarget[] = [
    ...active.map((d) => ({ ref: d.id, focus: true })),
    ...open.filter((t) => NUMBERED_TASK_STATUS.has(t.status)).map((t) => ({ ref: t.id, focus: canComment(t.status) }))
  ]
  return out.slice(0, MAX_SHORTCUT_NUMBER)
}

/** ⌥⌘数字的编号目标：未归档的 Monitor 在前、scheduler 在后（与左栏顺序一致），前 9 个；只打开详情，不聚焦。 */
export function auxTargets(monitors: readonly MonitorView[], schedulers: readonly Scheduler[]): ShortcutTarget[] {
  const out: ShortcutTarget[] = [...visibleMonitors(monitors).map((w) => ({ ref: monitorRef(w.name), focus: false })), ...visibleSchedulers(schedulers).map((s) => ({ ref: s.id, focus: false }))]
  return out.slice(0, MAX_SHORTCUT_NUMBER)
}

/** ref → 编号（1 起）。 */
export function numberMap(targets: readonly ShortcutTarget[]): Map<string, number> {
  return new Map(targets.map((t, i) => [t.ref, i + 1]))
}

export type ShortcutAction = { kind: 'focusMain' } | { kind: 'primary'; n: number } | { kind: 'aux'; n: number }

type KeyLike = Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>

const DIGIT = /^(?:Digit|Numpad)([1-9])$/

/** 额外修饰键的状态：{@link AUX_MOD} 指定的那个，以及其余两个是否被按下。 */
function extraMods(e: KeyLike, isMac: boolean): { aux: boolean; others: boolean } {
  const down = { alt: e.altKey, ctrl: isMac && e.ctrlKey, shift: e.shiftKey } // 非 mac 的 Ctrl 就是主修饰键
  const aux = down[AUX_MOD]
  const others = (['alt', 'ctrl', 'shift'] as const).some((k) => k !== AUX_MOD && down[k])
  return { aux, others }
}

/**
 * 把按键解析成快捷键动作：⌘E、⌘1~9、⌥⌘1~9（额外修饰键见 {@link AUX_MOD}）；其他返回 null。
 * 主修饰键：mac 为 ⌘，其他平台为 Ctrl（Ctrl+E 在 mac 终端里是行尾，不能占用）。用 `code` 判断（⌥ 会改变 `key`）。
 */
export function shortcutAction(e: KeyLike, isMac: boolean): ShortcutAction | null {
  if (!(isMac ? e.metaKey : e.ctrlKey)) return null
  const { aux, others } = extraMods(e, isMac)
  if (others) return null
  if (e.code === 'KeyE' && !aux) return { kind: 'focusMain' }
  const m = DIGIT.exec(e.code)
  if (!m) return null
  const n = Number(m[1])
  return aux ? { kind: 'aux', n } : { kind: 'primary', n }
}

/**
 * ⌃数字（TK-180）：切换到第 n 个已启动的项目。只在 mac 上启用（非 mac 的 Ctrl 是主修饰键，Ctrl+数字已用于打开讨论 / 任务）；
 * 必须只按了 ⌃（⌘ / ⌥ / ⇧ 同时按下的组合不算），不影响 ⌘数字与 ⌥⌘数字。用 `code` 判断。
 */
export function projectSwitchIndex(e: KeyLike, isMac: boolean): number | null {
  if (!isMac || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null
  const m = DIGIT.exec(e.code)
  return m ? Number(m[1]) : null
}

/** ⇧⌘M（TK-183）：打开 / 关闭 Roadmap 面板。主修饰键 + Shift，不带 ⌥ / ⌃。 */
export function isCoordinatorKey(e: KeyLike, isMac: boolean): boolean {
  return (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyE'
}

export function isRoadmapKey(e: KeyLike, isMac: boolean): boolean {
  return (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyM'
}

export type ShortcutEffect = { kind: 'focusMain' } | { kind: 'open'; ref: string; focus: boolean }

/** 把动作落到具体效果：编号没有对应条目时返回 null（什么也不做）。 */
export function resolveShortcut(action: ShortcutAction, primary: readonly ShortcutTarget[], aux: readonly ShortcutTarget[]): ShortcutEffect | null {
  if (action.kind === 'focusMain') return { kind: 'focusMain' }
  const t = (action.kind === 'primary' ? primary : aux)[action.n - 1]
  return t ? { kind: 'open', ref: t.ref, focus: t.focus } : null
}

/** 提示用的修饰键状态。 */
export interface HeldMods {
  meta: boolean
  alt: boolean
  ctrl: boolean
  shift: boolean
}

/**
 * 提示是否显示（TK-171）：只要按住 ⌘ / ⌥ / ⌃ 中任意一个（或多个）超过 400ms，所有快捷键提示都显示，不按修饰键过滤；
 * 松开全部后隐藏。heldMods 非 null 即表示已满足以上条件（见 {@link createHintTracker}）。
 */
export const hintsVisible = (held: HeldMods | null): boolean => held !== null

const MOD_KEYS: ReadonlySet<string> = new Set(['Meta', 'Alt', 'Control', 'Shift'])

type ModEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'altKey' | 'ctrlKey' | 'shiftKey'>

const heldOf = (e: ModEvent): HeldMods => ({ meta: e.metaKey, alt: e.altKey, ctrl: e.ctrlKey, shift: e.shiftKey })
const anyHint = (h: HeldMods): boolean => h.meta || h.alt || h.ctrl // 只有 shift 不触发提示

export interface HintTracker {
  keydown(e: ModEvent): void
  keyup(e: ModEvent): void
  /** 窗口失焦：立即隐藏。 */
  blur(): void
  dispose(): void
}

export interface HintTrackerDeps {
  /** 提示状态变化：null 为隐藏，否则为当前按住的修饰键。 */
  onChange(held: HeldMods | null): void
}

/**
 * 修饰键按住检测（TK-175）：按下 ⌘ / ⌥ / ⌃ 立即显示（淡入由 CSS 负责）；松开全部、按了其他键、窗口失焦时立即隐藏。
 * 按了其他键（如 ⌘C）后，要等修饰键全部松开才会再次显示，避免组合键后又冒出来。
 * 已显示时修饰键组合变化（再按下 ⌥）立即更新。
 */
export function createHintTracker(deps: HintTrackerDeps): HintTracker {
  let shown: HeldMods | null = null
  let suppressed = false

  const show = (h: HeldMods | null): void => {
    shown = h
    deps.onChange(h)
  }
  const hide = (): void => {
    if (shown !== null) show(null)
  }
  const sync = (h: HeldMods): void => {
    if (!anyHint(h)) {
      suppressed = false
      hide()
      return
    }
    if (!suppressed) show(h)
  }

  return {
    keydown(e) {
      if (MOD_KEYS.has(e.key)) {
        sync(heldOf(e))
        return
      }
      if (anyHint(heldOf(e))) suppressed = true
      hide()
    },
    keyup(e) {
      if (MOD_KEYS.has(e.key)) sync(heldOf(e))
    },
    blur() {
      suppressed = false
      hide()
    },
    dispose() {
      shown = null
    }
  }
}
