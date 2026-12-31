import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { FullTestDir } from '../../../src/main/fullTest/fullTestDir'
import { VERIFY_DIR } from '../../../src/main/git/appDirs'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { runSetupCommand } from '../../../src/main/git/worktreeSetup'
import { APP_MERGE_TICK_MS, AppMerger } from '../../../src/main/review/appMerger'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { SELECT_RETRY_MS, type Verifier } from '../../../src/main/verify/verifier'
import type { SelectInput, SelectResult } from '../../../src/main/verify/testSelector'
import type { MergeChecks } from '../../../src/shared/mergeChecks'
import type { Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { inProcess } from '../../helpers/inProcess'
import { makeParentDirs } from '../../helpers/parentDirs'
import { both, isRealGroup, it } from '../../helpers/realGit'
import { copyRepoTemplate } from '../../helpers/repoTemplate'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeVerifier } from '../../helpers/verifier'
import { waitFor } from '../../helpers/waitFor'

/** 合并前验证（D-163）：和合并器接在一起测；选测试和测试命令用假的。 */

vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const MAIN = 'trunk'
const APP = 'flagship'
const A = 'tests/a.test.ts'
const B = 'tests/b.test.ts'
let template: string
let tmp: string
let repo: string
let data: string
let board: BoardStore
let events: EventLog
let clock: ManualClock
let checks: MergeChecks
let appMerge: boolean
let busy: string | undefined
let told: string[]
let memory: string
/** 执行过的命令（git 除外），前面标明在哪个目录 */
let ran: string[]
let run: (command: string, times: number) => { output?: string; ok?: boolean } | 'hang'
let select: (i: SelectInput, times: number) => SelectResult
let asked: SelectInput[]
let apps: Array<{ merger: AppMerger; verifier: Verifier }>

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const pick = (...files: string[]): SelectResult => ({ ok: true, raw: { tests: [{ files, reason: '改了它' }], skipped: [] }, usage: [] })
const fail = (...files: string[]): { output: string; ok: false } => ({ output: files.map((f) => ` FAIL  ${f} > 用例`).join('\n'), ok: false })
const commitTo = (branch: string, rel: string, content: string, base = MAIN): void => {
  const ref = `refs/heads/${branch}`
  const from = existsSync(path.join(repo, '.git', ref)) ? ref : `refs/heads/${base}`
  const block = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `commit ${ref}\ncommitter test <test@example.invalid> 1800000000 +0000\n${block(`改 ${rel}`)}from ${from}^0\nM 100644 inline ${rel}\n${block(content)}\n` })
}
const advance = async (rel: string, content: string): Promise<void> => {
  await fs.writeFile(path.join(repo, rel), content)
  git(repo, 'add', rel)
  git(repo, 'commit', '-qm', `主线 ${rel}`)
}
const request = async (id: string): Promise<void> => {
  await board.updateTask(id, APP, { status: 'review' })
  await events.append({ actor: 'w1', kind: 'merge_requested', ref: id, text: `请求合并 ${id}` })
}
const reviewTask = async (rel: string, content: string, over: { parent?: string; base?: string } = {}): Promise<Task> => {
  const t = await board.createTask({ title: `改 ${rel}`, body: '## 背景\n\n说明', priority: 'P1', createdBy: 'user', level: 3, ...(over.parent ? { parentId: over.parent } : {}) })
  commitTo(`task/${t.id}`, rel, content, over.base)
  await board.dispatchTask(t.id, 'w1')
  await board.claimTask(t.id, 'w1', `task/${t.id}`)
  await request(t.id)
  return board.getTask(t.id)
}
const reaches = (id: string, s: string): Promise<void> => waitFor(async () => expect((await board.getTask(id)).status).toBe(s))
const idle = (a: { verifier: Verifier }): Promise<void> => waitFor(() => expect(a.verifier.working).toBe(false))
const flakyTasks = async (): Promise<Task[]> => (await board.listTasks()).filter((t) => t.testFix)

