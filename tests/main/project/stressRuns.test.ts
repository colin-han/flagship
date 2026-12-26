import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StressFixInfo, StressPendingInfo, Task } from '../../../src/shared/types'
import type { NewEvent } from '../../../src/main/store/eventLog'
import { STRESS_MARKER, STRESS_RENOTIFY_MS, StressService } from '../../../src/main/project/stressRuns'
import { manualClock, type ManualClock } from '../../helpers/clock'

const T0 = Date.parse('2026-12-01T10:00:00Z')

const mk = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({
  id,
  title: `title-${id}`,
  status,
  priority: 'P1',
  createdBy: 'p-architect',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  body: '',
  ...extra
})

interface Harness {
  svc: StressService
  tasks: Map<string, Task>
  notes: { id: string; note: string }[]
  events: NewEvent[]
  notices: { key: string; text: string }[]
  clock: ManualClock
  common: string
  commands: { v: string[] }
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-stress-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function harness(initial: Task[], opts: { dataDir?: string; tasks?: Map<string, Task>; busy?: { v: string | undefined } } = {}): Harness {
  const tasks = opts.tasks ?? new Map(initial.map((t) => [t.id, t]))
  const notes: Harness['notes'] = []
  const events: NewEvent[] = []
  const notices: Harness['notices'] = []
  const clock = manualClock(T0)
  const commands = { v: ['yarn stress'] }
  let seq = 100
  const svc = new StressService({
    dir: opts.dataDir ?? join(dir, 'data'),
    board: {
      getTask: async (id) => {
        const t = tasks.get(id)
        if (!t) throw new Error(`没有 ${id}`)
        return t
      },
      listTasks: async () => [...tasks.values()],
      createTask: async (input: { title: string; body: string; priority: 'P0'; createdBy: string; level: 2; stressCheck: true; stressFix: StressFixInfo }) => {
        const t = mk(`TK-${++seq}`, 'todo', { title: input.title, body: input.body, priority: input.priority, createdBy: input.createdBy, level: input.level, stressCheck: input.stressCheck, stressFix: input.stressFix })
        tasks.set(t.id, t)
        return t
      },
      updateTask: async (id, _actor, patch: { note?: string; stressPending?: StressPendingInfo | null }) => {
        const t = tasks.get(id) as Task
        const next: Task = { ...t }
        if (patch.stressPending === null) delete next.stressPending
        else if (patch.stressPending) next.stressPending = patch.stressPending
        tasks.set(id, next)
        if (patch.note) notes.push({ id, note: patch.note })
        return next
      }
    },
    appendEvent: async (e) => void events.push(e),
    appActor: 'app',
    now: clock.now,
    gitCommonDir: async () => dir,
    mainHead: async () => 'abcdef1234567',
    stressCommands: () => commands.v,
    notifyReviewer: (key, text) => void notices.push({ key, text }),
    ...(opts.busy ? { resourceBusy: () => opts.busy?.v } : {})
  })
  return { svc, tasks, notes, events, notices, clock, common: dir, commands }
}

const markerPath = (): string => join(dir, STRESS_MARKER)
const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false
  )

