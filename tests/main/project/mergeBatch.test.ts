import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BATCH_STATE_FILE, E2E_BROKEN_MARKER, MergeBatchService, markerContent, normalizeTests } from '../../../src/main/project/mergeBatch'
import type { BatchFixInfo, FlagshipEvent, Task, TaskStatus } from '../../../src/shared/types'
import { manualClock } from '../../helpers/clock'

/** 内存看板：只实现 MergeBatchService 用到的接口。 */
function fakeBoard() {
  const tasks = new Map<string, Task>()
  let n = 100
  const now = '2026-12-07T00:00:00.000Z'
  const add = (status: TaskStatus, extra: Partial<Task> = {}): Task => {
    const id = `TK-${++n}`
    const t: Task = { id, title: `任务 ${id}`, status, priority: 'P1', createdBy: 'w', createdAt: now, updatedAt: now, body: '', ...extra }
    tasks.set(id, t)
    return t
  }
  const notes: Array<{ id: string; note: string }> = []
  return {
    tasks,
    notes,
    add,
    set: (id: string, status: TaskStatus) => {
      const t = tasks.get(id)
      if (t) t.status = status
    },
    getTask: async (id: string) => {
      const t = tasks.get(id)
      if (!t) throw new Error(`任务 ${id} 不存在`)
      return t
    },
    listTasks: async () => [...tasks.values()],
    createTask: async (input: { title: string; body: string; priority: 'P0'; createdBy: string; level: 2; batchFix: BatchFixInfo }) => add('todo', { title: input.title, body: input.body, priority: input.priority, createdBy: input.createdBy, level: input.level, batchFix: input.batchFix }),
    updateTask: async (id: string, _actor: string, patch: { note: string }) => {
      notes.push({ id, note: patch.note })
      return tasks.get(id) as Task
    }
  }
}

let dir: string
let common: string
let board: ReturnType<typeof fakeBoard>
let events: Array<Omit<FlagshipEvent, 'seq' | 'ts'>>
let clock: ReturnType<typeof manualClock>
let svc: MergeBatchService

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-batch-'))
  common = await mkdtemp(join(tmpdir(), 'flagship-batch-git-'))
  board = fakeBoard()
  events = []
  clock = manualClock(Date.parse('2026-12-07T08:00:00.000Z'))
  svc = new MergeBatchService({
    dir,
    board,
    appendEvent: async (e) => {
      events.push(e)
    },
    appActor: 'flagship',
    now: clock.now,
    gitCommonDir: async () => common,
    batchCommands: () => ['yarn e2e']
  })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  await rm(common, { recursive: true, force: true })
})

const marker = (): string => join(common, E2E_BROKEN_MARKER)

