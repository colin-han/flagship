import { describe, expect, it } from 'vitest'
import type { Discussion, Scheduler, Task } from '../../src/shared/types'
import type { WatcherConfig, WatcherStatus, WatcherView } from '../../src/shared/watcher'
import {
  AUX_PREFIX,
  auxTargets,
  createHintTracker,
  hintsVisible,
  isOverviewKey,
  numberMap,
  primaryTargets,
  resolveShortcut,
  shortcutAction,
  type HeldMods,
  type ShortcutTarget
} from '../../src/renderer/shortcuts'
import { SHORTCUTS, shortcutKeys } from '../../src/shared/shortcutRegistry'

const NOW = Date.parse('2026-02-01T12:00:00Z')
const disc = (id: string, status: Discussion['status'] = 'discussing', o: Partial<Discussion> = {}): Discussion => ({ id, title: id, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-02-01T11:00:00Z', body: '', ...o })
const task = (id: string, status: Task['status'], priority: Task['priority'] = 'P1'): Task => ({ id, title: id, status, priority, createdBy: 'x', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-02-01T11:59:00Z', body: '' })
const cfg = (o: Partial<WatcherConfig> = {}): WatcherConfig => ({ enabled: true, approved: true, debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, createdBy: 'architect', createdAt: '', updatedAt: '', ...o })
const status = (): WatcherStatus => ({ state: 'running', failures: 0, buffered: 0, batches: 0 })
const watcher = (name: string, o: Partial<WatcherConfig> = {}): WatcherView => ({ name, sessionName: `p-${name}`, config: cfg(o), status: status(), summary: '' })
const sched = (id: string, archived = false): Scheduler => ({ id, name: `s-${id.slice(2)}`, title: id, enabled: true, archived, createdBy: 'triage', createdAt: '', updatedAt: '', cron: '0 9 * * *', task: { title: 't', priority: 'P2' }, skipIfOpen: true, body: '' })

describe('primaryTargets：⌘数字编号', () => {
  it('讨论在前、任务在后；已归档讨论与已合并 / 已完成任务不编号；review 任务也编号', () => {
    const t = primaryTargets(
      [disc('D-1', 'needs-user'), disc('D-2', 'settled', { updatedAt: '2026-02-01T10:00:00Z' }), disc('D-3', 'discussing')],
      [],
      [task('TK-1', 'in_progress'), task('TK-2', 'review'), task('TK-3', 'todo'), task('TK-4', 'merged'), task('TK-5', 'done'), task('TK-6', 'rejected')],
      NOW,
      false
    )
    const refs = t.map((x) => x.ref)
    expect(refs.slice(0, 2).sort()).toEqual(['D-1', 'D-3']) // D-2 定论超过 5 分钟：归档
    expect(refs.slice(2).sort()).toEqual(['TK-1', 'TK-2', 'TK-3', 'TK-6'])
    expect(refs).not.toContain('D-2')
    expect(refs).not.toContain('TK-4')
    expect(refs).not.toContain('TK-5')
  })
  it('置顶讨论排在最前', () => {
    const t = primaryTargets([disc('D-1', 'needs-user'), disc('D-2', 'discussing', { pinned: true })], [], [], NOW, false)
    expect(t.map((x) => x.ref)).toEqual(['D-2', 'D-1'])
  })
  it('3 个讨论后 ⌘4 是第一个任务', () => {
    const t = primaryTargets([disc('D-1'), disc('D-2'), disc('D-3')], [], [task('TK-1', 'in_progress')], NOW, false)
    expect(t[3]?.ref).toBe('TK-1')
    expect(numberMap(t).get('TK-1')).toBe(4)
  })
  it('只取前 9 个', () => {
    const ds = Array.from({ length: 7 }, (_, i) => disc(`D-${i + 1}`))
    const ts = Array.from({ length: 5 }, (_, i) => task(`TK-${i + 1}`, 'todo'))
    const t = primaryTargets(ds, [], ts, NOW, false)
    expect(t).toHaveLength(9)
    expect(numberMap(t).has('TK-3')).toBe(false)
  })
  it('讨论总聚焦回复框；任务只有留言开放时才聚焦（review 只打开面板）', () => {
    const t = primaryTargets([disc('D-1')], [], [task('TK-1', 'in_progress'), task('TK-2', 'todo'), task('TK-3', 'review')], NOW, false)
    expect(t.find((x) => x.ref === 'TK-3')?.focus).toBe(false)
    expect(t.find((x) => x.ref === 'D-1')?.focus).toBe(true)
    expect(t.find((x) => x.ref === 'TK-1')?.focus).toBe(true)
    expect(t.find((x) => x.ref === 'TK-2')?.focus).toBe(true)
  })
  it('不修改入参', () => {
    const tasks = [task('TK-2', 'todo', 'P2'), task('TK-1', 'todo', 'P0')]
    const copy = [...tasks]
    primaryTargets([], [], tasks, NOW, false)
    expect(tasks).toEqual(copy)
  })
})

describe('auxTargets：⌥⌘数字编号', () => {
  it('watcher 在前、scheduler 在后，跳过已归档，只打开详情不聚焦', () => {
    const t = auxTargets([watcher('b'), watcher('a'), watcher('old', { archived: true })], [sched('S-2'), sched('S-1'), sched('S-3', true)])
    expect(t.map((x) => x.ref)).toEqual(['watcher:a', 'watcher:b', 'S-1', 'S-2'])
    expect(t.every((x) => !x.focus)).toBe(true)
  })
  it('超过 9 个截断', () => {
    const t = auxTargets(
      Array.from({ length: 6 }, (_, i) => watcher(`w${i}`)),
      Array.from({ length: 6 }, (_, i) => sched(`S-${i + 1}`))
    )
    expect(t).toHaveLength(9)
  })
  it('提示前缀', () => {
    expect(AUX_PREFIX).toBe('⌥⌘')
  })
})

const key = (code: string, o: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o })

describe('shortcutAction：快捷键分发', () => {
  it('⌘E 聚焦主入口', () => {
    expect(shortcutAction(key('KeyE', { metaKey: true }), true)).toEqual({ kind: 'focusMain' })
  })
  it('⌘1~9 / ⌥⌘1~9', () => {
    expect(shortcutAction(key('Digit1', { metaKey: true }), true)).toEqual({ kind: 'primary', n: 1 })
    expect(shortcutAction(key('Digit9', { metaKey: true }), true)).toEqual({ kind: 'primary', n: 9 })
    expect(shortcutAction(key('Digit2', { metaKey: true, altKey: true }), true)).toEqual({ kind: 'aux', n: 2 })
  })
  it('0、字母、其他修饰组合不响应', () => {
    expect(shortcutAction(key('Digit0', { metaKey: true }), true)).toBeNull()
    expect(shortcutAction(key('KeyC', { metaKey: true }), true)).toBeNull()
    expect(shortcutAction(key('Digit3', { metaKey: true, shiftKey: true }), true)).toBeNull()
    expect(shortcutAction(key('Digit3', { metaKey: true, ctrlKey: true }), true)).toBeNull()
    expect(shortcutAction(key('KeyE', { metaKey: true, altKey: true }), true)).toBeNull()
    expect(shortcutAction(key('Digit1'), true)).toBeNull()
  })
  it('mac 上 Ctrl+E（终端行尾）不被占用；其他平台用 Ctrl', () => {
    expect(shortcutAction(key('KeyE', { ctrlKey: true }), true)).toBeNull()
    expect(shortcutAction(key('KeyE', { ctrlKey: true }), false)).toEqual({ kind: 'focusMain' })
    expect(shortcutAction(key('KeyE', { metaKey: true }), false)).toBeNull()
  })
})

describe('resolveShortcut', () => {
  const primary: ShortcutTarget[] = [
    { ref: 'D-1', focus: true },
    { ref: 'TK-1', focus: false }
  ]
  const aux: ShortcutTarget[] = [{ ref: 'watcher:a', focus: false }]
  it('编号落到对应条目；超出范围无效果', () => {
    expect(resolveShortcut({ kind: 'primary', n: 1 }, primary, aux)).toEqual({ kind: 'open', ref: 'D-1', focus: true })
    expect(resolveShortcut({ kind: 'primary', n: 2 }, primary, aux)).toEqual({ kind: 'open', ref: 'TK-1', focus: false })
    expect(resolveShortcut({ kind: 'primary', n: 3 }, primary, aux)).toBeNull()
    expect(resolveShortcut({ kind: 'aux', n: 1 }, primary, aux)).toEqual({ kind: 'open', ref: 'watcher:a', focus: false })
    expect(resolveShortcut({ kind: 'aux', n: 2 }, primary, aux)).toBeNull()
    expect(resolveShortcut({ kind: 'focusMain' }, [], [])).toEqual({ kind: 'focusMain' })
  })
})

describe('提示显示（TK-171）：任一修饰键按住就显示全部', () => {
  const held = (o: Partial<HeldMods>): HeldMods => ({ meta: false, alt: false, ctrl: false, shift: false, ...o })
  it('heldMods 非空即显示，不按修饰键过滤', () => {
    expect(hintsVisible(held({ meta: true }))).toBe(true)
    expect(hintsVisible(held({ alt: true }))).toBe(true)
    expect(hintsVisible(held({ ctrl: true }))).toBe(true)
    expect(hintsVisible(held({ meta: true, alt: true }))).toBe(true)
    expect(hintsVisible(null)).toBe(false)
  })
})

describe('createHintTracker：按下修饰键立即显示（TK-175）', () => {
  const ev = (k: string, o: Partial<{ metaKey: boolean; altKey: boolean; ctrlKey: boolean; shiftKey: boolean }> = {}) => ({ key: k, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, ...o })
  function setup() {
    const changes: Array<HeldMods | null> = []
    const tracker = createHintTracker({ onChange: (h) => changes.push(h) })
    return { changes, tracker }
  }
  const META = { meta: true, alt: false, ctrl: false, shift: false }

  it('按下 ⌘ 无需等待立即显示，松开立即隐藏', () => {
    const { changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    expect(changes).toEqual([META])
    tracker.keyup(ev('Meta'))
    expect(changes).toEqual([META, null])
  })
  it('按了其他键（⌘C）立即隐藏，且松开全部修饰键前不再显示', () => {
    const { changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    tracker.keydown(ev('c', { metaKey: true }))
    expect(changes).toEqual([META, null])
    tracker.keyup(ev('c', { metaKey: true })) // 非修饰键松开：不重新显示
    tracker.keydown(ev('Alt', { metaKey: true, altKey: true })) // 仍按着 ⌘ 时再按 ⌥：也不显示
    expect(changes).toEqual([META, null])
    tracker.keyup(ev('Alt', { metaKey: true }))
    tracker.keyup(ev('Meta')) // 全部松开后恢复
    tracker.keydown(ev('Meta', { metaKey: true }))
    expect(changes).toEqual([META, null, META])
  })
  it('已显示时再按 ⌥：立即更新为 ⌥⌘；松开其一仍显示，松开全部隐藏', () => {
    const { changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    tracker.keydown(ev('Alt', { metaKey: true, altKey: true }))
    expect(changes).toEqual([META, { meta: true, alt: true, ctrl: false, shift: false }])
    tracker.keyup(ev('Alt', { metaKey: true }))
    expect(changes.at(-1)).toEqual(META)
    tracker.keyup(ev('Meta'))
    expect(changes.at(-1)).toBeNull()
  })
  it('窗口失焦立即隐藏；只按 Shift / 平时打字不触发', () => {
    const { changes, tracker } = setup()
    tracker.keydown(ev('a'))
    tracker.keydown(ev('Shift', { shiftKey: true }))
    expect(changes).toEqual([])
    tracker.keyup(ev('Shift'))
    tracker.keydown(ev('Meta', { metaKey: true }))
    tracker.blur()
    expect(changes).toEqual([META, null])
  })
  it('⌃ 也能被检测（提示机制通用）', () => {
    const { changes, tracker } = setup()
    tracker.keydown(ev('Control', { ctrlKey: true }))
    expect(changes).toEqual([{ meta: false, alt: false, ctrl: true, shift: false }])
  })
})

describe('isOverviewKey（TK-211，⇧⌘O 跨项目总览）', () => {
  const key = (o: Partial<{ code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({ code: 'KeyO', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o })
  it('macOS：⇧⌘O 命中；缺 Shift、带 ⌥ / ⌃ 都不命中', () => {
    expect(isOverviewKey(key({ metaKey: true, shiftKey: true }), true)).toBe(true)
    expect(isOverviewKey(key({ metaKey: true }), true)).toBe(false)
    expect(isOverviewKey(key({ metaKey: true, shiftKey: true, altKey: true }), true)).toBe(false)
    expect(isOverviewKey(key({ metaKey: true, shiftKey: true, ctrlKey: true }), true)).toBe(false)
    expect(isOverviewKey(key({ metaKey: true, shiftKey: true, code: 'KeyM' }), true)).toBe(false)
  })
  it('其他平台：⇧Ctrl+O 命中', () => {
    expect(isOverviewKey(key({ ctrlKey: true, shiftKey: true }), false)).toBe(true)
    expect(isOverviewKey(key({ metaKey: true, shiftKey: true }), false)).toBe(false)
  })
  it('已在注册表登记，且不与其他快捷键的按键重复', () => {
    expect(shortcutKeys('overview')).toBe('⇧⌘O')
    expect(SHORTCUTS.filter((s) => s.keys === '⇧⌘O')).toHaveLength(1)
  })
})