describe('压力段（D-89 / TK-438）', () => {
  it('合并后：只有标记了 stressCheck 且项目声明了压力段命令才进入待跑清单；写发布拦截标记并通知 reviewer', async () => {
    const h = harness([mk('TK-1', 'merged', { stressCheck: true, mergeCommit: 'c0ffee1234' }), mk('TK-2', 'merged')])
    await h.svc.onMerged('TK-2')
    expect(h.tasks.get('TK-2')?.stressPending).toBeUndefined()
    await h.svc.onMerged('TK-1')
    expect(h.tasks.get('TK-1')?.stressPending).toEqual({ commit: 'c0ffee1234', at: new Date(T0).toISOString() })
    expect(await readFile(markerPath(), 'utf8')).toContain('pending\tTK-1\t合并提交 c0ffee1')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0].text).toContain('压力段待跑：TK-1')
    expect(h.svc.affects('TK-1')).toBe(true)
  })

  it('子任务和主任务不进待跑清单、不写发布拦截标记：主任务的压力段在验收时跑', async () => {
    const h = harness([mk('TK-1', 'merged', { stressCheck: true, main: { tentative: false } }), mk('TK-2', 'merged', { stressCheck: true, parentId: 'TK-1' })])
    await h.svc.onMerged('TK-2')
    await h.svc.onMerged('TK-1')
    expect([h.tasks.get('TK-1')?.stressPending, h.tasks.get('TK-2')?.stressPending, await exists(markerPath())]).toEqual([undefined, undefined, false])
  })

  it('项目没有声明压力段命令：标记了 stressCheck 也不进清单（否则永远清不掉）', async () => {
    const h = harness([mk('TK-1', 'merged', { stressCheck: true })])
    h.commands.v = []
    await h.svc.onMerged('TK-1')
    expect(h.tasks.get('TK-1')?.stressPending).toBeUndefined()
    expect(await exists(markerPath())).toBe(false)
  })

  it('通知：有待合并请求或正在跑时不通知；同一批只通知一次，30 分钟后仍没开始再提醒', async () => {
    const pending = { at: new Date(T0).toISOString() }
    const h = harness([mk('TK-1', 'merged', { stressCheck: true, stressPending: pending }), mk('TK-2', 'review')])
    await h.svc.maybeNotify()
    expect(h.notices).toEqual([])
    h.tasks.set('TK-2', mk('TK-2', 'merged'))
    await h.svc.maybeNotify()
    await h.svc.maybeNotify()
    expect(h.notices).toHaveLength(1)
    h.clock.advance(STRESS_RENOTIFY_MS)
    await h.svc.maybeNotify()
    expect(h.notices).toHaveLength(2)
    await h.svc.start('p-reviewer')
    h.clock.advance(STRESS_RENOTIFY_MS)
    await h.svc.maybeNotify()
    expect(h.notices).toHaveLength(2)
  })

  it('start → finish 通过：清掉覆盖的待跑项、删标记、写时间线（覆盖、结果、耗时）', async () => {
    const pending = { at: new Date(T0).toISOString() }
    const h = harness([mk('TK-1', 'merged', { stressCheck: true, stressPending: pending }), mk('TK-2', 'merged', { stressCheck: true, stressPending: pending })])
    await h.svc.syncMarker()
    expect(await exists(markerPath())).toBe(true)
    const started = await h.svc.start('p-reviewer')
    expect(started).toContain('已开始压力段 #1，覆盖 TK-1、TK-2')
    expect(started).toContain('yarn stress')
    expect(await h.svc.running()).toEqual({ taskIds: ['TK-1', 'TK-2'], startedAt: T0 })
    h.clock.advance(12 * 60_000)
    expect(await h.svc.finish({ passed: true }, 'p-reviewer')).toContain('通过')
    expect(h.tasks.get('TK-1')?.stressPending).toBeUndefined()
    expect(h.tasks.get('TK-2')?.stressPending).toBeUndefined()
    expect(await exists(markerPath())).toBe(false)
    expect(await h.svc.running()).toBeUndefined()
    expect(h.events.at(-1)?.text).toBe('压力段 #1 结束（12 分钟）：覆盖 TK-1、TK-2；通过')
    expect(h.events.every((e) => e.kind === 'stress_check')).toBe(true)
  })

  it('资源不处于共享（TK-492）：跳过补跑通知、拒绝开始；回到共享后补跑', async () => {
    const busy = { v: '资源被独占至 08:00' as string | undefined }
    const h = harness([mk('TK-1', 'merged', { stressCheck: true, stressPending: { at: new Date(T0).toISOString() } })], { busy })
    await h.svc.maybeNotify()
    expect(h.notices).toEqual([])
    await expect(h.svc.start('p-reviewer')).rejects.toThrow('资源被独占至 08:00')
    busy.v = undefined
    await h.svc.maybeNotify()
    expect(h.notices).toHaveLength(1)
    await expect(h.svc.start('p-reviewer')).resolves.toContain('已开始压力段')
  })

  it('清单为空或没声明命令时 start 报错；没在跑时 finish 报错；失败必须列出用例', async () => {
    const h = harness([mk('TK-1', 'merged', { stressCheck: true })])
    await expect(h.svc.start('p-reviewer')).rejects.toThrow('清单为空')
    await expect(h.svc.finish({ passed: true }, 'p-reviewer')).rejects.toThrow('没有正在跑的压力段')
    h.tasks.set('TK-1', mk('TK-1', 'merged', { stressCheck: true, stressPending: { at: new Date(T0).toISOString() } }))
    await h.svc.start('p-reviewer')
    await expect(h.svc.finish({ passed: false }, 'p-reviewer')).rejects.toThrow('failedTests')
    h.commands.v = []
    await expect(h.svc.start('p-reviewer')).rejects.toThrow('没有声明压力段命令')
  })

  it('失败：建 P0 修复任务（标记 stressCheck、带失败用例 / 截图 / 输出 / 覆盖的任务），覆盖项移出清单，标记仍在；已知失败只追加进展', async () => {
    const pending = { at: new Date(T0).toISOString() }
    const h = harness([mk('TK-1', 'merged', { stressCheck: true, stressPending: pending })])
    await h.svc.start('p-reviewer')
    const reply = await h.svc.finish({ passed: false, failedTests: ['smoke › 主窗口', ' smoke ›  主窗口 '], screenshots: ['/repo/test-results/a.png'], output: 'Error: timeout', note: 'yarn stress' }, 'p-reviewer')
    const fix = [...h.tasks.values()].find((t) => t.stressFix) as Task
    expect(reply).toContain(`已建 P0 修复任务 ${fix.id}`)
    expect(fix).toMatchObject({ priority: 'P0', level: 2, stressCheck: true, stressFix: { run: 1, failedTests: ['smoke › 主窗口'] }, createdBy: 'app' })
    expect(fix.body).toContain('TK-1')
    expect(fix.body).toContain('/repo/test-results/a.png')
    expect(fix.body).toContain('Error: timeout')
    expect(h.tasks.get('TK-1')?.stressPending).toBeUndefined()
    expect(await readFile(markerPath(), 'utf8')).toContain(`fix\t${fix.id}`)
    expect(h.events.at(-1)?.ref).toBe(fix.id)

    // 又一个任务合并、再跑一次：同一用例仍失败 → 不重复建任务，只在修复任务上追加进展
    h.tasks.set('TK-3', mk('TK-3', 'merged', { stressCheck: true, stressPending: pending }))
    await h.svc.start('p-reviewer')
    const again = await h.svc.finish({ passed: false, failedTests: ['smoke › 主窗口'] }, 'p-reviewer')
    expect(again).toContain('不重复建任务')
    expect([...h.tasks.values()].filter((t) => t.stressFix)).toHaveLength(1)
    expect(h.notes.find((n) => n.id === fix.id)?.note).toContain('压力段 #2（覆盖 TK-3）仍失败：smoke › 主窗口')

    // 修复任务合并：进入待跑清单（重跑验证），通过后标记删除
    h.tasks.set(fix.id, { ...fix, status: 'merged' })
    await h.svc.onMerged(fix.id)
    expect(await readFile(markerPath(), 'utf8')).toContain(`pending\t${fix.id}`)
    await h.svc.start('p-reviewer')
    await h.svc.finish({ passed: true }, 'p-reviewer')
    expect(await exists(markerPath())).toBe(false)
  })

  it('重启恢复：正在跑的压力段持久化，新实例能读到；重新 start 沿用编号并覆盖最新清单', async () => {
    const pending = { at: new Date(T0).toISOString() }
    const tasks = new Map([['TK-1', mk('TK-1', 'merged', { stressCheck: true, stressPending: pending })]])
    const dataDir = join(dir, 'data')
    const a = harness([], { dataDir, tasks })
    await a.svc.start('p-reviewer')
    tasks.set('TK-2', mk('TK-2', 'merged', { stressCheck: true, stressPending: { at: new Date(T0 + 1000).toISOString() } }))
    const b = harness([], { dataDir, tasks })
    expect((await b.svc.running())?.taskIds).toEqual(['TK-1'])
    expect(await b.svc.status()).toContain('正在跑压力段 #1')
    expect(await b.svc.start('p-reviewer')).toContain('已开始压力段 #1，覆盖 TK-1、TK-2')
    await b.svc.finish({ passed: true }, 'p-reviewer')
    expect(await b.svc.start('p-reviewer').catch((e: unknown) => String(e))).toContain('清单为空')
  })
})
