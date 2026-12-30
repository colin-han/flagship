import { describe, expect, it } from 'vitest'
import { buildMutexInput, checkResultText, emptyMutexForm, formOfMutex, heldMutexNames, mutexDeleteBlockReason, mutexFormDirty, taskConditionNames, taskMutexView } from '../../src/renderer/mutexLogic'
import { secondaryChips } from '../../src/renderer/taskRowLogic'
import type { MutexView, MutexWaiter } from '../../src/shared/mutexResources'
import type { Task } from '../../src/shared/types'

const NOW = Date.parse('2030-01-01T12:00:00.000Z')

const waiter = (task: string, pos = 1): MutexWaiter => ({ resource: 'MX-1', project: 'demo', task, cls: 2, priority: 'P1', pos, enqueuedAt: '2030-01-01T11:00:00.000Z' })
const view = (patch: Partial<MutexView> = {}): MutexView => ({ id: 'MX-1', host: 'local', kind: 'mutex', name: '本地栈', usage: '', remindAfterMin: 120, queue: [], ...patch })
const held = view({ holder: { resource: 'MX-1', project: 'demo', task: 'TK-1', worker: 'demo-w', acquiredAt: '2030-01-01T11:55:00.000Z' }, queue: [waiter('TK-2'), waiter('TK-3', 2)] })
const task = (id: string, status: Task['status'], patch: Partial<Task> = {}): Task => ({ id, title: id, status, priority: 'P1', body: '', createdBy: 'u', createdAt: '', updatedAt: '', log: [], ...patch }) as Task

describe('互斥资源设置页表单', () => {
  it('校验名称与提醒时长，检查命令去空白', () => {
    expect(buildMutexInput(emptyMutexForm())).toEqual({ error: '请填写名称' })
    expect(buildMutexInput({ ...emptyMutexForm(), name: '栈', remindAfterMin: '0' })).toEqual({ error: '占用提醒时长应为 1–1440 分钟的整数' })
    expect(buildMutexInput({ name: ' 栈 ', usage: ' u ', remindAfterMin: '30', checkCommand: '  ' })).toEqual({ input: { name: '栈', usage: 'u', remindAfterMin: 30, checkCommand: '' } })
  })

  it('没有修改时不算脏；清除检查命令算修改', () => {
    const v = view({ checkCommand: 'true' })
    expect(mutexFormDirty(v, formOfMutex(v))).toBe(false)
    expect(mutexFormDirty(v, { ...formOfMutex(v), checkCommand: '' })).toBe(true)
  })

  it('被占用或有任务在等时给出不能删除的原因', () => {
    expect(mutexDeleteBlockReason(view())).toBeNull()
    expect(mutexDeleteBlockReason(held)).toContain('TK-1 使用')
    expect(mutexDeleteBlockReason(view({ queue: [waiter('TK-2')] }))).toContain('1 个任务在等')
  })

  it('试运行结果文字', () => {
    expect(checkResultText({ status: 'idle' })).toContain('空闲')
    expect(checkResultText({ status: 'busy', detail: '端口被占用' })).toBe('占用：端口被占用')
    expect(checkResultText({ status: 'failed' })).toBe('检查失败')
  })
})

describe('任务上的互斥资源', () => {
  it('使用中、开工前要取得分别显示（在等什么由等待状态说明）；无关任务返回 null', () => {
    expect(taskMutexView(task('TK-1', 'in_progress'), 'demo', [held], NOW)).toEqual({ holding: ['本地栈（已用 5 分钟）'], declared: [] })
    expect(taskMutexView(task('TK-3', 'blocked', { blockedOn: { resources: ['MX-1'] } }), 'demo', [held], NOW)).toEqual({ holding: [], declared: ['本地栈'] })
    const claim = { resources: [{ resource: 'MX-1', mode: 'exclusive' as const }] }
    expect(taskMutexView(task('TK-9', 'todo', claim), 'demo', [view()], NOW)?.declared).toEqual(['本地栈'])
    expect(taskMutexView(task('TK-9', 'done', claim), 'demo', [view()], NOW)).toBeNull()
    expect(taskMutexView(task('TK-9', 'todo'), 'demo', [held], NOW)).toBeNull()
    // 别的项目的同号任务不算
    expect(taskMutexView(task('TK-1', 'in_progress'), 'other', [held], NOW)).toBeNull()
  })

  it('任务行只标出本项目正在使用的任务', () => {
    expect(heldMutexNames([held], 'demo', 'TK-1')).toEqual(['本地栈'])
    expect(heldMutexNames([held], 'demo', 'TK-2')).toEqual([])
    expect(secondaryChips({ unread: 0, holding: ['本地栈'] }).map((c) => [c.key, c.text])).toEqual([['mutex', '🔒 本地栈']])
  })

  it('依赖的条件资源显示名字；收尾的任务不显示', () => {
    const resources = [{ resource: 'CD-1', mode: 'shared' as const }]
    expect(taskConditionNames(task('TK-2', 'todo', { resources }), [{ id: 'CD-1', host: 'local', kind: 'condition', name: 'VPN', intervalSec: 60, status: 'available', checking: true, waiting: [] }])).toEqual(['VPN'])
    expect(taskConditionNames(task('TK-2', 'blocked', { blockedOn: { resources: ['CD-1'] } }), undefined)).toEqual(['CD-1'])
    expect(taskConditionNames(task('TK-2', 'done', { resources }), undefined)).toEqual([])
  })
})
