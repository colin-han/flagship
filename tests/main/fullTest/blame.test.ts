import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { BLAME_MAX_RUNS, BlameService, type BlameItem, type FoundMiss } from '../../../src/main/fullTest/blameService'
import { environmentSign } from '../../../src/main/fullTest/findCause'
import { mergedCommit } from '../../../src/main/verify/mergedCommit'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { blockingFixes } from '../../../src/shared/fullTest'
import type { VerifyRecord } from '../../../src/shared/verify'
import type { Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { both, it } from '../../helpers/realGit'
import { copyRepoTemplate } from '../../helpers/repoTemplate'

/** 每个任务加一个文件；测试在某个提交上通不通过，由那个提交里有哪些文件决定。 */

const A = 'tests/a.test.ts'
const T = `${A} > 甲`
const COMMAND = { run: 'test', retry: 'only {files}' }

let template: string
let tmp: string
let repo: string
let data: string
let board: BoardStore
let clock: ManualClock
let good: string
let records: VerifyRecord[]
let misses: FoundMiss[]
let told: string[]
/** 跑过的提交 */
let ran: string[]
let bad: (files: string[], times: number) => boolean
let onRun: (() => void) | undefined
let prepareError: string | undefined
/** 失败时额外打到输出里的内容 */
let noise: (command: string) => string

const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const filesAt = (commit: string): string[] => git('ls-tree', '-r', '--name-only', commit).split('\n')
const put = async (file: string): Promise<void> => {
  await mkdir(dirname(join(repo, file)), { recursive: true })
  await writeFile(join(repo, file), `${file}\n`)
  git('add', file)
  git('commit', '-qm', file)
}
const has = (...names: string[]) => (files: string[]): boolean => names.every((n) => files.includes(`src/${n}.ts`))

interface Made {
  task: Task
  base: string
  head: string
}
/** 从 from 切分支、加一个文件。 */
const work = async (name: string, over: { from?: string; parentId?: string; tentative?: boolean } = {}): Promise<Made> => {
  const { from = 'main', ...rest } = over
  const task = await board.createTask({ title: `加 ${name}`, body: '说明', priority: 'P1', createdBy: 'user', level: 3, ...rest })
  const base = git('rev-parse', from)
  git('switch', '-q', '-c', task.id, from)
  await put(`src/${name}.ts`)
  return { task, base, head: git('rev-parse', 'HEAD') }
}
const land = async (m: Made, into = 'main'): Promise<Made> => {
  git('switch', '-q', into)
  git('merge', '-q', '--no-ff', '--no-edit', m.task.id)
  await board.editTask(m.task.id, 'app', undefined, (t) => void ([t.status, t.mergeCommit] = ['merged', git('rev-parse', 'HEAD')]))
  return m
}
const add = async (name: string): Promise<Made> => land(await work(name))
const verified = (m: Made, ...tests: string[]): void =>
  void records.push({ n: records.length + 1, taskId: m.task.id, base: m.base, head: git('rev-parse', m.task.id), changed: 1, startedAt: '', at: '', outcome: 'passed', tests: tests.map((file) => ({ file, reason: '' })), skipped: [], reference: [], runs: [], stable: [], flaky: [], usage: [], memory: '' })

function service(): BlameService {
  return new BlameService({
    dir: data, board, git: realGit(), repo: () => repo,
    workdir: {
      prepare: async (commit) => {
        if (prepareError !== undefined) throw new Error(prepareError)
        return commit
      },
      clean: async () => undefined
    },
    exec: async ({ command, cwd, logFile }) => {
      ran.push(cwd)
      onRun?.()
      clock.advance(1000)
      const failed = bad(filesAt(cwd), ran.filter((c) => c === cwd).length)
      if (!failed) return { ok: true, logFile }
      await appendFile(logFile, `${noise(command)}\n`)
      if (command.startsWith('only') || command === 'test') await appendFile(logFile, ` FAIL  ${T}\n`)
      return { ok: false, error: '退出码 1', logFile, timedOut: false }
    },
    records: async () => records,
    onMiss: async (m) => void misses.push(m),
    notifyUser: async (t) => void told.push(t),
    appActor: 'flagship', now: clock.now, log: () => undefined
  })
}
const newFix = (tests = [T]): Promise<Task> => board.createTask({ title: '修', body: '说明', priority: 'P0', createdBy: 'flagship', level: 2, testFix: { kind: 'stable', run: 1, tests } })
/** 查一次 main 当前提交上的失败，返回修复任务。 */
async function blame(over: Partial<BlameItem> = {}): Promise<{ fix: Task; result: unknown }> {
  const fix = await newFix()
  const s = service()
  await s.enqueue({ fixId: fix.id, good, bad: git('rev-parse', 'main'), tests: [{ name: T, command: COMMAND, output: '断言失败' }], ...over })
  const result = await s.next(new AbortController().signal)
  return { fix: await board.getTask(fix.id), result }
}

beforeAll(async () => {
  template = await realpath(await mkdtemp(join(tmpdir(), 'blame-tpl-')))
  repo = join(template, 'repo')
  await mkdir(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'test')
  await put(A)
})
afterAll(() => rm(template, { recursive: true, force: true }))
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'blame-')))
  await copyRepoTemplate(template, tmp, 'repo', [])
  repo = join(tmp, 'repo')
  data = join(tmp, 'data')
  await mkdir(data)
  board = new BoardStore(data, new EventLog(data))
  clock = manualClock()
  good = git('rev-parse', 'main')
  ;[records, misses, told, ran] = [[], [], [], []]
  onRun = prepareError = undefined
  noise = () => '断言失败'
})
afterEach(() => rm(tmp, { recursive: true, force: true, maxRetries: 5 }))