async function boot(): Promise<{ merger: AppMerger; verifier: Verifier }> {
  const g = realGit()
  const exists = async (p: string): Promise<boolean> => existsSync(p)
  const repoOf = (): { path: string; mainBranch: string } => ({ path: repo, mainBranch: MAIN })
  const at = (name: string): string => path.join(tmp, 'wts', name)
  const exec: Parameters<typeof makeVerifier>[0]['exec'] = async (o) => {
    if (o.command.startsWith('git ')) return runSetupCommand({ ...o, ...(isRealGroup ? {} : inProcess()), env: { ...process.env, LC_ALL: 'C' }, shellArgs: ['-c'] })
    const what = `${path.basename(o.cwd)}: ${o.command}`
    ran.push(what)
    const r = run(o.command, ran.filter((x) => x === what).length)
    if (r === 'hang') {
      await new Promise<void>((resolve) => o.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { ok: false, error: '被中断', logFile: o.logFile, timedOut: false }
    }
    await fs.appendFile(o.logFile, `${r.output ?? ''}\n`)
    return r.ok === false ? { ok: false, error: '退出码 1', logFile: o.logFile, timedOut: false } : { ok: true, logFile: o.logFile }
  }
  const verifier = makeVerifier({
    dir: data, board, events, git: g, repo: repoOf, exec,
    checks: () => (appMerge && checks.verify?.enabled ? { ...checks, verify: checks.verify } : undefined),
    workdir: new FullTestDir({
      kind: VERIFY_DIR, dir: data, mainBranch: () => MAIN, taken: () => false, path: async () => at('verify'), git: g, exists,
      create: async () => existsSync(at('verify')) || void git(repo, 'worktree', 'add', '-q', '--detach', at('verify'), MAIN),
      setup: async () => undefined
    }),
    select: async (i) => {
      asked.push(i)
      return select(i, asked.length)
    },
    memory: async () => ({ content: memory, version: 'm1' }),
    blocked: () => busy,
    notifyUser: async (_id, t) => void told.push(t),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  })
  const merger = new AppMerger({
    dir: data, board, events, git: g, exists, repo: repoOf, worktree: async () => at('merge'), verifier, exec,
    parents: makeParentDirs({ data, repo, root: path.join(tmp, 'wts'), git: g }),
    mergeChecks: () => checks,
    review: async () => ({ verdict: 'ok', opinions: [], usage: [] }),
    land: (_id, l) => landReviewedCommit(repo, l.target ?? MAIN, l.commit, { git: g, exists, now: Date.now }),
    dropLanding: () => undefined, landings: () => [],
    enabled: () => appMerge, hold: () => undefined, busy: () => busy,
    notifyArchitect: () => undefined, notifyUser: async (_id, t) => void told.push(t),
    onChange: () => undefined, mainBranchName: async (t) => `task/${t.id}`, onSynced: () => undefined, onFixLanded: () => undefined,
    appActor: APP, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => undefined
  })
  const app = { merger, verifier }
  apps.push(app)
  await merger.recover()
  merger.start()
  return app
}

beforeAll(async () => {
  template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'verify-tpl-')))
  const r = path.join(template, 'repo')
  await fs.mkdir(r)
  git(r, 'init', '-q', '-b', MAIN)
  git(r, 'config', 'user.email', 'test@example.invalid')
  git(r, 'config', 'user.name', 'test')
  for (const f of ['src/a.ts', A, B, 'e2e/ui.spec.ts']) {
    await fs.mkdir(path.dirname(path.join(r, f)), { recursive: true })
    await fs.writeFile(path.join(r, f), `${f}\n`)
  }
  git(r, 'add', '.')
  git(r, 'commit', '-qm', 'init')
  git(r, 'worktree', 'add', '-q', '--detach', path.join(template, 'wts', 'merge'), MAIN)
  await fs.mkdir(path.join(template, 'data'))
})
afterAll(() => fs.rm(template, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(async () => {
  memory = '规律'
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'verify-')))
  repo = path.join(tmp, 'repo')
  data = path.join(tmp, 'data')
  await copyRepoTemplate(template, tmp, 'repo', ['wts/merge'])
  events = new EventLog(data)
  board = new BoardStore(data, events)
  clock = manualClock()
  checks = {
    commands: ['full'],
    tiers: [{ name: 'docs', when: ['**/*.md'], commands: ['docs'] }],
    verify: { enabled: true, required: ['lint'], groups: [{ name: '单元', files: ['tests/**'], run: 'unit {files}' }, { name: '界面', files: ['e2e/**'], run: 'ui {files}' }] }
  }
  appMerge = true
  busy = undefined
  ;[told, ran, asked, apps] = [[], [], [], []]
  run = () => ({})
  select = () => pick(A)
})
afterEach(async () => {
  for (const a of apps) a.merger.stop()
  for (const a of apps) await a.merger.stopped()
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 })
})

