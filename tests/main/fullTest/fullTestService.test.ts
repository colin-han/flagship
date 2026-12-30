import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FULL_TEST_FILE, FullTestService, RELEASE_BLOCK_FILE, RETRY_MS, type FullTestDeps } from '../../../src/main/fullTest/fullTestService'
import { markStressMigrated } from '../../../src/main/fullTest/stressMigration'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { FullTestConfig } from '../../../src/shared/mergeChecks'
import type { Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'

/** 本机时区的时刻：12 月 d 日 h:m */
const at = (d: number, h: number, m = 0): number => new Date(2026, 11, d, h, m).getTime()

let dir: string
let common: string
let board: BoardStore
let events: EventLog
let clock: ManualClock
let config: FullTestConfig | undefined
/** develop 上的提交，旧的在前 */
let commits: string[]
let busy: string | undefined
let told: string[]
let prepared: string[]
let prepareError: string | undefined
let cleaned: number
/** 执行过的命令；run 决定输出和结果 */
let ran: string[]
let run: (command: string, times: number) => { output?: string; ok?: boolean; timedOut?: true } | 'hang'
let release: (() => void) | undefined
let services: FullTestService[]

const FAIL = (...names: string[]): { output: string; ok: false } => ({ output: names.map((n) => ` FAIL  ${n}`).join('\n'), ok: false })
const A = 'tests/a.test.ts > 甲'
const B = 'tests/b.test.ts > 乙'

function make(autoRelease?: FullTestDeps['release'], extra: Partial<FullTestDeps> = {}): FullTestService {
  const git: FullTestDeps['git'] = async (_cwd, args) => {
    const ok = (stdout: string): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout, stderr: '' })
    const idx = (ref: string): number => (ref.startsWith('refs/heads/') ? commits.length - 1 : commits.indexOf(ref))
    if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return ok(common)
    if (args[0] === 'rev-parse') return ok(commits[commits.length - 1])
    if (args[0] === 'merge-base') return { code: idx(args[2]) <= idx(args[3]) ? 0 : 1, stdout: '', stderr: '' }
    if (args[0] === 'rev-list') {
      const [from, to] = args[1].split('..')
      return ok(commits.slice(idx(from) + 1, idx(to) + 1).reverse().join('\n'))
    }
    throw new Error(`没有准备 git ${args.join(' ')}`)
  }
  const svc = new FullTestService({
    dir, board, git, now: clock.now, appActor: 'app',
    ...(autoRelease ? { release: autoRelease } : {}),
    appendEvent: (e) => events.append(e),
    repo: () => ({ path: '/repo', mainBranch: 'develop' }),
    config: () => config,
    workdir: {
      locate: async () => undefined,
      prepare: async (commit) => {
        if (prepareError !== undefined) throw new Error(prepareError)
        prepared.push(commit)
        return '/wts/full-test'
      },
      clean: async () => void cleaned++
    },
    exec: async ({ command, logFile, signal }) => {
      ran.push(command)
      const r = run(command, ran.filter((x) => x === command).length)
      if (r === 'hang') {
        await new Promise<void>((resolve) => {
          release = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return signal.aborted ? { ok: false, error: '被中断', logFile, timedOut: false } : { ok: true, logFile }
      }
      await appendFile(logFile, `${r.output ?? ''}\n`)
      return r.ok === false ? { ok: false, error: r.timedOut ? '超时' : '退出码 1', logFile, timedOut: r.timedOut === true } : { ok: true, logFile }
    },
    busy: () => busy,
    notifyUser: async (text) => void told.push(text),
    onChange: () => undefined,
    log: () => undefined,
    ...extra
  })
  services.push(svc)
  return svc
}
const boot = async (): Promise<FullTestService> => {
  const s = make()
  await s.start()
  return s
}
/** 跑一次并等它结束。 */
const runAll = async (s: FullTestService): Promise<void> => {
  await s.runNow()
  await s.stopped()
}
const fixes = async (): Promise<Task[]> => (await board.listTasks()).filter((t) => t.testFix)
const texts = async (): Promise<string[]> => (await events.list()).filter((e) => e.kind === 'full_test').map((e) => e.text)
const marker = (): string => join(common, RELEASE_BLOCK_FILE)
/** 建一个已经合入的任务，develop 随之前进。 */
const merged = async (over: { phase?: string } = {}): Promise<Task> => {
  const t = await board.createTask({ title: '改动', body: 'b', priority: 'P1', createdBy: 'pm', level: 3, ...over })
  const commit = `c${commits.length + 1}`.padEnd(40, '0')
  await finish(t.id, commit)
  commits.push(commit)
  return board.getTask(t.id)
}
const finish = async (id: string, mergeCommit = commits[commits.length - 1]): Promise<void> => {
  await board.dispatchTask(id, 'w1')
  await board.claimTask(id, 'w1', `task/${id}`)
  await board.updateTask(id, 'w1', { status: 'review' })
  await board.updateTask(id, 'app', { status: 'merged', mergeCommit })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'full-test-'))
  common = await mkdtemp(join(tmpdir(), 'full-test-git-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
  clock = manualClock(at(1, 12))
  config = { commands: [{ run: 'yarn test', retry: 'yarn vitest run {files}' }] }
  commits = ['c1'.padEnd(40, '0')]
  busy = prepareError = release = undefined
  cleaned = 0
  ;[told, prepared, ran, services] = [[], [], [], []]
  run = () => ({})
})
afterEach(async () => {
  for (const s of services) s.stop()
  for (const s of services) await s.stopped()
  await rm(dir, { recursive: true, force: true })
  await rm(common, { recursive: true, force: true })
})

