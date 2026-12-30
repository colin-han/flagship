import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import { collapsedKey, DEFAULT_COLLAPSED, DONE_PAGE_SIZE, LEGACY_COLLAPSED_KEY, LEGACY_PHASE_GROUPS_KEY, loadCollapsedFor, loadPanelTabFor, loadPhaseGroupsFor, pageSlice, panelTabKey, panelTabShortcut, PANEL_TAB_SHORTCUTS, PANEL_TABS, parseCollapsed, parsePanelTab, pendingAheadText, phaseGroupsKey, resolvePanelTabShortcut, saveCollapsedFor, savePanelTabFor, savePhaseGroupsFor, splitTasks, type KvStorage } from '../../src/renderer/rightPanelLogic'

const NOW = Date.parse('2026-02-01T12:00:00Z')
const task = (id: string, status: Task['status'], updatedAt = '2026-02-01T11:59:00Z', priority: Task['priority'] = 'P1'): Task => ({
  id,
  title: id,
  status,
  priority,
  createdBy: 'x',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt,
  body: ''
})

describe('splitTasks', () => {
  it('merged / cancelled 拆到已完成，其余为未完成', () => {
    const { open, done } = splitTasks(
      [task('TK-1', 'merged'), task('TK-2', 'todo'), task('TK-3', 'cancelled'), task('TK-4', 'in_progress'), task('TK-5', 'review'), task('TK-6', 'rejected')],
      NOW
    )
    expect(open.map((t) => t.id)).toEqual(['TK-6', 'TK-4', 'TK-5', 'TK-2']) // 打回 → 执行中 → 待合并 → 待派单（TK-200）
    expect(done.map((t) => t.id).sort()).toEqual(['TK-1', 'TK-3'])
  })

  it('done 与 merged / cancelled 一样算已完成', () => {
    const { open, done } = splitTasks([task('TK-1', 'done'), task('TK-2', 'in_progress')], NOW)
    expect(open.map((t) => t.id)).toEqual(['TK-2'])
    expect(done.map((t) => t.id)).toEqual(['TK-1'])
  })

  it('已完成按更新时间倒序（最近完成的在上）', () => {
    const { done } = splitTasks(
      [task('TK-1', 'merged', '2026-02-01T08:00:00Z'), task('TK-2', 'cancelled', '2026-02-01T11:00:00Z'), task('TK-3', 'merged', '2026-02-01T09:30:00Z')],
      NOW
    )
    expect(done.map((t) => t.id)).toEqual(['TK-2', 'TK-3', 'TK-1'])
  })

  it('不修改入参；没有已完成 / 没有未完成时各自为空', () => {
    const input = [task('TK-1', 'merged', '2026-02-01T08:00:00Z'), task('TK-2', 'merged', '2026-02-01T09:00:00Z')]
    const copy = [...input]
    expect(splitTasks(input, NOW).open).toEqual([])
    expect(input).toEqual(copy)
    expect(splitTasks([task('TK-3', 'todo')], NOW).done).toEqual([])
    expect(splitTasks([], NOW)).toEqual({ open: [], pending: [], done: [] })
  })
})

describe('splitTasks：等待中排在未收尾任务最后（TK-194）', () => {
  it('blocked 不再单独成组，排在 open 末尾（先进行中 / todo，再等待中）', () => {
    const { open } = splitTasks([task('TK-1', 'blocked'), task('TK-2', 'todo'), task('TK-3', 'in_progress'), task('TK-4', 'blocked')], NOW)
    expect(open.map((t) => t.id).slice(0, 2).sort()).toEqual(['TK-2', 'TK-3'])
    expect(open.slice(2).map((t) => t.id).sort()).toEqual(['TK-1', 'TK-4'])
    expect(open.slice(2).every((t) => t.status === 'blocked')).toBe(true)
  })
})

