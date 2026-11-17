import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../src/shared/types'
import type { WatcherConfig, WatcherStatus, WatcherView } from '../../src/shared/watcher'
import { diffLines, diffPreview, formatVersion, lastBatchText, parseThrottle, tasksByBatch, visibleWatchers, watcherRolesOf, watcherState } from '../../src/renderer/watcherLogic'
import { describeBlocker } from '../../src/renderer/updateLogic'
import { detailKindOf, eventRefTarget, NEW_WATCHER_REF, watcherRef } from '../../src/renderer/components/labels'

const cfg = (o: Partial<WatcherConfig> = {}): WatcherConfig => ({ enabled: true, approved: true, debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, createdBy: 'architect', createdAt: '', updatedAt: '', ...o })
const status = (o: Partial<WatcherStatus> = {}): WatcherStatus => ({ state: 'running', failures: 0, buffered: 0, batches: 0, ...o })
const view = (name: string, c: Partial<WatcherConfig> = {}, s: Partial<WatcherStatus> = {}): WatcherView => ({ name, sessionName: `p-${name}`, config: cfg(c), status: status(s), summary: '' })

describe('watcherState', () => {
  it('待批准 / 已停用 / 脚本故障 / 处理中 / 运行中 / 归档', () => {
    expect(watcherState(view('a', { approved: false }), 'idle').text).toBe('待批准')
    expect(watcherState(view('a', { enabled: false }), 'idle').text).toBe('已停用')
    expect(watcherState(view('a', {}, { state: 'failed' }), 'idle').text).toBe('脚本故障')
    expect(watcherState(view('a', {}, { state: 'backoff' }), 'idle').key).toBe('faulty')
    expect(watcherState(view('a'), 'busy').text).toBe('处理中')
    expect(watcherState(view('a'), 'idle').text).toBe('运行中')
    expect(watcherState(view('a', { archived: true })).key).toBe('archived')
  })
  it('待批准优先于停用与故障', () => {
    expect(watcherState(view('a', { approved: false, enabled: false }, { state: 'failed' })).key).toBe('pending')
  })
})

describe('列表与分组', () => {
  it('visibleWatchers 去掉已归档并按名字排序', () => {
    expect(visibleWatchers([view('b'), view('a'), view('c', { archived: true })]).map((w) => w.name)).toEqual(['a', 'b'])
  })
  it('watcherRolesOf 取 kind=watcher 的会话角色（用于把它们从 worker 组分出去）', () => {
    const p = { sessions: [{ role: 'architect' }, { role: 'lupin-errors', kind: 'watcher' }, { role: 'worker-1', kind: 'worker' }] } as unknown as ProjectConfig
    expect([...watcherRolesOf(p)]).toEqual(['lupin-errors'])
    expect(watcherRolesOf(undefined).size).toBe(0)
  })
  it('最近一批时间文案', () => {
    const now = new Date(2026, 10, 17, 12, 0)
    expect(lastBatchText(view('a'), now)).toBe('暂无批次')
    expect(lastBatchText(view('a', {}, { lastBatchAt: now.getTime() - 5 * 60_000 }), now)).toBe('最近一批 5 分钟前')
  })
})

describe('diff 与版本', () => {
  it('diffLines 标出增删行', () => {
    expect(diffLines('a\nb\nc', 'a\nc\nd')).toEqual([
      { type: ' ', text: 'a' },
      { type: '-', text: 'b' },
      { type: ' ', text: 'c' },
      { type: '+', text: 'd' }
    ])
  })
  it('diffPreview 只留变化行与上下文，其间省略；相同返回空', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n')
    const after = before.replace('l10', 'CHANGED')
    const p = diffPreview(before, after, 1)
    expect(p.map((l) => l.type)).toEqual(['…', ' ', '-', '+', ' ', '…'])
    expect(diffPreview('x', 'x')).toEqual([])
  })
  it('formatVersion：UTC 版本号转本地时间；非法原样', () => {
    expect(formatVersion('20261117T163012123Z')).toMatch(/^2026-11-1[78] \d{2}:\d{2}:12$|^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:12$/)
    expect(formatVersion('bad')).toBe('bad')
  })
})

describe('parseThrottle', () => {
  it('合法 / 非法', () => {
    expect(parseThrottle({ debounceSec: '30', minIntervalSec: '0', maxBatchLines: '500' })).toEqual({ ok: true, value: { debounceSec: 30, minIntervalSec: 0, maxBatchLines: 500 } })
    for (const bad of [{ debounceSec: '0', minIntervalSec: '1', maxBatchLines: '1' }, { debounceSec: '1', minIntervalSec: 'x', maxBatchLines: '1' }, { debounceSec: '1', minIntervalSec: '1', maxBatchLines: '0' }]) {
      expect(parseThrottle(bad).ok).toBe(false)
    }
  })
})

describe('tasksByBatch', () => {
  it('watcher 在某批之后、下一批之前创建的任务归到该批', () => {
    const batches = [{ n: 1, at: 1000 }, { n: 2, at: 5000 }]
    const iso = (ms: number): string => new Date(ms).toISOString()
    const tasks = [
      { id: 'TK-1', createdBy: 'p-a', createdAt: iso(2000) },
      { id: 'TK-2', createdBy: 'p-a', createdAt: iso(6000) },
      { id: 'TK-3', createdBy: 'someone', createdAt: iso(2500) },
      { id: 'TK-4', createdBy: 'a', createdAt: iso(500) }
    ]
    expect(Object.fromEntries(tasksByBatch(batches, tasks, ['a', 'p-a']))).toEqual({ 1: ['TK-1'], 2: ['TK-2'] })
  })
})

describe('引用与阻塞登记', () => {
  it('watcher 详情引用、新增表单引用、时间线事件跳转', () => {
    expect(detailKindOf(watcherRef('lupin'))).toBe('watcher')
    expect(detailKindOf(NEW_WATCHER_REF)).toBe('watcher')
    expect(eventRefTarget('lupin', ['p-lupin'], ['lupin'])).toBe('watcher:lupin')
    expect(eventRefTarget('p-lupin', ['p-lupin'], ['lupin'])).toBe('session:p-lupin')
  })
  it('编辑中的 watcher 与新增表单可被重启阻塞提示定位', () => {
    expect(describeBlocker('watcher-edit:lupin')).toMatchObject({ target: { kind: 'detail', ref: 'watcher:lupin' }, focusKey: 'watcher-edit:lupin' })
    expect(describeBlocker('new-watcher')).toMatchObject({ target: { kind: 'detail', ref: 'new-watcher' }, focusKey: 'new-watcher' })
  })
})