describe('每晚运行', () => {
  const tickAt = async (s: FullTestService, ms: number): Promise<void> => {
    clock.advance(ms - clock.now())
    await s.tick()
    await s.stopped()
  }

  it('默认关闭；打开后到点才跑，通过时不打扰用户；没有变化跳过，有变化再跑', async () => {
    const s = await boot()
    await tickAt(s, at(2, 21))
    expect(ran).toEqual([])
    config = { ...config!, nightly: true }
    await tickAt(s, at(2, 21, 1)) // 刚打开：今天的点已经过了，不补
    await tickAt(s, at(3, 19, 59))
    expect(ran).toEqual([])
    await tickAt(s, at(3, 20))
    expect([ran, told]).toEqual([['yarn test'], []])
    await tickAt(s, at(3, 23))
    await tickAt(s, at(4, 20))
    expect(ran).toHaveLength(1)
    expect((await texts()).at(-1)).toContain('没有变化')
    await merged()
    await tickAt(s, at(5, 20))
    expect(prepared).toEqual([commits[0], commits[1]])
  })

  it('同一提交通过过又稳定失败：到点照跑，不因旧的通过记录跳过（TK-693）', async () => {
    config = { ...config!, nightly: true }
    const s = await boot()
    await runAll(s)
    run = () => FAIL(A)
    await runAll(s)
    run = () => ({})
    const before = ran.length
    await tickAt(s, at(1, 20))
    expect(ran.length).toBe(before + 1)
  })

  it('到点时 app 没开：下次打开后补跑一次，错过几晚也只补一次；改时间从下一次算起', async () => {
    config = { ...config!, nightly: true, nightlyAt: '02:30' }
    const first = await boot()
    first.stop()
    clock.advance(at(5, 9) - clock.now())
    const s = await boot()
    await s.stopped()
    expect(ran).toEqual(['yarn test'])
    await merged()
    config = { ...config, nightlyAt: '08:00' }
    await tickAt(s, at(5, 10))
    expect(ran).toHaveLength(1)
    await tickAt(s, at(6, 8))
    expect(ran).toHaveLength(2)
  })

  it('有任务独占本机：等它结束再跑；运行中要让出时停下，之后重新跑', async () => {
    config = { ...config!, nightly: true }
    const s = await boot()
    busy = '资源被独占至 23:00'
    await tickAt(s, at(1, 20))
    expect([ran, (await s.view()).waiting]).toEqual([[], '资源被独占至 23:00，结束后再跑'])
    busy = undefined
    run = (_c, n) => (n === 1 ? 'hang' : {})
    await s.tick()
    await waitFor(() => expect(ran).toHaveLength(1))
    busy = '资源让出中'
    s.yieldResource()
    await s.stopped()
    expect([s.working, cleaned]).toEqual([false, 1])
    busy = undefined
    await s.tick()
    await s.stopped()
    expect([ran.length, (await s.view()).last?.reasons]).toEqual([2, ['nightly']])
  })
})