describe('parseCollapsed', () => {
  it('已完成默认折叠，其余默认展开', () => {
    expect(parseCollapsed(null)).toEqual({ discussions: false, tasks: false, doneTasks: true, pending: false, archivedDiscussions: true, git: true })
    expect(DEFAULT_COLLAPSED.doneTasks).toBe(true)
    expect(DEFAULT_COLLAPSED.git).toBe(true) // Git 段默认折叠（展开才轮询）
  })

  it('读取已保存状态；旧版本没有 doneTasks 字段时用默认值；损坏时回退默认', () => {
    expect(parseCollapsed('{"discussions":true,"tasks":false,"workers":true,"doneTasks":false}')).toEqual({
      discussions: true,
      tasks: false,
      doneTasks: false,
      pending: false,
      archivedDiscussions: true,
      git: true
    })
    expect(parseCollapsed('{"discussions":true,"tasks":true,"workers":false}')).toEqual({
      discussions: true,
      tasks: true,
      doneTasks: true,
      pending: false,
      archivedDiscussions: true,
      git: true
    })
    // TK-141：旧 localStorage 里残留的 workers 键被忽略，不报错也不出现在结果里
    expect(parseCollapsed('{"workers":true,"git":false}')).toEqual({ ...DEFAULT_COLLAPSED, git: false })
    // TK-449：移除「文档」分组后，旧 localStorage 里残留的 docs 键同样被忽略
    expect(parseCollapsed('{"docs":true,"git":false}')).toEqual({ ...DEFAULT_COLLAPSED, git: false })
    expect(parseCollapsed('{"doneTasks":"no"}').doneTasks).toBe(true)
    expect(parseCollapsed('{oops')).toEqual(DEFAULT_COLLAPSED)
    expect(parseCollapsed('3')).toEqual(DEFAULT_COLLAPSED)
  })
})

describe('splitTasks：待发布组（TK-67）', () => {
  const m = (id: string, mergedAt?: string, status: Task['status'] = 'merged'): Task => ({ ...task(id, status, '2026-02-01T11:00:00Z'), ...(mergedAt ? { mergedAt } : {}) })
  it('显示规则矩阵：设置 / 未设置发布分支 × merged / released / done / cancelled', () => {
    const all = [m('TK-1'), m('TK-2', undefined, 'released'), m('TK-3', undefined, 'done'), m('TK-4', undefined, 'cancelled'), task('TK-5', 'in_progress')]
    const withRb = splitTasks(all, NOW, true)
    expect(withRb.pending.map((t) => t.id)).toEqual(['TK-1'])
    expect(withRb.done.map((t) => t.id).sort()).toEqual(['TK-2', 'TK-3', 'TK-4'])
    expect(withRb.open.map((t) => t.id)).toEqual(['TK-5'])
    const without = splitTasks(all, NOW, false)
    expect(without.pending).toEqual([])
    expect(without.done.map((t) => t.id).sort()).toEqual(['TK-1', 'TK-2', 'TK-3', 'TK-4'])
  })
  it('待发布按合并时间倒序，没有 mergedAt 时退回 updatedAt', () => {
    const r = splitTasks([m('TK-1', '2026-02-01T08:00:00Z'), m('TK-2', '2026-02-01T10:00:00Z'), m('TK-3')], NOW, true)
    expect(r.pending.map((t) => t.id)).toEqual(['TK-3', 'TK-2', 'TK-1'])
  })
})

describe('已完成组分页（TK-200）', () => {
  it('默认一次 20 条，rest 是剩余条数', () => {
    const items = Array.from({ length: 45 }, (_, i) => i)
    expect(DONE_PAGE_SIZE).toBe(20)
    expect(pageSlice(items, DONE_PAGE_SIZE)).toEqual({ shown: items.slice(0, 20), rest: 25 })
    expect(pageSlice(items, 40).rest).toBe(5)
    expect(pageSlice(items, 60)).toEqual({ shown: items, rest: 0 })
  })
})