describe('验证通过', () => {
  both('在自己的目录里跑选中的测试，通过后合并只跑必跑命令；记下选了什么', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    select = () => pick(A, 'e2e/ui.spec.ts')
    const a = await boot()
    await reaches(t.id, 'merged')
    expect(ran).toEqual([`verify: unit '${A}'`, "verify: ui 'e2e/ui.spec.ts'", 'merge: lint'])
    expect(asked[0]).toMatchObject({ memory: '规律', cwd: path.join(tmp, 'wts/verify') })
    expect(git(repo, 'diff', '--name-only', asked[0].base, asked[0].head)).toBe('src/b.ts') // 测的是合入之后的样子
    expect(await a.verifier.records()).toEqual([expect.objectContaining({ taskId: t.id, outcome: 'passed', changed: 1, memory: 'm1', tests: [{ file: A, reason: '改了它' }, { file: 'e2e/ui.spec.ts', reason: '改了它' }], runs: [expect.objectContaining({ group: '单元', ok: true }), expect.objectContaining({ group: '界面' })] })])
    expect((await a.merger.taskVerify(t.id)).last?.outcome).toBe('passed')
    expect((await board.getTask(t.id)).body).toContain('合并前验证通过：选了 2')
    expect(told).toEqual([])
  })

  it('验证后主工作分支前进：不重跑测试；任务分支有新提交：重新验证', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    busy = '资源被独占'
    const a = await boot()
    await a.merger.stopped()
    expect([ran, a.merger.view().verify]).toEqual([[], { queue: [t.id], waiting: '资源被独占' }])
    busy = undefined
    run = (c, n) => (c === 'lint' && n === 1 ? 'hang' : {})
    clock.advance(APP_MERGE_TICK_MS)
    await waitFor(() => expect(ran).toContain('merge: lint'))
    await advance('src/a.ts', 'main\n')
    commitTo(`task/${t.id}`, 'src/c.ts', 'c\n')
    clock.advance(APP_MERGE_TICK_MS)
    await reaches(t.id, 'merged')
    expect(ran.filter((x) => x.startsWith('verify'))).toHaveLength(2)

    const second = await reviewTask('src/d.ts', 'd\n')
    let moved = false
    run = (c) => {
      if (c.startsWith('unit') && !moved) {
        moved = true
        commitTo(MAIN, 'src/main-moved.ts', 'm\n')
        git(repo, 'reset', '--hard', '-q', 'HEAD')
      }
      return {}
    }
    ran = []
    await a.merger.requested(second.id)
    await reaches(second.id, 'merged')
    expect(ran).toEqual([`verify: unit '${A}'`, 'merge: lint'])
  })

  it('同时几个任务：一个一个验证，验证时别的照常合并；只改文档的不验证', async () => {
    const code = await reviewTask('src/b.ts', 'b\n')
    const code2 = await reviewTask('src/c.ts', 'c\n')
    const docs = await reviewTask('x.md', 'x\n')
    run = (c, n) => (c.startsWith('unit') && n === 1 ? 'hang' : {})
    const a = await boot()
    await waitFor(() => expect(a.verifier.current?.command).toContain('unit'))
    expect(a.merger.view().verify).toMatchObject({ current: { taskId: code.id, tests: [{ file: A }] }, queue: [code2.id, docs.id] })
    a.merger.cancel(code.id)
    await reaches(docs.id, 'merged')
    await reaches(code2.id, 'merged')
    expect(ran).toContain('merge: docs')
    // 取消的停在待合并，重试后重新验证
    expect([(await board.getTask(code.id)).status, a.merger.heldReason(code.id)]).toEqual(['review', '你取消了合并前验证'])
    await a.merger.retry(code.id)
    await reaches(code.id, 'merged')
    expect(asked.map((x) => x.taskId)).toEqual([code.id, code2.id, code.id])
  })
})