describe('运行', () => {
  it('固定测开始时的提交，运行期间照常合并；重复触发并进同一次；之后说明又合入几个', async () => {
    run = () => 'hang'
    const s = await boot()
    await s.runNow()
    await waitFor(() => expect(ran).toHaveLength(1))
    await merged()
    await s.runNow()
    expect((await s.view()).current).toMatchObject({ n: 1, commit: commits[0], reasons: ['manual'], step: '第 1/1 条', command: 'yarn test' })
    release?.()
    await s.stopped()
    expect([prepared, ran]).toEqual([[commits[0]], ['yarn test']])
    expect(await s.view()).toMatchObject({ mergedSincePass: 1, last: { n: 1, stable: [], flaky: [] } })
    expect(told).toEqual([expect.stringContaining('通过')])
    expect((await s.log())?.text).toContain('[通过]')
  })

  it('没设命令：不能开始，也不影响阶段', async () => {
    config = undefined
    const s = await boot()
    await expect(s.runNow()).rejects.toThrow('没有设置')
    expect([await s.phaseBlock('P-1'), (await s.view()).configured]).toEqual([undefined, false])
  })

  it('取消：停下并清理，不再自动接着跑', async () => {
    run = () => 'hang'
    const s = await boot()
    await expect(s.cancel()).rejects.toThrow('没有在运行')
    await s.runNow()
    await waitFor(() => expect(ran).toHaveLength(1))
    await s.cancel()
    await s.stopped()
    await s.tick()
    expect([ran.length, cleaned, (await s.view()).last]).toEqual([1, 1, undefined])
    expect((await texts()).at(-1)).toContain('已取消')
  })

  it('app 退出时没跑完：下次打开重新跑，写明原因', async () => {
    run = (_c, n) => (n === 1 ? 'hang' : {})
    const first = await boot()
    await first.runNow()
    await waitFor(() => expect(ran).toHaveLength(1))
    first.stop()
    await first.stopped()
    expect(JSON.parse(await readFile(join(dir, FULL_TEST_FILE), 'utf8'))).toMatchObject({ running: { n: 1, reasons: ['manual'] } })
    const s = await boot()
    await s.stopped()
    expect([ran.length, (await s.view()).last?.n]).toEqual([2, 2])
    expect((await texts()).join('\n')).toContain('#1 上次没跑完')
  })

  it('目录用不了：只告诉用户一次，隔一段时间再试；手动开始立即试', async () => {
    prepareError = '目录有未提交的改动'
    const s = await boot()
    await runAll(s)
    expect((await s.view()).waiting).toContain('目录有未提交的改动')
    clock.advance(RETRY_MS)
    await s.tick()
    await s.stopped()
    expect(told).toEqual([expect.stringContaining('没能跑起来')])
    prepareError = undefined
    await runAll(s)
    expect((await s.view()).last?.n).toBe(3)
    expect(await fixes()).toEqual([])
  })
})