describe('折叠状态按项目分别存储（TK-436）', () => {
  const mem = (init: Record<string, string> = {}) => {
    const data = { ...init }
    return { data, getItem: (k: string): string | null => data[k] ?? null, setItem: (k: string, v: string): void => void (data[k] = v) }
  }
  const broken = { getItem: (): string | null => { throw new Error('denied') }, setItem: (): void => { throw new Error('denied') } }

  it('A 项目展开、B 项目收起，各自读回正确', () => {
    const s = mem()
    saveCollapsedFor(s, 'a', { ...DEFAULT_COLLAPSED, pending: false })
    saveCollapsedFor(s, 'b', { ...DEFAULT_COLLAPSED, pending: true })
    expect(loadCollapsedFor(s, 'a').pending).toBe(false)
    expect(loadCollapsedFor(s, 'b').pending).toBe(true)
    savePhaseGroupsFor(s, 'a', { 'phase:P-1': false })
    savePhaseGroupsFor(s, 'b', { 'phase:P-1': true })
    expect(loadPhaseGroupsFor(s, 'a')).toEqual({ 'phase:P-1': false })
    expect(loadPhaseGroupsFor(s, 'b')).toEqual({ 'phase:P-1': true })
  })
  it('新项目首次继承旧全局值，旧键保留；之后自己的键优先', () => {
    const s = mem({ [LEGACY_COLLAPSED_KEY]: JSON.stringify({ pending: true }), [LEGACY_PHASE_GROUPS_KEY]: JSON.stringify({ anytime: true }) })
    expect(loadCollapsedFor(s, 'new').pending).toBe(true)
    expect(loadPhaseGroupsFor(s, 'new')).toEqual({ anytime: true })
    saveCollapsedFor(s, 'new', { ...DEFAULT_COLLAPSED, pending: false })
    expect(loadCollapsedFor(s, 'new').pending).toBe(false)
    expect(loadCollapsedFor(s, 'other').pending).toBe(true)
    expect(s.data[LEGACY_COLLAPSED_KEY]).toBeDefined()
  })
  it('存储异常或内容损坏时用默认值', () => {
    expect(loadCollapsedFor(broken, 'a')).toEqual(DEFAULT_COLLAPSED)
    expect(loadPhaseGroupsFor(broken, 'a')).toEqual({})
    expect(() => saveCollapsedFor(broken, 'a', DEFAULT_COLLAPSED)).not.toThrow()
    expect(() => savePhaseGroupsFor(broken, 'a', {})).not.toThrow()
    expect(loadPhaseGroupsFor(mem({ [phaseGroupsKey('a')]: '{bad' }), 'a')).toEqual({})
    expect(collapsedKey('a')).toBe(`${LEGACY_COLLAPSED_KEY}:a`)
  })
})

describe('pendingAheadText（TK-448）：待发布组头写"领先发布分支 N 个提交"', () => {
  it('主工作分支领先发布分支时显示领先方向的提示，N 为未发布的提交数', () => {
    expect(pendingAheadText('main', 8)).toBe('领先 main 8 个提交（未发布）')
  })

  it('没有领先（0）或数据未知时不显示', () => {
    expect(pendingAheadText('main', 0)).toBeUndefined()
    expect(pendingAheadText('main', undefined)).toBeUndefined()
  })
})

