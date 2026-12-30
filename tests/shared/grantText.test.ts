import { describe, expect, it } from 'vitest'
import { canGrantNow, grantLogRows, grantOf, grantText, type GrantEntry, type GrantsView } from '../../src/shared/resourceGrants'
import { LOCAL_COMPUTE, type ExclusiveRequest, type ResourceSnapshot } from '../../src/shared/resources'
import { queuedRequestText, taskWaitOf } from '../../src/shared/taskWait'
import type { Task } from '../../src/shared/types'

/** 界面上各状态的文案（TK-645）。 */
const entry = (patch: Partial<GrantEntry>): GrantEntry => ({ key: 'XR-1', kind: 'exclusive', project: 'demo', task: 'TK-1', resources: [LOCAL_COMPUTE], version: 1, phase: 'asking', ...patch })
const request: ExclusiveRequest = { id: 'XR-1', resource: LOCAL_COMPUTE, project: 'demo', task: 'TK-1', order: 0, batch: 'XR-1', reason: '压测', status: 'approved', requestedAt: '2030-01-01T00:00:00.000Z' }
const snap = (entries: GrantEntry[], active = true): ResourceSnapshot => ({
  resources: [{ id: LOCAL_COMPUTE, host: 'local', kind: 'compute', name: '本机计算资源', exclusiveWindows: [{ start: '22:00', end: '06:00' }], preemptGraceMin: 10, expiryWarnMin: 30 }],
  states: [],
  requests: [request],
  history: [],
  grants: { active, entries, log: [] } satisfies GrantsView
})
const noon = new Date(2030, 0, 1, 12, 0).getTime()
const deferred = entry({ phase: 'deferred', deferred: { reason: '先跑完测试', wait: { tasks: [{ project: 'demo', task: 'TK-2' }] }, at: '2030-01-01T00:00:00.000Z' } })

describe('排队中的申请在等什么', () => {
  it.each<[string, GrantEntry[], string]>([
    ['正在询问', [entry({})], '正在询问协调者'],
    ['没有答复', [entry({ unanswered: true })], '协调者没有答复，继续等'],
    ['先不给', [deferred], '协调者先不给：先跑完测试（等 demo TK-2 结束）']
  ])('%s', (_name, entries, text) => {
    expect(queuedRequestText(request, snap(entries), noon)).toBe(text)
  })

  it('没有询问记录：等独占时段', () => {
    expect(queuedRequestText(request, snap([]), noon)).toContain('可独占期')
  })

  it('开关关闭时不看询问记录', () => {
    expect(grantOf(snap([deferred], false).grants, 'XR-1')).toBeUndefined()
    expect(queuedRequestText(request, snap([deferred], false), noon)).toContain('可独占期')
  })

  it('「现在就给」只给还在等决定的', () => {
    expect([entry({}), entry({ phase: 'new' }), deferred].map(canGrantNow)).toEqual([true, true, true])
    expect([entry({ phase: 'allowed' }), undefined].map(canGrantNow)).toEqual([false, false])
    expect(grantText(entry({ phase: 'allowed' }))).toBeUndefined()
  })
})

describe('决定记录', () => {
  const base = { at: '2030-01-01T00:00:00.000Z', key: 'XR-1', project: 'demo', task: 'TK-1', resources: [LOCAL_COMPUTE] }

  it('结果与由谁决定，新的在前', () => {
    const rows = grantLogRows([
      { ...base, action: 'defer', reason: '先跑完测试', wait: { resources: ['MX-1'] } },
      { ...base, action: 'give' },
      { ...base, action: 'user' },
      { ...base, action: 'timeout', reason: '协调者没有答复，按先到先得发放' }
    ])
    expect(rows.map((r) => [r.result, r.by])).toEqual([['没有答复', '默认规则'], ['现在就给', '你'], ['给', '协调者'], ['先不给', '协调者']])
    expect(rows.at(-1)?.reason).toBe('先跑完测试（等 MX-1 空出来）')
  })

  it('只显示最近 30 条', () => {
    expect(grantLogRows(Array.from({ length: 40 }, () => ({ ...base, action: 'give' as const })))).toHaveLength(30)
  })
})

describe('联合申请（独占和互斥资源一起给）', () => {
  const joint: ExclusiveRequest = { ...request, status: 'suspended', joint: { mutexes: ['MX-1'], deferred: deferred.deferred } }
  const task = { id: 'TK-1', status: 'blocked', resources: [{ resource: LOCAL_COMPUTE, mode: 'exclusive' }], blockedOn: { resources: ['XR-1', 'MX-1'] } } as unknown as Task
  const textsOf = (r: ExclusiveRequest, entries: GrantEntry[] = []): string[] => {
    const resources = { ...snap(entries), requests: [r] }
    return (taskWaitOf(task, { now: noon, project: 'demo', tasks: [task], discussions: [], phases: [], resources })?.items ?? []).map((i) => i.text)
  }

  it('任务上合成一条，写明两个资源、原因和等待条件', () => {
    expect(textsOf(joint)).toEqual(['等本机独占和MX-1（一起给）（XR-1，协调者先不给：先跑完测试（等 demo TK-2 结束））'])
  })

  it('正在交回独占时也看得到', () => {
    const leaving: ExclusiveRequest = { ...joint, status: 'running', handback: { at: '2030-01-01T00:00:00.000Z', until: '2030-01-01T00:10:00.000Z' } }
    expect(textsOf(leaving)).toEqual(['正在释放本机独占，之后申请本机独占和MX-1（一起给）（XR-1）'])
  })
})

it('只等时间时不写成「等 到」', () => {
  const until = new Date(2030, 0, 1, 22, 0).toISOString()
  expect(grantText(entry({ phase: 'deferred', deferred: { reason: '晚点', wait: { until }, at: until } }))).toBe('协调者先不给：晚点（到 01/01 22:00）')
})