describe('失败处理', () => {
  it('只重跑失败的文件：仍失败的建 P0，通过的建 P2；发布被拦，再次失败只追加进展', async () => {
    run = (c) => (c === 'yarn test' ? FAIL(A, B) : FAIL(A))
    const s = await boot()
    await runAll(s)
    expect(ran[1]).toMatch(/^yarn vitest run .*tests\/a\.test\.ts.* .*tests\/b\.test\.ts/)
    const [stable, flaky] = await fixes()
    expect([stable.priority, stable.testFix, stable.status]).toEqual(['P0', { kind: 'stable', run: 1, tests: [A] }, 'todo'])
    expect([flaky.priority, flaky.testFix]).toEqual(['P2', { kind: 'flaky', run: 1, tests: [B] }])
    expect(stable.body).toContain(commits[0].slice(0, 7))
    expect(await readFile(marker(), 'utf8')).toBe(`fix\t${stable.id}\t${stable.title}（${A}）\n`)
    expect(told[0]).toContain('稳定失败 1 个，偶发失败 1 个')

    await runAll(s)
    expect(await fixes()).toHaveLength(2)
    expect((await board.getTask(stable.id)).body).toContain('全量测试 #2')
  })

  it('修好的方式有两种：任务合入，或之后的全量里这些测试通过；两种都放开发布', async () => {
    run = (c) => (c === 'yarn test' ? FAIL(A) : FAIL(A))
    const s = await boot()
    await runAll(s)
    const [fix] = await fixes()
    run = () => ({})
    await runAll(s)
    expect((await board.getTask(fix.id)).testFix?.passed).toBe(2)
    expect(existsSync(marker())).toBe(false)

    run = () => FAIL(B)
    await runAll(s)
    const second = (await fixes()).find((t) => t.id !== fix.id) as Task
    expect([existsSync(marker()), s.affects(second.id)]).toEqual([true, true])
    await finish(second.id)
    await s.syncMarker()
    expect(existsSync(marker())).toBe(false)
  })

  it('标过「已通过」的又失败：重新拦住发布', async () => {
    const s = await boot()
    run = () => FAIL(A)
    await runAll(s)
    run = () => ({})
    await runAll(s)
    run = () => FAIL(A)
    await runAll(s)
    expect((await fixes()).map((t) => t.testFix)).toEqual([{ kind: 'stable', run: 1, tests: [A] }])
    expect(existsSync(marker())).toBe(true)
  })

  it('认不出是哪个测试、超时、没有重跑模板：重跑整条命令', async () => {
    config = { commands: [{ run: 'make check', retry: 'make only {files}' }, { run: 'make e2e' }] }
    const s = await boot()
    run = (c, n) => (c === 'make check' && n === 1 ? { ok: false, output: 'boom' } : c === 'make e2e' && n === 1 ? FAIL(A) : {})
    await runAll(s)
    expect(ran).toEqual(['make check', 'make check', 'make e2e', 'make e2e'])
    expect((await fixes()).map((t) => t.testFix?.tests)).toEqual([['命令失败：make check', A]])

    ran.length = 0
    run = (c) => (c === 'make check' ? { ...FAIL(A), timedOut: true } : {})
    await runAll(s)
    // 超时的命令：后面的命令照跑，但这次不算全部通过（没跑到的测试没有结果）
    expect(ran).toEqual(['make check', 'make check', 'make e2e'])
    expect((await fixes()).at(-1)?.testFix).toMatchObject({ kind: 'stable', tests: ['命令失败：make check'] })
  })

  it('同一提交先通过，之后手动重跑稳定失败：不再当作通过，阶段放行被拦住（TK-692）', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    await merged({ phase: 'P-1' })
    const s = await boot()
    await runAll(s)
    expect(await s.phaseBlock('P-1')).toBeUndefined()
    run = () => FAIL(A)
    await runAll(s)
    expect(await s.phaseBlock('P-1')).toContain('修好后')
    expect(await fixes()).toHaveLength(1)
  })

  it('两条认不出测试名的命令都失败：同一个修复任务列出两者和各自的输出（TK-694）', async () => {
    config = { commands: [{ run: 'lint' }, { run: 'typecheck' }, { run: 'make test' }] }
    const s = await boot()
    run = (c) => (c === 'lint' ? { ok: false, output: 'lint boom' } : c === 'typecheck' ? { ok: false, output: 'typecheck boom' } : {})
    await runAll(s)
    expect(ran).toEqual(['lint', 'lint', 'typecheck', 'typecheck', 'make test'])
    const [fix, ...rest] = await fixes()
    expect([rest, fix.testFix?.tests]).toEqual([[], ['命令失败：lint', '命令失败：typecheck']])
    expect(fix.body).toContain('lint boom')
    expect(fix.body).toContain('typecheck boom')
  })

  it('一条命令稳定失败：后面的命令照跑，各自的失败都建任务', async () => {
    config = { commands: [{ run: 'yarn lint' }, { run: 'yarn test' }] }
    const s = await boot()
    run = (c) => (c === 'yarn lint' ? { ok: false, output: 'lint 报错' } : c === 'yarn test' ? FAIL(A) : {})
    await runAll(s)
    expect(ran).toEqual(['yarn lint', 'yarn lint', 'yarn test', 'yarn test'])
    // 同一次运行的稳定失败合成一个修复任务
    expect((await fixes()).map((t) => t.testFix?.tests)).toEqual([['命令失败：yarn lint', A]])
  })
})