describe('测试失败', () => {
  it('重跑仍失败：打回给原来的 worker，附输出；同一提交再请求也重新验证，上次失败的没写理由就补上', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    select = () => pick('tests/*')
    run = (c) => (c.includes(B) ? fail(B) : {})
    const a = await boot()
    await reaches(t.id, 'rejected')
    expect(ran).toEqual([`verify: unit '${A}' '${B}'`, `verify: unit '${B}'`])
    const r = await board.getTask(t.id)
    expect(r.lastRejection).toMatchObject({ reason: 'checks_failed', note: expect.stringContaining(`${B} > 用例`) as string })
    expect(r.lastRejection?.checkOutput).toContain('FAIL')
    expect(r.assignee).toBe('w1')
    expect((await events.list()).some((e) => e.kind === 'merge_result' && e.ref === t.id)).toBe(true)
    expect((await a.verifier.records())[0]).toMatchObject({ outcome: 'failed', stable: [`${B} > 用例`] })

    await idle(a)
    ran = []
    run = () => ({})
    select = () => pick(A)
    await request(t.id)
    await a.merger.requested(t.id)
    await reaches(t.id, 'merged')
    expect(asked[1].failedBefore).toEqual([B])
    expect(ran).toEqual([`verify: unit '${A}' '${B}'`, 'merge: lint'])
  })

  it('失败的测试另有任务正在修：照样打回，但记下来，考核不算是它发现的', async () => {
    const fix = await board.createTask({ title: '修', body: 'b', priority: 'P0', createdBy: APP, level: 2, testFix: { kind: 'stable', run: 1, tests: [`${B} > 用例`] } })
    const t = await reviewTask('src/b.ts', 'b\n')
    select = () => pick('tests/*')
    run = (c) => (c.includes(B) ? fail(B) : {})
    const a = await boot()
    await reaches(t.id, 'rejected')
    expect(fix.testFix?.kind).toBe('stable')
    expect((await a.verifier.records())[0]).toMatchObject({ stable: [`${B} > 用例`], known: [`${B} > 用例`] })
  })

  it('重跑后通过：不挡合并，建 P2 任务；没做完时再出现只追加进展', async () => {
    run = (c, n) => (c.startsWith('unit') && n % 2 === 1 ? fail(A) : {})
    const t = await reviewTask('src/b.ts', 'b\n')
    const a = await boot()
    await reaches(t.id, 'merged')
    const [fix] = await flakyTasks()
    expect(fix).toMatchObject({ priority: 'P2', testFix: { kind: 'flaky', tests: [`${A} > 用例`], from: t.id } })
    const second = await reviewTask('src/c.ts', 'c\n')
    await a.merger.requested(second.id)
    await reaches(second.id, 'merged')
    expect(await flakyTasks()).toHaveLength(1)
    expect((await board.getTask(fix.id)).body).toContain(`${second.id} 合并前验证时又偶发失败`)
  })
})

