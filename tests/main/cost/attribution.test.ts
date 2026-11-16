import { describe, expect, it } from 'vitest'
import { ARCHITECT_NEAR_MS, buildAttributor } from '../../../src/main/cost/attribution'
import type { EventKind, FlagshipEvent } from '../../../src/shared/types'

const MIN = 60_000
const T0 = Date.parse('2026-11-13T09:00:00Z')
let seq = 0
const ev = (min: number, actor: string, kind: EventKind, ref: string, text: string): FlagshipEvent => ({ seq: ++seq, ts: new Date(T0 + min * MIN).toISOString(), actor, kind, ref, text })
const roles: Record<string, string> = { 'p-w1': 'worker-1', 'p-w2': 'worker-2', 'p-architect': 'architect', 'p-reviewer': 'reviewer', 'p-triage': 'triage', 'p-tm': 'task-manager' }
const infra = new Set(['reviewer', 'triage', 'task-manager'])
const make = (events: FlagshipEvent[]) => buildAttributor({ events, roleOf: (s) => roles[s], isInfra: (r) => infra.has(r) })
const at = (min: number): number => T0 + min * MIN

describe('归集规则', () => {
  const events = [
    ev(0, 'p-architect', 'task_created', 'TK-1', '创建任务：x'),
    ev(1, 'p-w1', 'task_updated', 'TK-1', '认领任务 TK-1 并开始执行（状态 todo → in_progress，分支 b）'),
    ev(10, 'p-w1', 'task_updated', 'TK-1', '更新任务 TK-1：状态 in_progress → review'),
    ev(10, 'p-w1', 'merge_requested', 'TK-1', '请求合并 TK-1'),
    ev(14, 'p-reviewer', 'merge_result', 'TK-1', '合并 TK-1 被驳回，冲突文件：a.ts'),
    ev(15, 'p-reviewer', 'task_updated', 'TK-1', '更新任务 TK-1：状态 review → rejected'),
    ev(20, 'p-w1', 'task_updated', 'TK-1', '更新任务 TK-1：状态 rejected → in_progress，追加进展'),
    ev(30, 'p-w1', 'merge_requested', 'TK-1', '请求合并 TK-1'),
    ev(33, 'p-reviewer', 'merge_result', 'TK-1', '已合并 TK-1')
  ]
  const attr = make(events)

  it('worker：认领到 merge_request 之间计入任务；窗口外为未归属', () => {
    expect(attr('p-w1', at(5))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-w1', at(0.5))).toEqual({ kind: 'category', category: 'unattributed' })
    expect(attr('p-w1', at(12))).toEqual({ kind: 'category', category: 'unattributed' }) // 等待合并期间不计
  })

  it('打回后恢复：rejected → in_progress 重新开窗', () => {
    expect(attr('p-w1', at(25))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-w1', at(18))).toEqual({ kind: 'category', category: 'unattributed' })
  })

  it('reviewer：merge_requested 到 merge_result 之间计入任务，其余为调度开销', () => {
    expect(attr('p-reviewer', at(12))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-reviewer', at(31))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-reviewer', at(18))).toEqual({ kind: 'category', category: 'scheduling' })
  })

  it('infra 会话（triage / task-manager）计入调度开销', () => {
    expect(attr('p-triage', at(5))).toEqual({ kind: 'category', category: 'scheduling' })
    expect(attr('p-tm', at(5))).toEqual({ kind: 'category', category: 'scheduling' })
  })

  it('architect：对任务的操作前后 2 分钟内计入该任务，否则为需求与架构', () => {
    expect(attr('p-architect', at(0) + ARCHITECT_NEAR_MS - 1)).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-architect', at(0) - ARCHITECT_NEAR_MS + 1)).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-architect', at(0) + ARCHITECT_NEAR_MS + 1)).toEqual({ kind: 'category', category: 'architecture' })
  })
})

describe('窗口重叠与其他情形', () => {
  it('同一会话窗口重叠时取最近开始的任务', () => {
    const attr = make([
      ev(0, 'p-w1', 'task_updated', 'TK-1', '认领任务 TK-1 并开始执行'),
      ev(5, 'p-w1', 'task_updated', 'TK-2', '认领任务 TK-2 并开始执行'),
      ev(20, 'p-w1', 'merge_requested', 'TK-2', '请求合并 TK-2'),
      ev(30, 'p-w1', 'merge_requested', 'TK-1', '请求合并 TK-1')
    ])
    expect(attr('p-w1', at(3))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-w1', at(10))).toEqual({ kind: 'task', id: 'TK-2' })
    expect(attr('p-w1', at(25))).toEqual({ kind: 'task', id: 'TK-1' })
  })

  it('取消结束窗口；其他 worker 的消息不受影响；watchdog 自动修正不开窗', () => {
    const attr = make([
      ev(0, 'p-w1', 'task_updated', 'TK-1', '认领任务 TK-1 并开始执行'),
      ev(10, 'p-tm', 'task_updated', 'TK-1', '更新任务 TK-1：状态 in_progress → cancelled'),
      ev(0, 'flagship-watchdog', 'task_updated', 'TK-9', '更新任务 TK-9：状态 claimed → in_progress')
    ])
    expect(attr('p-w1', at(5))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-w1', at(11))).toEqual({ kind: 'category', category: 'unattributed' })
    expect(attr('p-w2', at(5))).toEqual({ kind: 'category', category: 'unattributed' })
  })

  it('旧格式：认领后由 worker 自己 claimed → in_progress 不重复开窗', () => {
    const attr = make([
      ev(0, 'p-w1', 'task_updated', 'TK-1', '认领任务 TK-1（分支 b）'),
      ev(1, 'p-w1', 'task_updated', 'TK-1', '更新任务 TK-1：状态 claimed → in_progress'),
      ev(10, 'p-w1', 'merge_requested', 'TK-1', '请求合并 TK-1')
    ])
    expect(attr('p-w1', at(0.5))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('p-w1', at(11))).toEqual({ kind: 'category', category: 'unattributed' })
  })
})