describe('归因', () => {
  both('某个任务引起：折半找到它，当时没选这个测试的算漏选', async () => {
    await add('one')
    await add('two')
    const three = await work('three')
    await add('four')
    await land(three)
    await add('five')
    verified(three, 'tests/other.test.ts')
    bad = has('three')
    const { fix } = await blame()
    expect(fix.body).toContain(`${T}：${three.task.id} 引起`)
    expect(fix.body).toContain('算漏选')
    expect(fix.testFix?.kind).toBe('stable')
    expect(misses).toEqual([expect.objectContaining({ taskId: three.task.id, fixId: fix.id, tests: [T], files: [A], output: '断言失败' })])
    expect(told).toEqual([])
  })

  it('当时选了、或没有经过验证的：不算漏选', async () => {
    const one = await add('one')
    bad = has('one')
    expect((await blame()).fix.body).toContain('没有用验证 agent 选测试，不算漏选')
    verified(one, A)
    expect((await blame()).fix.body).toContain('并且通过了，不算漏选')
    expect(misses).toEqual([])
  })

  it('几个任务合在一起才出现：不算漏选', async () => {
    const two = await work('two')
    verified(two)
    const one = await add('one')
    await land(two)
    bad = has('one', 'two')
    const { fix } = await blame()
    expect(fix.body).toContain('合在一起才出现')
    expect(fix.body).toContain(one.task.id)
    expect(misses).toEqual([])
  })

  it('父任务：查到引起的子任务；子任务合在一起才出现的，算父任务漏选', async () => {
    const parent = await board.createTask({ title: '父', body: '说明', priority: 'P1', createdBy: 'user', level: 3, tentative: false })
    git('branch', parent.id, 'main')
    const base = git('rev-parse', 'main')
    const [x, y] = [await work('x', { from: parent.id, parentId: parent.id }), await work('y', { from: parent.id, parentId: parent.id })]
    await land(x, parent.id)
    await land(y, parent.id)
    verified(x)
    verified(y)
    const whole = { task: parent, base, head: git('rev-parse', parent.id) }
    verified(whole)
    await add('one')
    await land(whole)
    bad = has('y')
    expect((await blame()).fix.body).toContain(`${T}：${y.task.id} 引起`)
    bad = has('x', 'y')
    expect((await blame()).fix.body).toContain(`它的子任务 ${y.task.id} 自己`)
    expect(misses.map((m) => m.taskId)).toEqual([y.task.id, parent.id])
  })

  it('偶发：改成 P2 的偶发任务，不再拦住发布', async () => {
    await add('one')
    bad = () => false
    const { fix } = await blame()
    expect([fix.testFix?.kind, fix.priority]).toEqual(['flaky', 'P2'])
    // 上次通过的提交上时好时坏也是
    ran = []
    bad = (_files, times) => times === 1
    expect((await blame()).fix.testFix?.kind).toBe('flaky')
  })

  it('上次通过的提交现在也失败、输出里有环境迹象：取消没人接手的任务，只告诉用户', async () => {
    await add('one')
    bad = () => true
    noise = () => 'Error: ENOSPC: no space left on device'
    const { fix, result } = await blame()
    expect([fix.status, fix.testFix?.environment, ran.length]).toEqual(['cancelled', true, 2])
    expect(result).toEqual({ environment: git('rev-parse', 'main') })
    expect(told).toEqual([expect.stringContaining('环境问题')])
  })

  it('上次通过的提交现在也失败、没有环境迹象：保留修复任务继续拦住发布，通知一次；取消后解除', async () => {
    const one = await add('one')
    verified(one)
    bad = () => true
    const { fix, result } = await blame()
    expect([fix.status, fix.priority, fix.testFix?.kind, fix.testFix?.environment]).toEqual(['todo', 'P0', 'stable', undefined])
    expect(fix.body).toContain('和这段时间的改动无关，可能是测试依赖日期，也可能是环境')
    expect(fix.body).toContain('取消本任务')
    expect([result, misses]).toEqual([{}, []])
    expect(told).toEqual([expect.stringContaining(`取消 ${fix.id}`)])
    expect(blockingFixes(await board.listTasks()).map((t) => t.id)).toEqual([fix.id])
    await board.updateTask(fix.id, 'pm', { status: 'cancelled' })
    expect(blockingFixes(await board.listTasks())).toEqual([])
  })

  it('一次失败里有的有环境迹象、有的没有：按没有处理', async () => {
    await add('one')
    bad = () => true
    noise = (command) => (command === 'lint' ? 'sh: eslint: command not found' : '断言失败')
    const { fix, result } = await blame({
      tests: [
        { name: '命令失败：lint', command: { run: 'lint' }, output: '' },
        { name: T, command: COMMAND, output: '' }
      ]
    })
    expect([fix.status, fix.testFix?.environment, result]).toEqual(['todo', undefined, {}])
    expect(fix.body).toContain('命令失败：lint：环境问题')
    expect(told).toEqual([expect.stringContaining('取消')])
  })

  it('没有要查的失败：不改任务、不通知', async () => {
    const { fix, result } = await blame({ tests: [] })
    expect([result, told, fix.status]).toEqual([{}, [], 'todo'])
    expect(fix.body).not.toContain('app 查了')
    expect(await service().next(new AbortController().signal)).toBeUndefined()
  })

  it('不是任务带来的提交', async () => {
    await add('one')
    git('switch', '-q', 'main')
    await put('src/direct.ts')
    await add('two')
    bad = has('direct')
    expect((await blame()).fix.body).toContain('不是任务带来的提交引起')
  })

  it('输出里的路径不是相对仓库根目录的：照样查，不误判成那时还没有这个测试', async () => {
    const one = await add('one')
    await add('two')
    bad = has('one')
    const name = 'a.test.ts > 甲'
    expect((await blame({ tests: [{ name: '命令失败：x', command: { run: 'x' }, output: '' }, { name, command: { run: 'pkg' }, output: '' }] })).fix.body).toMatch(new RegExp(`a\\.test\\.ts > 甲：(${one.task.id} 引起|没查出来)`))
  })

  it('查不出时写明原因：没通过过、认不出结果、目录用不了', async () => {
    await add('one')
    bad = has('one')
    expect((await blame({ good: undefined })).fix.body).toContain('没查出来。全量测试还没有通过过')
    prepareError = '目录被占用'
    expect((await blame()).fix.body).toContain('没查出来。目录被占用')
    prepareError = undefined
    const other = `tests/a.test.ts > 乙`
    expect((await blame({ tests: [{ name: other, command: { run: 'boom', retry: 'boom {files}' }, output: '' }] })).fix.body).toContain('认不出是哪个测试')
  })

  it('整条命令失败的（如 lint）：按命令的结果查，不算漏选', async () => {
    await add('one')
    const two = await add('two')
    verified(two)
    bad = has('two')
    const { fix } = await blame({ tests: [{ name: '命令失败：lint', command: { run: 'lint' }, output: '' }] })
    expect(fix.body).toContain(`${two.task.id} 引起`)
    expect(misses).toEqual([])
  })
})