describe('阶段完成前', () => {
  beforeEach(async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
  })

  it('没测过：排上一次；通过后可以完成；之后合入别的任务不影响', async () => {
    await merged({ phase: 'P-1' })
    const s = await boot()
    expect(await s.phaseBlock('P-1')).toContain('已经安排运行')
    await s.stopped()
    expect((await s.view()).last?.reasons).toEqual(['phase:P-1'])
    expect([await s.phaseBlock('P-1'), told]).toEqual([undefined, []])
    await merged()
    expect(await s.phaseBlock('P-1')).toBeUndefined()
    await merged({ phase: 'P-1' })
    expect(await s.phaseBlock('P-1')).toContain('已经安排运行')
  })

  it('当前提交已经通过：直接用那次结果', async () => {
    await merged({ phase: 'P-1' })
    const s = await boot()
    await runAll(s)
    expect([await s.phaseBlock('P-1'), ran.length]).toEqual([undefined, 1])
  })

  it('稳定失败：修复任务加进这个阶段，修好前不重跑；修好后再跑一次，通过才放行', async () => {
    await merged({ phase: 'P-1' })
    run = () => FAIL(A)
    const s = await boot()
    await s.phaseBlock('P-1')
    await s.stopped()
    const [fix] = await fixes()
    expect(fix.phase).toBe('P-1')
    expect(await s.phaseBlock('P-1')).toContain(fix.id)
    expect(ran).toHaveLength(2)
    commits.push('c9'.padEnd(40, '0'))
    await finish(fix.id)
    run = () => ({})
    expect(await s.phaseBlock('P-1')).toContain('已经安排运行')
    await s.stopped()
    expect(await s.phaseBlock('P-1')).toBeUndefined()
  })

  it('同一提交上通过过，之后又稳定失败：阶段不能完成；修好并再次通过后才放行', async () => {
    await merged({ phase: 'P-1' })
    const s = await boot()
    await runAll(s)
    expect(await s.phaseBlock('P-1')).toBeUndefined()
    run = () => FAIL(A)
    await runAll(s)
    const msg = await s.phaseBlock('P-1')
    const [fix] = await fixes()
    expect([msg?.includes(fix.id), fix.phase]).toEqual([true, 'P-1'])
    commits.push('c9'.padEnd(40, '0'))
    await finish(fix.id)
    run = () => ({})
    await runAll(s)
    expect(await s.phaseBlock('P-1')).toBeUndefined()
  })

  it('同一提交上通过过又稳定失败、修复任务直接取消：旧的通过记录作废，重跑通过才放行（TK-693）', async () => {
    await merged({ phase: 'P-1' })
    const s = await boot()
    await runAll(s)
    run = () => FAIL(A)
    await runAll(s)
    const [fix] = await fixes()
    await board.updateTask(fix.id, 'pm', { status: 'cancelled' })
    run = () => ({})
    const before = ran.length
    expect(await s.phaseBlock('P-1')).toContain('已经安排运行')
    await s.stopped()
    expect(ran.length).toBe(before + 1)
    expect(await s.phaseBlock('P-1')).toBeUndefined()
  })

  it('偶发失败不挡阶段', async () => {
    await merged({ phase: 'P-1' })
    run = (c) => (c === 'yarn test' ? FAIL(A) : {})
    const s = await boot()
    await s.phaseBlock('P-1')
    await s.stopped()
    expect([await s.phaseBlock('P-1'), (await fixes()).map((t) => t.priority)]).toEqual([undefined, ['P2']])
  })

  it('正在测的提交缺这个阶段的改动：跑完再来一次；用户取消后不自动重跑', async () => {
    run = () => 'hang'
    const s = await boot()
    await s.runNow()
    await waitFor(() => expect(ran).toHaveLength(1))
    await merged({ phase: 'P-1' })
    expect(await s.phaseBlock('P-1')).toContain('正在运行')
    release?.()
    await s.stopped()
    expect(await s.phaseBlock('P-1')).toContain('已经安排运行')
    await waitFor(() => expect(ran).toHaveLength(2))
    await s.cancel()
    await s.stopped()
    expect(await s.phaseBlock('P-1')).toContain('被取消')
    expect(ran).toHaveLength(2)
  })
})

it('升级后：旧的拦截清单按现在的任务重写，说明一次', async () => {
  await writeFile(marker(), 'pending\tTK-7\t界面改版\n')
  await markStressMigrated(join(dir, 'project.json'))
  const s = await boot()
  expect([existsSync(marker()), told]).toEqual([false, [expect.stringContaining('每晚自动运行现在是关闭的')]])
  s.stop()
  await boot()
  expect(told).toHaveLength(1)
})