describe('没验证成：改跑完整的合并检查，并告诉用户', () => {
  const cases: Array<[string, () => void, string]> = [
    ['选了不存在的测试', () => (select = () => pick('tests/nope.test.ts')), '选了不存在的测试'],
    ['一个也没选', () => (select = () => ({ ok: true, raw: { tests: [], skipped: [] }, usage: [] })), '一个测试也没有选'],
    ['不能重试的错误', () => (select = () => ({ ok: false, reason: '没有登录', retryable: false, usage: [] })), '没有登录'],
    ['没有可选的测试', () => (checks.verify!.groups = [{ name: '单元', files: ['spec/**'], run: 'unit {files}' }]), '没有找到可选的测试']
  ]
  for (const [name, set, why] of cases) {
    it(name, async () => {
      set()
      const t = await reviewTask('src/b.ts', 'b\n')
      const a = await boot()
      await reaches(t.id, 'merged')
      expect(ran).toEqual(['merge: full'])
      expect(told).toEqual([expect.stringContaining(why)])
      expect((await a.verifier.records())[0]).toMatchObject({ outcome: 'fallback', note: expect.stringContaining(why) as string })
    })
  }

  it('选了 memory 里过时的测试：先告诉它哪些没有了；仍然选了就退回，并提醒更新 memory', async () => {
    memory = '总是要选 `tests/old.test.ts`'
    select = () => pick(A, 'tests/old.test.ts')
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot()
    await reaches(t.id, 'merged')
    expect(asked[0].staleInMemory).toEqual(['tests/old.test.ts'])
    expect(ran).toEqual(['merge: full'])
    expect(told).toEqual([expect.stringMatching(/选了不存在的测试：tests\/old\.test\.ts.*更新/)])
  })

  it('验证环节自己出错：也退回并告诉用户', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    const update = board.updateTask.bind(board)
    const spy = vi.spyOn(board, 'updateTask').mockImplementation(async (id, actor, patch) => {
      if (patch.note?.startsWith('合并前验证通过')) throw new Error('写入失败')
      return update(id, actor, patch)
    })
    await boot()
    await reaches(t.id, 'merged')
    spy.mockRestore()
    expect(ran.at(-1)).toBe('merge: full')
    expect(told).toEqual([expect.stringContaining('合并前验证出错：写入失败')])
  })

  it('连任务都读不到：停在待合并并告诉用户，不会一直重来', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    let broken = 0
    const get = board.getTask.bind(board)
    const a = await (async () => {
      const spy = vi.spyOn(board, 'getTask').mockImplementation(async (id) => {
        if (new Error().stack?.includes('verifier.ts')) {
          broken++
          throw new Error('读取失败')
        }
        return get(id)
      })
      const x = await boot()
      await waitFor(() => expect(told).toHaveLength(1))
      await idle(x)
      spy.mockRestore()
      return x
    })()
    expect(told).toEqual([expect.stringContaining('停在待合并')])
    expect([broken > 0, asked, (await board.getTask(t.id)).status, a.verifier.working]).toEqual([true, [], 'review', false])
  })

  it('网络等问题先重试，用完才退回', async () => {
    select = () => ({ ok: false, reason: '超时', retryable: true, usage: [] })
    const t = await reviewTask('src/b.ts', 'b\n')
    const a = await boot()
    for (const [i, ms] of SELECT_RETRY_MS.entries()) {
      await waitFor(() => expect([asked.length, a.verifier.current?.step]).toEqual([i + 1, '没能选出测试，等待重试']))
      clock.advance(ms)
    }
    await reaches(t.id, 'merged')
    expect([asked.length, ran, told.length]).toEqual([3, ['merge: full'], 1])
  })
})

