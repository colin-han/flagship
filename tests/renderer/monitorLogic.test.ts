import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../src/shared/types'
import type { MonitorConfig, MonitorStatus, MonitorView } from '../../src/shared/monitor'
import { diffLines, diffPreview, formatVersion, lastBatchText, parseThrottle, pendingApprovalSeqs, tasksByBatch, visibleMonitors, monitorClickTarget, monitorDotClass, monitorEventAction, monitorRolesOf, monitorState } from '../../src/renderer/monitorLogic'
import { describeBlocker } from '../../src/renderer/updateLogic'
import { detailKindOf, eventRefTarget, NEW_MONITOR_REF, monitorRef } from '../../src/renderer/components/labels'

const cfg = (o: Partial<MonitorConfig> = {}): MonitorConfig => ({ enabled: true, approved: true, debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, createdBy: 'architect', createdAt: '', updatedAt: '', ...o })
const status = (o: Partial<MonitorStatus> = {}): MonitorStatus => ({ state: 'running', failures: 0, buffered: 0, batches: 0, ...o })
const view = (name: string, c: Partial<MonitorConfig> = {}, s: Partial<MonitorStatus> = {}): MonitorView => ({ name, label: name, sessionName: `p-${name}`, config: cfg(c), status: status(s), summary: '' })

describe('monitorState', () => {
  it('待批准 / 已停用 / 脚本故障 / 处理中 / 监听中 / 归档', () => {
    expect(monitorState(view('a', { approved: false }), 'idle').text).toBe('待批准')
    expect(monitorState(view('a', { enabled: false }), 'idle').text).toBe('已停用')
    expect(monitorState(view('a', {}, { state: 'failed' }), 'idle').text).toBe('脚本故障')
    expect(monitorState(view('a', {}, { state: 'backoff' }), 'idle').key).toBe('faulty')
    expect(monitorState(view('a'), 'busy').text).toBe('处理中')
    expect(monitorState(view('a'), 'idle').text).toBe('监听中')
    expect(monitorState(view('a'), 'idle').key).toBe('listening')
    expect(monitorState(view('a', { archived: true })).key).toBe('archived')
  })
  it('脚本在跑、会话未处理（空闲或休眠）都是监听中；休眠时悬停提示说明会自动唤醒（TK-316）', () => {
    expect(monitorState(view('a'), 'idle')).toEqual({ key: 'listening', text: '监听中' })
    expect(monitorState(view('a'), 'starting')).toEqual({ key: 'listening', text: '监听中' })
    expect(monitorState(view('a'), 'dormant')).toEqual({ key: 'listening', text: '监听中', hint: '会话休眠，下一批到来时自动唤醒' })
  })
  it('脚本停止显示未运行，即使会话忙也不算处理中', () => {
    expect(monitorState(view('a', {}, { state: 'stopped' }), 'busy')).toEqual({ key: 'stopped', text: '未运行' })
    expect(monitorState(view('a', {}, { state: 'stopped' }), 'idle').text).toBe('未运行')
  })
  it('待批准优先于停用与故障', () => {
    expect(monitorState(view('a', { approved: false, enabled: false }, { state: 'failed' })).key).toBe('pending')
  })
})