describe('每晚通过后请求自动发布（TK-686）', () => {
  let requested: string[]
  const bootAuto = async (): Promise<FullTestService> => {
    requested = []
    const s = make({ request: async (c) => void requested.push(c), tick: async () => undefined, working: false, unavailable: async () => undefined })
    await s.start()
    return s
  }
  const night = async (s: FullTestService, day: number): Promise<void> => {
    clock.advance(at(day, 20, 1) - clock.now())
    await s.tick()
    await s.stopped()
  }
  beforeEach(() => {
    config = { commands: [{ run: 'yarn test' }], nightly: true }
  })

  it('每晚通过（含偶发失败）才请求；手动、阶段完成前的不请求', async () => {
    const s = await bootAuto()
    await s.tick()
    await runAll(s)
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    await merged({ phase: 'P-1' })
    await s.phaseBlock('P-1')
    await s.stopped()
    expect(requested).toEqual([])
    await merged()
    run = (_c, times) => (times === 1 ? FAIL(A) : {})
    await night(s, 1)
    expect(requested).toEqual([commits[commits.length - 1]])
  })

  it('稳定失败不请求', async () => {
    const s = await bootAuto()
    await s.tick()
    run = () => FAIL(B)
    await night(s, 1)
    expect(requested).toEqual([])
  })

  it('到点时这个提交白天已经通过：照样请求', async () => {
    const s = await bootAuto()
    await s.tick()
    await runAll(s)
    await night(s, 1)
    expect(requested).toEqual([commits[commits.length - 1]])
  })
})

describe('失败之后的归因与改进（TK-688）', () => {
  type Blame = NonNullable<FullTestDeps['blame']>
  let queued: Parameters<Blame['enqueue']>[0][]
  let blameNext: Blame['next']
  let coached: number
  const bootWith = async (): Promise<FullTestService> => {
    queued = []
    coached = 0
    const s = make(undefined, {
      blame: { step: '查失败', recover: async () => undefined, enqueue: async (i) => void queued.push(i), next: (signal) => blameNext(signal) },
      coach: { step: undefined, next: async () => (coached++, false) }
    })
    await s.start()
    return s
  }

  it('稳定失败排队归因：从上次通过的提交到这次失败的；偶发不查；查完才改进 memory', async () => {
    const order: string[] = []
    blameNext = async () => (queued.length > order.length ? (order.push('查'), {}) : undefined)
    const s = await bootWith()
    await runAll(s)
    const good = commits.at(-1)
    await merged()
    run = () => FAIL(A)
    await runAll(s)
    const [fix] = await fixes()
    expect(queued).toEqual([expect.objectContaining({ fixId: fix.id, good, bad: commits.at(-1), tests: [expect.objectContaining({ name: A })] })])
    expect([order, coached > 0]).toEqual([['查'], true])

    run = (c) => (c === 'yarn test' ? FAIL(B) : {})
    await runAll(s)
    expect(queued).toHaveLength(1)
  })

  it('环境问题：不再拦住发布；同一提交上阶段完成前不自动重跑，手动可以', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    await merged({ phase: 'P-1' })
    let done = false
    blameNext = async () => {
      if (done || queued.length === 0) return undefined
      done = true
      await board.editTask(queued[0].fixId, 'app', undefined, (t) => {
        if (t.testFix) t.testFix.environment = true
        t.status = 'cancelled'
      })
      return { environment: queued[0].bad }
    }
    const s = await bootWith()
    run = () => FAIL(A)
    await runAll(s)
    expect(existsSync(marker())).toBe(false)
    const before = ran.length
    expect(await s.phaseBlock('P-1')).toContain('环境问题')
    await s.stopped()
    expect(ran).toHaveLength(before)
    run = () => ({})
    await runAll(s)
    expect(await s.phaseBlock('P-1')).toBeUndefined()
  })

  it('有全量测试要跑、资源要让出时，归因立刻让开', async () => {
    let aborted = 0
    blameNext = (signal) => (queued.length === 0 || aborted > 1 ? Promise.resolve(undefined) : new Promise((_resolve, reject) => signal.addEventListener('abort', () => (aborted++, reject(new Error('让开'))), { once: true })))
    const s = await bootWith()
    run = () => FAIL(A)
    await s.runNow()
    await waitFor(async () => expect((await s.view()).followUp).toBe('查失败'))
    const before = ran.length
    await s.runNow()
    await waitFor(() => expect(ran.length).toBeGreaterThan(before))
    await waitFor(async () => expect((await s.view()).followUp).toBe('查失败'))
    busy = '被占用'
    s.yieldResource()
    await s.stopped()
    expect([aborted, s.working]).toEqual([2, false])
  })
})