describe('其他情形', () => {
  it('关闭时不变：不验证，跑完整的合并检查；验证到一半关掉也一样', async () => {
    checks = { ...checks, verify: { ...checks.verify!, enabled: false } }
    const t = await reviewTask('src/b.ts', 'b\n')
    const a = await boot()
    await reaches(t.id, 'merged')
    expect([ran, asked, a.merger.view().verify]).toEqual([['merge: full'], [], undefined])

    checks = { ...checks, verify: { ...checks.verify!, enabled: true } }
    run = (c) => (c.startsWith('unit') ? 'hang' : {})
    const second = await reviewTask('src/c.ts', 'c\n')
    await a.merger.requested(second.id)
    await waitFor(() => expect(a.verifier.current?.command).toContain('unit'))
    checks = { ...checks, verify: { ...checks.verify!, enabled: false } }
    clock.advance(APP_MERGE_TICK_MS)
    await reaches(second.id, 'merged')
    expect(ran.at(-1)).toBe('merge: full')
  })

  it('有冲突：交给合并打回，不启动验证 agent', async () => {
    const t = await reviewTask('src/a.ts', 'task\n')
    await advance('src/a.ts', 'main\n')
    await boot()
    await reaches(t.id, 'rejected')
    expect([(await board.getTask(t.id)).lastRejection?.reason, asked]).toEqual(['conflict', []])
  })

  it('验证时任务被拿走：停下，不留结果', async () => {
    run = (c) => (c.startsWith('unit') ? 'hang' : {})
    const t = await reviewTask('src/b.ts', 'b\n')
    const a = await boot()
    await waitFor(() => expect(a.verifier.current?.command).toContain('unit'))
    await board.updateTask(t.id, 'user', { status: 'cancelled' })
    await a.merger.taskChanged(t.id)
    await idle(a)
    expect([await a.verifier.records(), (await board.getTask(t.id)).status]).toEqual([[], 'cancelled'])
  })

  it('app 重启：没做完的重新验证，已经通过的不重复验证', async () => {
    const [t, done] = [await reviewTask('src/b.ts', 'b\n'), await reviewTask('src/c.ts', 'c\n')]
    run = (c, n) => (c.startsWith('unit') && n === 1 ? 'hang' : c === 'lint' ? 'hang' : {})
    const a = await boot()
    await waitFor(() => expect(a.verifier.current?.command).toContain('unit'))
    a.merger.stop()
    await a.merger.stopped()
    const b = await boot()
    await waitFor(() => expect(ran).toContain('merge: lint'))
    await idle(b)
    await waitFor(async () => expect(await b.verifier.records()).toHaveLength(2))
    b.merger.stop()
    await b.merger.stopped()
    expect(asked.map((x) => x.taskId)).toEqual([t.id, t.id, done.id])
    run = () => ({})
    await boot()
    await reaches(t.id, 'merged')
    await reaches(done.id, 'merged')
    expect(asked).toHaveLength(3)
  })

  it('子任务按父任务的分支验证；父任务合回时按全部改动验证', async () => {
    const main = await board.createTask({ title: '大改', body: '## 背景\n\n说明', priority: 'P1', createdBy: 'user', level: 1, tentative: false })
    const branch = `task/${main.id}`
    commitTo(branch, 'src/m1.ts', '1\n')
    await board.editTask(main.id, APP, '分支', (x) => void (x.branch = branch))
    const sub = await reviewTask('src/m2.ts', '2\n', { parent: main.id, base: branch })
    await boot()
    await reaches(sub.id, 'merged')
    expect(git(repo, 'diff', '--name-only', asked[0].base, asked[0].head)).toBe('src/m2.ts')

    await board.editTask(main.id, APP, '验收', (x) => void (x.status = 'review'))
    await apps[0].merger.requested(main.id)
    await reaches(main.id, 'merged')
    expect(git(repo, 'diff', '--name-only', asked[1].base, asked[1].head).split('\n')).toEqual(['src/m1.ts', 'src/m2.ts'])
    expect(ran.filter((x) => x === 'merge: lint')).toHaveLength(2)
  })
})
