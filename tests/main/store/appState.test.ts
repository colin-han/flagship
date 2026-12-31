import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadAppState, parseAppState, serializeAppState } from '../../../src/main/store/appState'

describe('parseAppState：窗口状态（TK-46）', () => {
  const w = { slug: 'a', bounds: { x: 10, y: 20, width: 900, height: 600 }, isMaximized: true, isFullScreen: false, displayId: 3 }
  it('读取 windows 与 unstopped；slug 空 / 非字符串视为空窗口', () => {
    expect(parseAppState({ openProjects: ['a'], windows: [w, { ...w, slug: null }, { ...w, slug: 5 }], unstopped: ['s1', 3, ''] })).toEqual({
      openProjects: ['a'],
      lastProject: undefined,
      windows: [w, { ...w, slug: null }, { ...w, slug: null }],
      unstopped: ['s1']
    })
  })
  it('丢弃坏的窗口记录（缺 bounds / 非数字 / 尺寸为 0）；全坏则没有 windows 字段', () => {
    const bad = [{ slug: 'a' }, { slug: 'a', bounds: { x: 'x', y: 0, width: 1, height: 1 } }, { slug: 'a', bounds: { x: 0, y: 0, width: 0, height: 5 } }, 7, null]
    expect(parseAppState({ openProjects: ['a'], windows: bad })).toEqual({ openProjects: ['a'], lastProject: undefined })
    expect(parseAppState({ openProjects: ['a'], windows: [...bad, w] }).windows).toEqual([w])
  })
  it('旧格式（没有 windows）保持兼容', () => {
    expect(parseAppState({ openProjects: ['a', 'b'], lastProject: 'b' })).toEqual({ openProjects: ['a', 'b'], lastProject: 'b' })
    expect(parseAppState({ lastProject: 'old' })).toEqual({ openProjects: ['old'], lastProject: 'old' })
  })
  it('serialize ⇄ parse 往返', () => {
    const state = { openProjects: ['a'], lastProject: 'a', windows: [w], unstopped: ['x'] }
    expect(parseAppState(JSON.parse(serializeAppState(state)))).toEqual(state)
  })
})

describe('parseAppState', () => {
  it('reads the new format', () => {
    expect(parseAppState({ openProjects: ['a', 'b'], lastProject: 'b' })).toEqual({ openProjects: ['a', 'b'], lastProject: 'b' })
  })

  it('reads the legacy { lastProject } format as a single open project', () => {
    expect(parseAppState({ lastProject: 'old' })).toEqual({ openProjects: ['old'], lastProject: 'old' })
  })

  it('prefers openProjects over lastProject and drops duplicates / non-strings', () => {
    expect(parseAppState({ openProjects: ['a', 'a', 3, '', 'b'], lastProject: 'z' })).toEqual({
      openProjects: ['a', 'b'],
      lastProject: 'z'
    })
  })

  it('keeps lastProject when every window was closed', () => {
    expect(parseAppState({ openProjects: [], lastProject: 'a' })).toEqual({ openProjects: [], lastProject: 'a' })
  })

  it('tolerates junk', () => {
    expect(parseAppState(null)).toEqual({ openProjects: [] })
    expect(parseAppState([1])).toEqual({ openProjects: [] })
    expect(parseAppState({ lastProject: 5 })).toEqual({ openProjects: [], lastProject: undefined })
  })
})

describe('loadAppState', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-state-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('returns empty state when the file does not exist', async () => {
    expect(await loadAppState(join(dir, 'state.json'))).toEqual({ openProjects: [] })
  })

  it('round-trips through serializeAppState', async () => {
    const file = join(dir, 'state.json')
    await writeFile(file, serializeAppState({ openProjects: ['a'], lastProject: 'a' }))
    expect(await loadAppState(file)).toEqual({ openProjects: ['a'], lastProject: 'a' })
  })

  it('内容损坏：改名留底，返回空状态', async () => {
    const file = join(dir, 'state.json')
    await writeFile(file, '{oops')
    expect(await loadAppState(file)).toEqual({ openProjects: [] })
    expect((await readdir(dir)).some((n) => n.startsWith('state.json.corrupt-'))).toBe(true)
  })
})

describe('parseAppState：状态窗口（TK-73）', () => {
  const bounds = { x: 1, y: 2, width: 900, height: 600 }
  it('单独一项：解析位置 / 大小，不带 slug，也不混进项目窗口列表', () => {
    const s = parseAppState({ openProjects: ['a'], costWindow: { bounds, isMaximized: true, isFullScreen: false, displayId: 3, slug: 'ignored' } })
    expect(s.costWindow).toEqual({ bounds, isMaximized: true, isFullScreen: false, displayId: 3 })
    expect(s.windows).toBeUndefined()
  })
  it('非法 / 缺失时忽略；round-trip', () => {
    expect(parseAppState({ openProjects: [], costWindow: { bounds: { x: 1 } } }).costWindow).toBeUndefined()
    expect(parseAppState({ openProjects: [] }).costWindow).toBeUndefined()
    const round = parseAppState(JSON.parse(serializeAppState({ openProjects: [], costWindow: { bounds, isMaximized: false, isFullScreen: false } })))
    expect(round.costWindow).toEqual({ bounds, isMaximized: false, isFullScreen: false })
    // 总览窗口（TK-252）同样单独成项，忽略 slug，缺字段时丢弃
    const ov = parseAppState({ openProjects: [], overviewWindow: { bounds, isMaximized: true, isFullScreen: false, displayId: 4, slug: 'ignored' } })
    expect(ov.overviewWindow).toEqual({ bounds, isMaximized: true, isFullScreen: false, displayId: 4 })
    expect(parseAppState({ openProjects: [], overviewWindow: { bounds: { x: 1 } } }).overviewWindow).toBeUndefined()
    expect(parseAppState(JSON.parse(serializeAppState({ openProjects: [], overviewWindow: { bounds, isMaximized: false, isFullScreen: false } }))).overviewWindow).toEqual({ bounds, isMaximized: false, isFullScreen: false })
  })
})