describe('列表与分组', () => {
  it('visibleMonitors 去掉已归档并按名字排序', () => {
    expect(visibleMonitors([view('b'), view('a'), view('c', { archived: true })]).map((w) => w.name)).toEqual(['a', 'b'])
  })
  it('monitorRolesOf 取 kind=Monitor 的会话角色（用于把它们从 worker 组分出去）', () => {
    const p = { sessions: [{ role: 'architect' }, { role: 'lupin-errors', kind: 'monitor' }, { role: 'worker-1', kind: 'worker' }] } as unknown as ProjectConfig
    expect([...monitorRolesOf(p)]).toEqual(['lupin-errors'])
    expect(monitorRolesOf(undefined).size).toBe(0)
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
  it('monitor 在某批之后、下一批之前创建的任务归到该批', () => {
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
  it('monitor 详情引用、新增表单引用、时间线事件跳转', () => {
    expect(detailKindOf(monitorRef('lupin'))).toBe('monitor')
    expect(detailKindOf(NEW_MONITOR_REF)).toBe('monitor')
    expect(eventRefTarget('lupin', ['p-lupin'], ['lupin'])).toBe('monitor:lupin')
    expect(eventRefTarget('p-lupin', ['p-lupin'], ['lupin'])).toBe('session:p-lupin')
  })
  it('编辑中的 Monitor 与新增表单可被重启阻塞提示定位', () => {
    expect(describeBlocker('monitor-edit:lupin')).toMatchObject({ target: { kind: 'detail', ref: 'monitor:lupin' }, focusKey: 'monitor-edit:lupin' })
    expect(describeBlocker('new-monitor')).toMatchObject({ target: { kind: 'detail', ref: 'new-monitor' }, focusKey: 'new-monitor' })
  })
})

describe('左栏行状态点与点击行为（TK-144）', () => {
  it('状态点配色：待批准=橙(busy)，监听中=绿(idle)，处理中=蓝(waiting)，故障=红(failed)，停止 / 停用=灰(offline)', () => {
    expect(monitorDotClass('pending')).toBe('busy')
    expect(monitorDotClass('listening')).toBe('idle')
    expect(monitorDotClass('processing')).toBe('waiting')
    expect(monitorDotClass('faulty')).toBe('failed')
    expect(monitorDotClass('stopped')).toBe('offline')
    expect(monitorDotClass('disabled')).toBe('offline')
  })
  it('未批准 / 未运行 / 故障的点击开详情，监听中点击选中终端', () => {
    for (const k of ['pending', 'stopped', 'faulty', 'disabled'] as const) expect(monitorClickTarget(k)).toBe('detail')
    for (const k of ['listening', 'processing', 'starting'] as const) expect(monitorClickTarget(k)).toBe('terminal')
    expect(monitorClickTarget(monitorState(view('a', { approved: false })).key)).toBe('detail')
    expect(monitorClickTarget(monitorState(view('a'), 'idle').key)).toBe('terminal')
  })
})

describe('主入口信息流的 Monitor 按钮（TK-144）', () => {
  const created = { kind: 'monitor_created', ref: 'w' }
  it('monitor_created 总有按钮，文案随批准状态变化', () => {
    expect(monitorEventAction(created, [view('w', { approved: false })])).toEqual({ name: 'w', label: '查看并批准' })
    expect(monitorEventAction(created, [view('w', { approved: true })])).toEqual({ name: 'w', label: '查看详情' })
  })
  it('monitor_updated 只在待批准（脚本变更后需重新批准）时有按钮；已归档 / 不存在 / 其他事件没有', () => {
    const upd = { kind: 'monitor_updated', ref: 'w' }
    expect(monitorEventAction(upd, [view('w', { approved: false })])?.label).toBe('查看并批准')
    expect(monitorEventAction(upd, [view('w')])).toBeNull()
    expect(monitorEventAction(created, [view('w', { archived: true })])).toBeNull()
    expect(monitorEventAction(created, [])).toBeNull()
    expect(monitorEventAction({ kind: 'task_created', ref: 'w' }, [view('w')])).toBeNull()
  })
  it('待批准 Monitor 最近一条事件保持展开，批准后不再保持', () => {
    const evs = [{ seq: 1, kind: 'monitor_created', ref: 'w' }, { seq: 2, kind: 'monitor_updated', ref: 'w' }, { seq: 3, kind: 'monitor_created', ref: 'x' }]
    expect([...pendingApprovalSeqs(evs, [view('w', { approved: false }), view('x')])]).toEqual([2])
    expect(pendingApprovalSeqs(evs, [view('w'), view('x')]).size).toBe(0)
  })
})