describe('右栏页签（TK-31）', () => {
  const mem = (init: Record<string, string> = {}): { data: Record<string, string> } & KvStorage => {
    const data: Record<string, string> = { ...init }
    return {
      data,
      getItem: (k) => data[k] ?? null,
      setItem: (k, v) => {
        data[k] = v
      }
    }
  }

  it('页签固定顺序：看板、Git、文件（本任务先接前两个，「文件」为占位）', () => {
    expect(PANEL_TABS.map((t) => [t.key, t.label])).toEqual([
      ['board', '看板'],
      ['git', 'Git'],
      ['files', '文件']
    ])
  })

  it('parsePanelTab：合法值保留，非法 / 缺失回退「看板」', () => {
    expect(parsePanelTab('git')).toBe('git')
    expect(parsePanelTab('files')).toBe('files')
    expect(parsePanelTab('board')).toBe('board')
    expect(parsePanelTab('nope')).toBe('board')
    expect(parsePanelTab(null)).toBe('board')
    expect(parsePanelTab('')).toBe('board')
  })

  it('页签按项目分别存储（与折叠状态同一做法）', () => {
    const s = mem()
    savePanelTabFor(s, 'alpha', 'git')
    savePanelTabFor(s, 'beta', 'files')
    expect(loadPanelTabFor(s, 'alpha')).toBe('git')
    expect(loadPanelTabFor(s, 'beta')).toBe('files')
    expect(loadPanelTabFor(mem(), 'alpha')).toBe('board') // 没有记录时默认看板
    expect(s.data[panelTabKey('alpha')]).toBe('git')
  })

  it('存储异常或旧值不合法时回退「看板」，不报错', () => {
    const broken: KvStorage = { getItem: () => { throw new Error('boom') }, setItem: () => { throw new Error('boom') } }
    expect(loadPanelTabFor(broken, 'a')).toBe('board')
    expect(() => savePanelTabFor(broken, 'a', 'git')).not.toThrow()
    // 旧的折叠状态存储里可能有 git 键：解析仍要容忍（collapsed.git 不再有段头，但解析不报错）
    const legacy = mem({ [collapsedKey('a')]: JSON.stringify({ ...DEFAULT_COLLAPSED, git: false }) })
    expect(loadCollapsedFor(legacy, 'a').git).toBe(false)
  })
})

describe('页签快捷键（TK-512）', () => {
  const key = (code: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })

  it('mac：⇧⌘B 看板 / ⇧⌘G Git / ⇧⌘F 文件；其他键、少 ⇧、多 ⌥ / ⌃ 都不算', () => {
    expect(panelTabShortcut(key('KeyB', { metaKey: true, shiftKey: true }), true)).toBe('board')
    expect(panelTabShortcut(key('KeyG', { metaKey: true, shiftKey: true }), true)).toBe('git')
    expect(panelTabShortcut(key('KeyF', { metaKey: true, shiftKey: true }), true)).toBe('files')
    expect(panelTabShortcut(key('KeyF', { metaKey: true }), true)).toBeNull() // ⌘F 是时间线搜索
    expect(panelTabShortcut(key('KeyK', { metaKey: true, shiftKey: true }), true)).toBeNull()
    expect(panelTabShortcut(key('KeyG', { metaKey: true, shiftKey: true, altKey: true }), true)).toBeNull()
    expect(panelTabShortcut(key('KeyG', { metaKey: true, shiftKey: true, ctrlKey: true }), true)).toBeNull()
    expect(panelTabShortcut(key('KeyG', { ctrlKey: true, shiftKey: true }), true)).toBeNull()
  })

  it('非 mac：Ctrl+Shift+B / G / F', () => {
    expect(panelTabShortcut(key('KeyG', { ctrlKey: true, shiftKey: true }), false)).toBe('git')
    expect(panelTabShortcut(key('KeyG', { metaKey: true, shiftKey: true }), false)).toBeNull()
  })

  it('三个快捷键各不相同，且与页签一一对应', () => {
    expect(new Set(PANEL_TABS.map((t) => PANEL_TAB_SHORTCUTS[t.key].code)).size).toBe(PANEL_TABS.length)
    expect(new Set(PANEL_TABS.map((t) => PANEL_TAB_SHORTCUTS[t.key].id)).size).toBe(PANEL_TABS.length)
  })

  it('resolvePanelTabShortcut：展开且就在该页签 → 收起；右栏收起 / 在别的页签 → 展开并切换', () => {
    expect(resolvePanelTabShortcut({ rightCollapsed: false, current: 'git' }, 'git')).toEqual({ rightCollapsed: true, tab: 'git' })
    expect(resolvePanelTabShortcut({ rightCollapsed: true, current: 'git' }, 'git')).toEqual({ rightCollapsed: false, tab: 'git' })
    expect(resolvePanelTabShortcut({ rightCollapsed: true, current: 'board' }, 'git')).toEqual({ rightCollapsed: false, tab: 'git' })
    expect(resolvePanelTabShortcut({ rightCollapsed: false, current: 'board' }, 'files')).toEqual({ rightCollapsed: false, tab: 'files' })
  })
})
