import { describe, expect, it } from 'vitest'
import type { Discussion, Scheduler, Task } from '../../src/shared/types'
import type { WatcherConfig, WatcherStatus, WatcherView } from '../../src/shared/watcher'
import { manualClock } from '../helpers/clock'
import {
  AUX_PREFIX,
  auxTargets,
  createHintTracker,
  HINT_DELAY_MS,
  modsMatch,
  modsOfKeys,
  numberMap,
  primaryTargets,
  resolveShortcut,
  shortcutAction,
  type HeldMods,
  type ShortcutTarget
} from '../../src/renderer/shortcuts'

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
      [task('TK-1', 'in_progress'), task('TK-2', 'review'), task('TK-3', 'todo'), task('TK-4', 'merged'), task('TK-5', 'done'), task('TK-6', 'rejected'), task('TK-7', 'claimed')],
      NOW,
      false
    )
    const refs = t.map((x) => x.ref)
    expect(refs.slice(0, 2).sort()).toEqual(['D-1', 'D-3']) // D-2 定论超过 5 分钟：归档
    expect(refs.slice(2).sort()).toEqual(['TK-1', 'TK-2', 'TK-3', 'TK-6', 'TK-7'])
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

describe('提示匹配', () => {
  const held = (o: Partial<HeldMods>): HeldMods => ({ meta: false, alt: false, ctrl: false, shift: false, ...o })
  it('从文本解析修饰键', () => {
    expect(modsOfKeys('⌘1')).toEqual(held({ meta: true }))
    expect(modsOfKeys('⌥⌘3')).toEqual(held({ meta: true, alt: true }))
    expect(modsOfKeys('⇧⌘↓')).toEqual(held({ meta: true, shift: true }))
  })
  it('按住的修饰键都包含在提示里才显示：只按 ⌘ 显示含 ⌘ 的，只按 ⌥ 只显示含 ⌥ 的，⌥⌘ 只显示该组合', () => {
    expect(modsMatch(held({ meta: true }), modsOfKeys('⌘1'))).toBe(true)
    expect(modsMatch(held({ meta: true }), modsOfKeys('⇧⌘C'))).toBe(true)
    expect(modsMatch(held({ meta: true }), modsOfKeys('⌥⌘1'))).toBe(true)
    expect(modsMatch(held({ alt: true }), modsOfKeys('⌥⌘1'))).toBe(true)
    expect(modsMatch(held({ alt: true }), modsOfKeys('⌘1'))).toBe(false)
    expect(modsMatch(held({ meta: true, alt: true }), modsOfKeys('⌘1'))).toBe(false)
    expect(modsMatch(held({ meta: true, alt: true }), modsOfKeys('⌥⌘1'))).toBe(true)
    expect(modsMatch(held({ ctrl: true }), modsOfKeys('⌘1'))).toBe(false) // ⌃ 目前没有对应提示
    expect(modsMatch(held({ meta: true, shift: true }), modsOfKeys('⌘1'))).toBe(false)
    expect(modsMatch(held({}), modsOfKeys('⌘1'))).toBe(false)
    expect(modsMatch(null, modsOfKeys('⌘1'))).toBe(false)
  })
})

describe('createHintTracker：修饰键按住 400ms 才显示', () => {
  const ev = (k: string, o: Partial<{ metaKey: boolean; altKey: boolean; ctrlKey: boolean; shiftKey: boolean }> = {}) => ({ key: k, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, ...o })
  function setup() {
    const clock = manualClock(0)
    const changes: Array<HeldMods | null> = []
    const tracker = createHintTracker({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, onChange: (h) => changes.push(h) })
    return { clock, changes, tracker }
  }
  const META = { meta: true, alt: false, ctrl: false, shift: false }

  it('按住 ⌘ 不到 400ms 不显示，满 400ms 显示，松开立即隐藏', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(HINT_DELAY_MS - 1)
    expect(changes).toEqual([])
    clock.advance(1)
    expect(changes).toEqual([META])
    tracker.keyup(ev('Meta'))
    expect(changes).toEqual([META, null])
  })
  it('400ms 内松开：从不显示', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(200)
    tracker.keyup(ev('Meta'))
    clock.advance(1000)
    expect(changes).toEqual([])
    expect(clock.pending()).toBe(0)
  })
  it('按了其他键（⌘C）就取消，且松开前不再显示', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(300)
    tracker.keydown(ev('c', { metaKey: true }))
    clock.advance(1000)
    expect(changes).toEqual([])
    tracker.keyup(ev('c', { metaKey: true })) // 非修饰键松开：不重新计时
    clock.advance(1000)
    expect(changes).toEqual([])
    tracker.keyup(ev('Meta')) // 全部松开后恢复检测
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(HINT_DELAY_MS)
    expect(changes).toEqual([META])
  })
  it('已显示时按其他键立即隐藏', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(HINT_DELAY_MS)
    tracker.keydown(ev('1', { metaKey: true }))
    expect(changes).toEqual([META, null])
  })
  it('已显示时再按 ⌥：立即切到 ⌥⌘', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(HINT_DELAY_MS)
    tracker.keydown(ev('Alt', { metaKey: true, altKey: true }))
    expect(changes).toEqual([META, { meta: true, alt: true, ctrl: false, shift: false }])
  })
  it('窗口失焦立即隐藏；只按 Shift / 平时打字不触发', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('a'))
    tracker.keydown(ev('Shift', { shiftKey: true }))
    clock.advance(2000)
    expect(changes).toEqual([])
    tracker.keyup(ev('Shift'))
    tracker.keydown(ev('Meta', { metaKey: true }))
    clock.advance(HINT_DELAY_MS)
    tracker.blur()
    expect(changes).toEqual([META, null])
  })
  it('⌃ 也能被检测（提示机制通用）', () => {
    const { clock, changes, tracker } = setup()
    tracker.keydown(ev('Control', { ctrlKey: true }))
    clock.advance(HINT_DELAY_MS)
    expect(changes).toEqual([{ meta: false, alt: false, ctrl: true, shift: false }])
  })
})
