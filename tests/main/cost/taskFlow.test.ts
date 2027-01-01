import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildAttributor, type Attribution } from '../../../src/main/cost/attribution'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { flowDurations } from '../../../src/main/runStats/aggregate'
import type { FlagshipEvent } from '../../../src/shared/types'

/**
 * 任务流转事件（TK-725）：用真实的写入函数（BoardStore 的派单 / 确认 / 收回 / 状态迁移）产生事件，
 * 再交给费用归集与运行统计，检查 worker 的用量是否算到任务上。事件文字不在这里手写。
 * 只有「旧的接受」用的是历史文字（旧版本写入的，现在的代码不再产生）。
 */

const MIN = 60_000
const T0 = Date.parse('2026-11-13T09:00:00Z')
const roles: Record<string, string> = { w1: 'worker-1', w2: 'worker-2', arch: 'architect', rev: 'reviewer', tm: 'task-manager' }
const infra = new Set(['reviewer', 'task-manager'])
const at = (min: number): number => T0 + min * MIN

let dir: string
let log: EventLog
let board: BoardStore

beforeEach(async () => {
  // 只假 Date：写入时的时间戳可控，文件与锁照常
  vi.useFakeTimers({ toFake: ['Date'] })
  dir = await mkdtemp(join(tmpdir(), 'taskflow-'))
  log = new EventLog(dir)
  board = new BoardStore(dir, log)
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const clock = (min: number): void => {
  vi.setSystemTime(at(min))
}

const attributorOver = (events: readonly FlagshipEvent[]) =>
  buildAttributor({ events, roleOf: (s) => roles[s], isInfra: (r) => infra.has(r) })

/** 请求合并：worker 把任务置为 review（真实写入），再记 merge_requested（与 MCP 的 merge_request 写法一致） */
async function requestMerge(id: string, worker: string): Promise<void> {
  await board.updateTask(id, worker, { status: 'review' })
  await log.append({ actor: worker, kind: 'merge_requested', ref: id, text: `请求合并 ${id}` })
}

describe('派单、确认与状态流转（真实写入函数产生的事件）', () => {
  it('派单并接受：确认之前不计入，确认之后计入，请求合并后停止', async () => {
    clock(0)
    await board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'arch' })
    clock(5)
    await board.dispatchTask('TK-1', 'w1')
    clock(7)
    await board.claimTask('TK-1', 'w1', 'task/TK-1-a')
    clock(15)
    await requestMerge('TK-1', 'w1')
    clock(20)
    await log.append({ actor: 'rev', kind: 'merge_result', ref: 'TK-1', text: '已合并 TK-1' })

    const events = await log.list()
    const attr = attributorOver(events)
    expect(attr('w1', at(5.5))).toEqual({ kind: 'category', category: 'unattributed' }) // 派单到确认之间：还没开工
    expect(attr('w1', at(8))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('w1', at(14))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('w1', at(16))).toEqual({ kind: 'category', category: 'unattributed' }) // 等待合并
    expect(attr('rev', at(18))).toEqual({ kind: 'task', id: 'TK-1' })
  })

  it('运行统计：派单到确认的等待、派出到请求合并的执行时长', async () => {
    clock(0)
    await board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'arch' })
    clock(5)
    await board.dispatchTask('TK-1', 'w1')
    clock(7)
    await board.claimTask('TK-1', 'w1', 'task/TK-1-a')
    clock(15)
    await requestMerge('TK-1', 'w1')
    clock(20)
    await log.append({ actor: 'rev', kind: 'merge_result', ref: 'TK-1', text: '已合并 TK-1' })

    const flow = flowDurations(await log.list(), 0, [])
    expect(flow.waitDispatch).toEqual([5 * MIN])
    expect(flow.execute).toEqual([10 * MIN]) // 派出（第 5 分钟）→ 请求合并（第 15 分钟）
    expect(flow.waitMerge).toEqual([5 * MIN])
    expect(flow.merged).toBe(1)
  })

  it('打回后继续：打回后重新置为 in_progress 的那一刻重新计入', async () => {
    clock(30)
    await board.createTask({ title: 'B', body: 'b', priority: 'P1', createdBy: 'arch' })
    clock(31)
    await board.dispatchTask('TK-1', 'w1')
    clock(32)
    await board.claimTask('TK-1', 'w1', 'task/TK-1-b')
    clock(40)
    await requestMerge('TK-1', 'w1')
    clock(42)
    await board.updateTask('TK-1', 'rev', { status: 'rejected', note: '合并被驳回' })
    clock(50)
    await board.updateTask('TK-1', 'w1', { status: 'in_progress', note: '处理打回' })
    clock(60)
    await requestMerge('TK-1', 'w1')

    const attr = attributorOver(await log.list())
    expect(attr('w1', at(35))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('w1', at(45))).toEqual({ kind: 'category', category: 'unattributed' }) // 被打回、等处理
    expect(attr('w1', at(52))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('w1', at(61))).toEqual({ kind: 'category', category: 'unattributed' })
  })

  it('释放后换人：释放之后原负责人不再计入，新负责人确认后才计入', async () => {
    clock(60)
    await board.createTask({ title: 'C', body: 'b', priority: 'P1', createdBy: 'arch' })
    clock(61)
    await board.dispatchTask('TK-1', 'w1')
    clock(62)
    await board.claimTask('TK-1', 'w1', 'task/TK-1-c')
    clock(70)
    await board.updateTask('TK-1', 'arch', { status: 'todo', note: '释放' })
    clock(80)
    await board.dispatchTask('TK-1', 'w2')
    clock(82)
    await board.claimTask('TK-1', 'w2', 'task/TK-1-c')

    const attr = attributorOver(await log.list())
    expect(attr('w1', at(65))).toEqual({ kind: 'task', id: 'TK-1' })
    expect(attr('w1', at(75))).toEqual({ kind: 'category', category: 'unattributed' })
    expect(attr('w2', at(81))).toEqual({ kind: 'category', category: 'unattributed' }) // 派给了它，但还没确认
    expect(attr('w2', at(83))).toEqual({ kind: 'task', id: 'TK-1' })
  })

  it('派单后收回：派单本身不开工，收回之后也不计入', async () => {
    clock(90)
    await board.createTask({ title: 'D', body: 'b', priority: 'P1', createdBy: 'arch' })
    clock(91)
    await board.dispatchTask('TK-1', 'w1')
    clock(92)
    await board.revokeDispatch('TK-1', '2 分钟内没有确认')

    const events = await log.list()
    const attr = attributorOver(events)
    expect(attr('w1', at(91.5))).toEqual({ kind: 'category', category: 'unattributed' })
    expect(attr('w1', at(93))).toEqual({ kind: 'category', category: 'unattributed' })
    const flow = flowDurations(events, 0, [])
    expect(flow.waitDispatch).toEqual([MIN]) // 创建（第 90 分钟）→ 派出（第 91 分钟）
    expect(flow.execute).toEqual([]) // 没有确认、没有执行
  })
})

describe('旧格式（历史事件，现在的代码不再产生）', () => {
  it('旧的「接受任务」事件仍然开窗，直到请求合并', () => {
    const ev = (min: number, actor: string, kind: FlagshipEvent['kind'], ref: string, text: string, seq: number): FlagshipEvent => ({
      seq,
      ts: new Date(at(min)).toISOString(),
      actor,
      kind,
      ref,
      text
    })
    const attr = attributorOver([
      ev(1, 'w1', 'task_updated', 'TK-9', '认领任务 TK-9 并开始执行（状态 todo → in_progress，分支 b）', 1),
      ev(10, 'w1', 'merge_requested', 'TK-9', '请求合并 TK-9', 2)
    ])
    expect(attr('w1', at(5))).toEqual({ kind: 'task', id: 'TK-9' })
    expect(attr('w1', at(11))).toEqual({ kind: 'category', category: 'unattributed' } satisfies Attribution)
  })
})