describe('环境迹象', () => {
  const signs = [
    'Error: getaddrinfo ENOTFOUND registry.example.invalid',
    'connect ECONNREFUSED 10.0.0.1:443',
    'fatal: Could not resolve host: example.invalid',
    'write failed: No space left on device',
    'sh: eslint: command not found',
    'Error: spawn rg ENOENT',
    "Error: Cannot find module 'left-pad'",
    "Error: Cannot find package '@scope/pkg' imported from /repo/a.mjs",
    "browserType.launch: Executable doesn't exist at /repo/browser"
  ]
  it('认得出网络、磁盘、依赖或命令缺失', () => {
    expect(signs.filter((s) => environmentSign(s) === undefined)).toEqual([])
  })
  it('认不出的、缺的是自己代码里的文件、或同一段输出里还有断言失败：都不算', () => {
    const not = ['断言失败', "Cannot find module './gone'", "Cannot find module '/repo/src/gone'", 'ENOENT: no such file, open "a"', 'connect ECONNREFUSED\nAssertionError: expected 1 to be 2', 'ETIMEDOUT\n    Expected: 1\n    Received: 2']
    expect(not.filter((s) => environmentSign(s) !== undefined)).toEqual([])
  })
})

describe('上限与让路', () => {
  it('次数用完就停下，写没查出来；同一条命令的几个测试共用结果', async () => {
    for (let i = 0; i < 6; i++) await add(`t${i}`)
    bad = has('t3')
    const { fix } = await blame()
    expect(fix.body).toContain('引起')
    const used = ran.length
    expect(used).toBeLessThanOrEqual(7)

    ran = []
    const s = service()
    const many = await newFix()
    await s.enqueue({ fixId: many.id, good, bad: git('rev-parse', 'main'), tests: Array.from({ length: BLAME_MAX_RUNS }, (_, i) => ({ name: `命令失败：c${i}`, command: { run: `c${i}` }, output: '' })) })
    await s.next(new AbortController().signal)
    expect(ran).toHaveLength(BLAME_MAX_RUNS)
    expect((await board.getTask(many.id)).body).toContain(`已经跑了 ${BLAME_MAX_RUNS} 次还没查到`)
  })

  it('被打断后接着查，跑过的不再跑；没有要查的返回 undefined', async () => {
    const one = await add('one')
    await add('two')
    bad = has('one')
    const fix = await newFix()
    const s = service()
    await s.enqueue({ fixId: fix.id, good, bad: git('rev-parse', 'main'), tests: [{ name: T, command: COMMAND, output: '' }] })
    const ctl = new AbortController()
    onRun = () => void (ran.length === 2 && ctl.abort())
    await expect(s.next(ctl.signal)).rejects.toThrow()
    onRun = undefined
    const again = service() // app 重启
    await again.recover(undefined)
    await again.next(new AbortController().signal)
    expect(ran.filter((c) => c === good)).toHaveLength(1 + 1) // 第二次是最后的核对
    expect((await board.getTask(fix.id)).body).toContain(`${one.task.id} 引起`)
    expect(await again.next(new AbortController().signal)).toBeUndefined()
  })
})

it('合出来的提交：有冲突返回 undefined', async () => {
  const g = (args: readonly string[]): ReturnType<ReturnType<typeof realGit>> => realGit()(repo, args)
  const a = await work('one')
  git('switch', '-q', 'main')
  await writeFile(join(repo, 'src-one'), 'x')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src/one.ts'), '不一样\n')
  git('add', 'src/one.ts')
  git('commit', '-qm', '冲突')
  expect(await mergedCommit(g, 'main', a.head, 'x')).toBeUndefined()
})