describe('MergeBatchService（D-89 / TK-438）', () => {
  it('begin：至少 2 个、都在 review；已有进行中的批次时拒绝；状态持久化（重建服务后仍能续上）', async () => {
    const [a, b] = [board.add('review'), board.add('review')]
    const c = board.add('in_progress')
    await expect(svc.begin([a.id], 'reviewer')).rejects.toThrow('至少要 2 个')
    await expect(svc.begin([a.id, c.id], 'reviewer')).rejects.toThrow('不是待合并')
    expect(await svc.begin([a.id, b.id, a.id], 'reviewer')).toContain('B-1')
    await expect(svc.begin([a.id, b.id], 'reviewer')).rejects.toThrow('已有进行中的批次 B-1')
    expect(events.map((e) => [e.kind, e.ref, e.text])).toEqual([['merge_batch', 'B-1', `开始批量合并 B-1：${a.id}、${b.id}`]])
    const again = new MergeBatchService({ dir, board, appendEvent: async () => undefined, appActor: 'flagship', now: clock.now, gitCommonDir: async () => common, batchCommands: () => [] })
    expect(await again.active()).toEqual({ id: 'B-1', taskIds: [a.id, b.id], startedAt: clock.now() })
    expect(await again.status()).toContain(`${a.id}：review`)
  })

  it('批量里一个冲突被打回、其余合并，批量检查通过：时间线记录任务、结果与耗时；批次结束，下一批编号递增', async () => {
    const [a, b, c] = [board.add('review'), board.add('review'), board.add('review')]
    await svc.begin([a.id, b.id, c.id], 'reviewer')
    // reviewer 逐个处理：b 冲突打回，a / c 合并
    board.set(a.id, 'merged')
    board.set(b.id, 'rejected')
    board.set(c.id, 'merged')
    clock.advance(12 * 60_000)
    expect(await svc.end({ result: 'passed' }, 'reviewer')).toContain('通过')
    expect(events.at(-1)).toEqual({ actor: 'reviewer', kind: 'merge_batch', ref: 'B-1', text: `批量合并 B-1 结束（12 分钟）：已合并 ${a.id}、${c.id}；打回 ${b.id}；批量检查通过` })
    expect(await svc.active()).toBeUndefined()
    expect(existsSync(marker())).toBe(false)
    await expect(svc.end({ result: 'passed' }, 'reviewer')).rejects.toThrow('没有进行中的批量合并')
    const [d, e] = [board.add('review'), board.add('review')]
    expect(await svc.begin([d.id, e.id], 'reviewer')).toContain('B-2')
    expect(JSON.parse(readFileSync(join(dir, BATCH_STATE_FILE), 'utf8')).seq).toBe(2)
  })

  it('批量检查失败：不打回、照常合并；新失败建 P0 修复任务（附用例、截图、本批任务、疑似元凶），写发布拦截标记', async () => {
    const [a, b] = [board.add('review'), board.add('review')]
    await svc.begin([a.id, b.id], 'reviewer')
    board.set(a.id, 'merged')
    board.set(b.id, 'merged')
    await expect(svc.end({ result: 'failed' }, 'reviewer')).rejects.toThrow('failedTests')
    const reply = await svc.end(
      { result: 'failed', failedTests: [' smoke.spec.ts › 主窗口 ', 'smoke.spec.ts › 主窗口', 'tasks.spec.ts › 看板'], output: 'Error: expect(locator)…', screenshots: ['test-results/failed-window-1.png'], suspects: [b.id], note: 'yarn e2e 失败' },
      'reviewer'
    )
    const fix = [...board.tasks.values()].find((t) => t.batchFix)
    expect(fix).toBeDefined()
    if (!fix) return
    expect(reply).toContain(`已建 P0 修复任务 ${fix.id}`)
    expect(fix.priority).toBe('P0')
    expect(fix.level).toBe(2)
    expect(fix.createdBy).toBe('flagship')
    expect(fix.batchFix).toEqual({ batch: 'B-1', failedTests: ['smoke.spec.ts › 主窗口', 'tasks.spec.ts › 看板'] })
    expect(fix.title).toBe('修复批量合并 B-1 后的 e2e 失败：smoke.spec.ts › 主窗口 等 2 个用例')
    for (const s of ['## 背景', '## 要做什么', '## 验收条件', `本批已合并：${a.id}、${b.id}`, `疑似元凶（命中批量检查触发规则的任务）：${b.id}`, '- tasks.spec.ts › 看板', '`test-results/failed-window-1.png`', 'Error: expect(locator)', '`yarn e2e`', 'reviewer 说明：yarn e2e 失败']) {
      expect(fix.body).toContain(s)
    }
    // 两个任务都保持已合并（不打回）
    expect([board.tasks.get(a.id)?.status, board.tasks.get(b.id)?.status]).toEqual(['merged', 'merged'])
    expect(events.at(-1)?.text).toContain(`批量检查失败：新失败 2 个，已建修复任务 ${fix.id}`)
    expect(readFileSync(marker(), 'utf8')).toBe(`${fix.id}\t${fix.title}\tsmoke.spec.ts › 主窗口; tasks.spec.ts › 看板\n`)
    expect(svc.affects(fix.id)).toBe(true)
  })

  it('已知失败不挡后续批次：同样的用例再失败不重复建任务，只在修复任务里追加进展；只有新出现的用例才建新任务', async () => {
    const [a, b] = [board.add('review'), board.add('review')]
    await svc.begin([a.id, b.id], 'reviewer')
    await svc.end({ result: 'failed', failedTests: ['smoke › 主窗口'] }, 'reviewer')
    const fix1 = [...board.tasks.values()].find((t) => t.batchFix) as Task
    // 下一批：同一用例仍失败 → 不新建
    const [c, d] = [board.add('review'), board.add('review')]
    await svc.begin([c.id, d.id], 'reviewer')
    board.set(c.id, 'merged')
    board.set(d.id, 'merged')
    const reply = await svc.end({ result: 'failed', failedTests: ['smoke › 主窗口'] }, 'reviewer')
    expect(reply).toContain('不重复建任务')
    expect([...board.tasks.values()].filter((t) => t.batchFix)).toHaveLength(1)
    expect(board.notes).toEqual([{ id: fix1.id, note: `批量合并 B-2（${c.id}、${d.id}）后仍失败：smoke › 主窗口` }])
    expect(events.at(-1)?.text).toContain(`批量检查失败：没有新失败；已知失败 1 个（${fix1.id}）`)
    // 第三批：已知 + 新失败 → 只为新失败建任务
    const [e, f] = [board.add('review'), board.add('review')]
    await svc.begin([e.id, f.id], 'reviewer')
    await svc.end({ result: 'failed', failedTests: ['smoke › 主窗口', 'tasks › 看板'] }, 'reviewer')
    const fixes = [...board.tasks.values()].filter((t) => t.batchFix)
    expect(fixes).toHaveLength(2)
    expect(fixes[1].batchFix).toEqual({ batch: 'B-3', failedTests: ['tasks › 看板'] })
    expect(fixes[1].body).toContain(`smoke › 主窗口（${fix1.id}）`)
    // 修复任务合并（或取消）后：这些用例不再算已知失败，标记随最后一个修复任务结束而删除
    board.set(fix1.id, 'merged')
    await svc.syncMarker()
    expect(readFileSync(marker(), 'utf8')).not.toContain(fix1.id)
    board.set(fixes[1].id, 'cancelled')
    await svc.syncMarker()
    expect(existsSync(marker())).toBe(false)
    expect(svc.affects(fix1.id)).toBe(false)
  })

  it('skipped：没有任务需要批量检查；仍是 review 的任务在时间线与回复里提示', async () => {
    const [a, b] = [board.add('review'), board.add('review')]
    await svc.begin([a.id, b.id], 'reviewer')
    board.set(a.id, 'merged')
    const reply = await svc.end({ result: 'skipped' }, 'reviewer')
    expect(reply).toContain(`${b.id} 仍是 review`)
    expect(events.at(-1)?.text).toBe(`批量合并 B-1 结束（0 分钟）：已合并 ${a.id}；仍待合并 ${b.id}；未跑批量检查（没有任务需要）`)
  })
})

describe('标记与用例名', () => {
  it('normalizeTests：压缩空白、去空、去重保序；markerContent 只列未完成的修复任务', () => {
    expect(normalizeTests([' a  b ', '', 'a b', 'c'])).toEqual(['a b', 'c'])
    const base = { priority: 'P0' as const, createdBy: 'flagship', createdAt: '', updatedAt: '', body: '' }
    const tasks: Task[] = [
      { ...base, id: 'TK-1', title: '修 1', status: 'todo', batchFix: { batch: 'B-1', failedTests: ['x'] } },
      { ...base, id: 'TK-2', title: '修 2', status: 'merged', batchFix: { batch: 'B-1', failedTests: ['y'] } },
      { ...base, id: 'TK-3', title: '普通', status: 'todo' }
    ]
    expect(markerContent(tasks)).toBe('TK-1\t修 1\tx\n')
    expect(markerContent([])).toBeUndefined()
  })
})
