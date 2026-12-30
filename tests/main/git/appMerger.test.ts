import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from 'vitest'
import { ARTIFACT_LOCK, realGit, RELEASE_LOCK } from '../../../src/main/artifacts/artifactGit'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { runSetupCommand } from '../../../src/main/git/worktreeSetup'
import { MergeDeferTracker } from '../../../src/main/project/mergeNotice'
import { recordMerged } from '../../../src/main/project/mergeRecord'
import { STRESS_MARKER, StressService } from '../../../src/main/project/stressRuns'
import { APP_MERGE_TICK_MS, AppMerger, REVIEW_RETRY_MS, type AppMergerDeps } from '../../../src/main/review/appMerger'
import { MergeDirectory } from '../../../src/main/review/mergeDir'
import { processesIn } from '../../../src/main/review/leftoverProcess'
import type { DecisionReviewer, DecisionReviewResult } from '../../../src/main/review/decisionReview'
import { retryableError } from '../../../src/main/review/decisionVerdict'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { MergeChecks } from '../../../src/shared/mergeChecks'
import type { Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { copyRepoTemplate } from '../../helpers/repoTemplate'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'
import { both, isRealGroup, it, realOnly } from '../../helpers/realGit'

/** app 自动合并（TK-557）；集成分支故意不叫 develop。 */

vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const MAIN = 'trunk'
const APP = 'flagship'
let tmp: string
let repo: string
let wt: string
let template: string
let data: string
let board: BoardStore
let events: EventLog
let checks: MergeChecks | undefined
let clock: ManualClock
let notices: string[]
let told: string[]
let enabled: boolean
let busy: string | undefined
let reviewCalls: number
let review: DecisionReviewer
let apps: App[]
/** 每次推送时界面能看到的进度预估 */
let pushed: unknown[]

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const main = (): string => git(repo, 'rev-parse', MAIN)
const put = async (dir: string, rel: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), content)
}
/** 在任务分支上提交一个文件（分支不存在就从集成分支建）；一次 fast-import，不检出、不触发钩子。 */
const commitTo = (branch: string, rel: string, content: string): void => {
  const ref = `refs/heads/${branch}`
  const from = existsSync(path.join(repo, '.git', ref)) ? ref : `refs/heads/${MAIN}`
  const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`
  const input = `commit ${ref}\ncommitter test <test@example.invalid> ${Math.floor(Date.now() / 1000)} +0000\n${data(`改 ${rel}`)}from ${from}^0\nM 100644 inline ${rel}\n${data(content)}\n`
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input })
}
/** 集成分支往前走一个提交（检出在 repo 里）。 */
const advance = async (rel: string, content: string): Promise<void> => {
  await put(repo, rel, content)
  git(repo, 'add', rel)
  git(repo, 'commit', '-qm', `主线 ${rel}`)
}
/** 建一个待合并的任务，分支上改一个文件。 */
const reviewTask = async (rel: string, content: string, over: { discussions?: string[]; stressCheck?: true } = {}): Promise<Task> => {
  const t = await board.createTask({ title: `改 ${rel}`, body: '## 背景\n\n说明', priority: 'P1', createdBy: 'user', level: 3, ...over })
  const branch = `task/${t.id}`
  commitTo(branch, rel, content)
  await board.dispatchTask(t.id, 'demo-worker-1')
  await board.claimTask(t.id, 'demo-worker-1', branch)
  await request(t.id)
  return board.getTask(t.id)
}
const request = async (id: string): Promise<void> => {
  await board.updateTask(id, APP, { status: 'review' })
  await events.append({ actor: 'demo-worker-1', kind: 'merge_requested', ref: id, text: `请求合并 ${id}` })
}
const status = async (id: string): Promise<string> => (await board.getTask(id)).status
const results = async (id: string): Promise<number> => (await events.list()).filter((e) => e.kind === 'merge_result' && e.ref === id).length
/** 状态先写、合并事件后写：两样都到了才算。 */
const reaches = (id: string, s: string): Promise<void> =>
  waitFor(async () => {
    expect(await status(id)).toBe(s)
    expect(await results(id)).toBeGreaterThan(0)
  })
const reviewBranches = (): string => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/review/')
/** 合并目录干净、没有临时分支、没有登记的进程。 */
const expectClean = async (): Promise<void> => {
  await waitFor(async () => expect((JSON.parse(await fs.readFile(path.join(data, 'app-merge.json'), 'utf8').catch(() => '{}')) as { run?: unknown }).run).toBeUndefined())
  expect(reviewBranches()).toBe('')
  expect(git(wt, 'status', '--porcelain')).toBe('')
  expect(git(wt, 'branch', '--show-current')).toBe('')
  expect(existsSync(path.join(data, 'app-merge-proc.json'))).toBe(false)
}
const ran = async (): Promise<string[]> => (await fs.readFile(path.join(tmp, 'ran'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
const pidOf = async (): Promise<number> => Number(await waitFor(async () => {
  const s = (await fs.readFile(path.join(tmp, 'pid'), 'utf8')).trim()
  expect(s).not.toBe('')
  return s
}))
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** 记下执行过、把 pid 写出来再一直等到 go 文件出现的命令。 */
const HANG = (): string => `echo hang >> "${tmp}/ran"; echo ${isRealGroup ? '$$' : 'started'} > "${tmp}/pid"; while [ ! -f "${tmp}/go" ]; do sleep 0.05; done`
const LOG = (name: string): string => `echo ${name} >> "${tmp}/ran"`
const release = (): Promise<void> => fs.writeFile(path.join(tmp, 'go'), '')

/** 普通测试里没有真进程：结束命令时直接让假的 bash 停下，也不去查后代进程 */
const inProcess = (): Partial<Parameters<typeof runSetupCommand>[0]> => {
  let child: ChildProcess | undefined
  return {
    sweep: false,
    onSpawn: undefined,
    spawn: (cmd, args, o) => {
      child = spawn(cmd, args, { cwd: o.cwd, stdio: ['ignore', o.stdout, o.stdout] })
      return Object.assign(child, { pid: 0 })
    },
    kill: () => void child?.kill('SIGKILL')
  }
}

interface App {
  merger: AppMerger
  tracker: MergeDeferTracker
  stress: StressService
  /** app 被强制结束：之后什么都不再执行（已启动的进程照样在跑） */
  crash: () => void
  /** 等这次「启动」里还在跑的快进（含收尾清理）结束：重启前旧进程的 git 命令必须已经停下 */
  settle: () => Promise<void>
}

/** 一次「启动」；重启 = 再来一个。 */
async function boot(over: { worktree?: AppMergerDeps['worktree']; timeoutSec?: number; crashAt?: 'landed' | 'committed' } = {}): Promise<App> {
  let dead = false
  const inflight = new Set<Promise<unknown>>()
  const never = new Promise<never>(() => undefined)
  /** 强制结束后调用不再返回，模拟进程没了 */
  const live = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    if (dead) return never
    const r = await fn(...a)
    return dead ? never : r
  }
  const crash = (): void => void (dead = true)
  const g = live(realGit())
  const exists = async (p: string): Promise<boolean> => existsSync(p)
  const b = new Proxy(board, { get: (t, k) => { const v = Reflect.get(t, k) as unknown; return typeof v === 'function' ? live((v as (...a: unknown[]) => Promise<unknown>).bind(t)) : v } })
  const ref: { merger?: AppMerger } = {}
  const tracker = new MergeDeferTracker({
    git: g, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, exists,
    repo: () => ({ path: repo, mainBranch: MAIN }),
    taskStatus: (id) => b.getTask(id).then((t) => t.status),
    notifyReviewer: (_k, t) => void notices.push(`reviewer：${t}`),
    notifyArchitect: (_k, t) => void notices.push(t),
    land: live(async (c) => {
      if (over.crashAt === 'committed') { crash(); return never }
      const landing = landReviewedCommit(repo, MAIN, c, { git: realGit(), exists, now: Date.now })
      inflight.add(landing)
      const r = await landing.finally(() => inflight.delete(landing))
      if (over.crashAt === 'landed') { crash(); return never }
      return r
    }),
    onLanded: async (taskId, l, commit) => void (await recordMerged({ board: b, events }, l.actor, { taskId, mergeCommit: commit, ...(l.note ? { note: l.note } : {}) }))
  })
  tracker.start()
  const stress = new StressService({
    dir: data, board: b, appendEvent: (e) => events.append(e), appActor: APP, now: clock.now,
    gitCommonDir: async () => path.join(repo, '.git'),
    mainHead: async () => main(),
    stressCommands: () => checks?.stress?.commands ?? [],
    resourceBusy: () => busy,
    notifyReviewer: (_k, t) => void notices.push(`reviewer：${t}`),
    app: { active: () => enabled, onPending: () => ref.merger?.kick() }
  })
  const deps: AppMergerDeps = {
    dir: data, board: b, events, git: g, exists, stress,
    repo: () => ({ path: repo, mainBranch: MAIN }),
    worktree: over.worktree ?? (async () => wt),
    mergeChecks: () => checks,
    exec: live((o) => runSetupCommand({ ...o, ...(isRealGroup ? {} : inProcess()), timeoutSec: over.timeoutSec ?? o.timeoutSec, env: { ...process.env, LC_ALL: 'C' }, shellArgs: ['-c'] })),
    review: live((i, s) => { reviewCalls++; return review(i, s) }),
    land: (id, l) => tracker.landOrDefer(id, l),
    dropLanding: (id) => tracker.drop(id),
    landings: () => tracker.landings,
    enabled: () => enabled,
    hold: () => undefined,
    busy: () => busy,
    notifyArchitect: (_k, t) => void notices.push(t),
    notifyUser: async (_id, t) => void told.push(t),
    onChange: () => void pushed.push(ref.merger?.view().current?.progress),
    mainBranchName: async (t) => `task/${t.id}`,
    onSynced: () => undefined,
    onFixLanded: () => undefined,
    appActor: APP, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    log: () => undefined
  }
  const merger = new AppMerger(deps)
  ref.merger = merger
  const app: App = { merger, tracker, stress, crash: () => { crash(); tracker.stop() }, settle: async () => { await Promise.allSettled([...inflight]) } }
  apps.push(app)
  await merger.recover()
  merger.start()
  return app
}

/** 仓库与合并用的 worktree 只建一次，每个用例拷贝一份。 */
beforeAll(async () => {
  template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'app-merge-tpl-')))
  const r = path.join(template, 'repo')
  await fs.mkdir(r)
  git(r, 'init', '-q', '-b', MAIN)
  git(r, 'config', 'user.email', 'test@example.invalid')
  git(r, 'config', 'user.name', 'test')
  await put(r, 'README.md', '# demo\n')
  await put(r, 'src/a.ts', 'export const a = 1\n')
  git(r, 'add', '.')
  git(r, 'commit', '-qm', 'init')
  git(r, 'worktree', 'add', '-q', '--detach', path.join(template, 'wts', 'reviewer'), MAIN)
  await fs.mkdir(path.join(template, 'hooks'))
  await fs.mkdir(path.join(template, 'data'))
})
afterAll(() => fs.rm(template, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'app-merge-')))
  repo = path.join(tmp, 'repo')
  wt = path.join(tmp, 'wts', 'reviewer')
  data = path.join(tmp, 'data')
  await copyRepoTemplate(template, tmp, 'repo', ['wts/reviewer'])
  await fs.appendFile(path.join(repo, '.git/config'), `[core]\n\thooksPath = ${path.join(tmp, 'hooks')}\n`)
  events = new EventLog(data)
  board = new BoardStore(data, events)
  checks = { commands: [LOG('full')], tiers: [{ name: 'docs', when: ['**/*.md'], commands: [LOG('docs')] }] }
  clock = manualClock()
  notices = []
  told = []
  apps = []
  pushed = []
  enabled = true
  busy = undefined
  reviewCalls = 0
  review = async () => ({ verdict: 'ok', opinions: [], usage: [] })
})

afterEach(async () => {
  for (const a of apps) {
    a.merger.stop()
    a.tracker.stop()
  }
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 })
})

const mkDiscussion = async (): Promise<string> => (await board.createDiscussion({ title: '导出格式', body: '用哪种格式？', createdBy: 'user', status: 'discussing' } as Parameters<BoardStore['createDiscussion']>[0])).id

describe('合并与检查', () => {
  both('正常合并：按请求先后逐个处理，按改动选档，提交后快进，不留临时分支', async () => {
    const a = await reviewTask('src/b.ts', 'b\n')
    const b = await reviewTask('docs/x.md', 'x\n')
    await boot()
    await reaches(b.id, 'merged')
    expect(await status(a.id)).toBe('merged')
    expect(await ran()).toEqual(['full', 'docs'])
    const done = await board.getTask(b.id)
    expect(done.mergeCommit).toBe(main())
    expect(git(repo, 'log', '-1', '--format=%s', MAIN)).toMatch(new RegExp(`^Merge branch 'task/${b.id}' into review/${b.id}-`))
    expect(existsSync(path.join(repo, 'docs/x.md'))).toBe(true) // 主工作目录跟着更新
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect([await results(a.id), await results(b.id), reviewCalls]).toEqual([1, 1, 0])
    await expectClean()
  })

  both('合并目录从 reviewer 搬成 merge，搬完照常检查和合并（D-161）', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    const old = wt
    const at = (name: string): string => path.join(tmp, 'wts', name)
    const dir = new MergeDirectory({
      dir: data, wanted: () => true, repo: () => repo, pathOf: async (n) => at(n), git: realGit(), exists: async (p) => existsSync(p),
      inUse: isRealGroup ? processesIn : async () => undefined, ensure: async () => false, setup: async () => undefined, log: () => undefined
    })
    checks = { commands: [isRealGroup ? `pwd >> "${tmp}/ran"` : LOG(at('merge'))] } // 假 shell 没有 pwd
    await boot({ worktree: (create) => (create ? dir.prepare() : dir.locate()) })
    await reaches(t.id, 'merged')
    wt = at('merge')
    expect([existsSync(old), await ran()]).toEqual([false, [wt]])
    await expectClean()
  })

  it('有其他任务在等的先合并：算上间接依赖，结束的不算；一样多按请求先后（D-160）', async () => {
    const a = await reviewTask('src/a.ts', 'a\n')
    const b = await reviewTask('src/b.ts', 'b\n')
    const c = await reviewTask('src/c.ts', 'c\n')
    const d = await reviewTask('src/d.ts', 'd\n')
    const waits = (on: Task): Promise<Task> => board.createTask({ title: `等 ${on.id}`, body: '## 背景\n\n说明', priority: 'P1', createdBy: 'user', level: 3, dependsOn: [on.id] })
    await waits(await waits(d)) // d：直接一个、间接一个
    await waits(c)
    await board.updateTask((await waits(b)).id, 'user', { status: 'cancelled' })
    await boot()
    for (const t of [a, b, c, d]) await reaches(t.id, 'merged')
    const order = (await events.list()).filter((e) => e.kind === 'merge_result').map((e) => e.ref)
    expect(order).toEqual([d.id, c.id, a.id, b.id])
  })

  both('冲突：打回并列出文件，集成分支不动', async () => {
    const t = await reviewTask('src/a.ts', 'export const a = 2\n')
    await advance('src/a.ts', 'export const a = 3\n')
    const before = main()
    await boot()
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection).toMatchObject({ reason: 'conflict', conflicts: ['src/a.ts'] })
    expect([main(), await ran()]).toEqual([before, []])
    await expectClean()
  })

  it('检查失败：重跑一次仍失败就打回，附命令和输出；后面的命令不再执行', async () => {
    checks = { commands: [`${LOG('one')}; echo 具体原因; touch 没有忽略的文件; exit 3`, LOG('two')] }
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot()
    await reaches(t.id, 'rejected')
    const r = (await board.getTask(t.id)).lastRejection
    expect(r).toMatchObject({ reason: 'checks_failed' })
    expect(r?.checkOutput).toContain('具体原因')
    expect(r?.checkOutput).toContain('退出码 3')
    expect(await ran()).toEqual(['one', 'one'])
    expect(notices).toEqual([])
    await expectClean() // 检查留下的文件也清掉
  })

  it('重跑后通过：照常合入，把命令和第一次的输出告诉 Architect', async () => {
    checks = { commands: [`if [ ! -f "${tmp}/once" ]; then touch "${tmp}/once"; echo 偶发原因; exit 1; fi`] }
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot()
    await reaches(t.id, 'merged')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('偶发原因')
    expect(notices[0]).toContain('once')
  })

  realOnly('超时：结束整个进程组，重跑仍超时就打回', async () => {
    checks = { commands: [`sleep 300 & echo $! > "${tmp}/pid"; wait`] }
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot({ timeoutSec: 1 })
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection?.checkOutput).toContain('超过 1 秒')
    const pid = await pidOf()
    await waitFor(() => expect(alive(pid)).toBe(false))
    await expectClean()
  })

  realOnly('app 停下时：检查命令拉起的单独成组子进程也结束（本机看板 TK-575）', async () => {
    const script = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});require('fs').writeFileSync('${tmp}/pid',String(c.pid))`
    checks = { commands: [`"${process.execPath}" -e "${script}"; sleep 300`] }
    await reviewTask('src/b.ts', 'b\n')
    const a = await boot()
    const pid = await pidOf()
    a.merger.stop()
    await waitFor(() => expect(alive(pid)).toBe(false))
    await a.merger.stopped()
  })

  it('检查命令改了受版本管理的文件：不合入', async () => {
    checks = { commands: ['echo 改了 >> README.md'] }
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot()
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection?.note).toContain('README.md')
    await expectClean()
  })

  realOnly('提交钩子拦下：打回并附钩子输出，不绕过', async () => {
    await fs.writeFile(path.join(tmp, 'hooks', 'pre-commit'), '#!/bin/sh\necho 命中敏感词\nexit 1\n', { mode: 0o755 })
    const t = await reviewTask('src/b.ts', 'b\n')
    const before = main()
    await boot()
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection).toMatchObject({ reason: 'other', note: '提交被钩子拦下', checkOutput: expect.stringContaining('命中敏感词') as string })
    expect(main()).toBe(before)
    await expectClean()
  })

  it('任务分支不存在：打回；没有新提交：直接记为已合并', async () => {
    const gone = await reviewTask('src/b.ts', 'b\n')
    git(repo, 'branch', '-D', gone.branch as string)
    const same = await reviewTask('src/c.ts', 'c\n')
    git(repo, 'branch', '-f', same.branch as string, MAIN)
    await boot()
    await reaches(gone.id, 'rejected')
    await reaches(same.id, 'merged')
    expect((await board.getTask(same.id)).reviewNote).toContain('无新提交')
    expect(await ran()).toEqual([])
  })
})

describe('作废', () => {
  both('集成分支前进：重新合并并验证后才合入', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot()
    await pidOf()
    await advance('src/new.ts', 'new\n')
    await release()
    await reaches(t.id, 'merged')
    expect(await ran()).toEqual(['hang', 'hang'])
    expect(existsSync(path.join(repo, 'src/new.ts')) && existsSync(path.join(repo, 'src/b.ts'))).toBe(true)
    expect(await results(t.id)).toBe(1)
    await expectClean()
  })

  it('任务分支有新提交：正在跑的检查立即停下，用新的提交重新验证', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    await boot()
    const pid = await pidOf()
    commitTo(t.branch as string, 'src/c.ts', 'c\n')
    clock.advance(APP_MERGE_TICK_MS)
    await waitFor(() => expect(alive(pid)).toBe(false))
    await release()
    await reaches(t.id, 'merged')
    expect(existsSync(path.join(repo, 'src/c.ts'))).toBe(true)
    expect(await results(t.id)).toBe(1)
  })

  it('任务被取消：停下，不合入，接着处理下一个', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    const next = await reviewTask('src/c.ts', 'c\n')
    const { merger } = await boot()
    const pid = await pidOf()
    await board.updateTask(t.id, 'user', { status: 'cancelled' })
    await merger.taskChanged(t.id)
    await waitFor(() => expect(alive(pid)).toBe(false))
    await release()
    await reaches(next.id, 'merged')
    expect(await status(t.id)).toBe('cancelled')
    expect(existsSync(path.join(repo, 'src/b.ts'))).toBe(false)
    await expectClean()
  })

  it('用户取消合并：任务留在待合并，手动重试后合入', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    const { merger } = await boot()
    await pidOf()
    expect(merger.view().current).toMatchObject({ kind: 'merge', taskId: t.id, step: '检查 1/1' })
    merger.cancel(t.id)
    await waitFor(() => expect(merger.view()).toMatchObject({ held: [{ taskId: t.id }], queue: [] }))
    await waitFor(() => expect(merger.active).toBeUndefined())
    expect(await status(t.id)).toBe('review')
    merger.kick()
    await expectClean()
    expect(await ran()).toEqual(['hang'])
    await release()
    await merger.retry(t.id)
    await reaches(t.id, 'merged')
    expect((await merger.log())?.text).toContain('[通过]')
  })
})

describe('锁与主工作目录', () => {
  const waits = async (app: App, id: string): Promise<void> => {
    await waitFor(() => expect(app.merger.view().current?.step).toContain('等待合入'))
    await waitFor(async () => expect((await board.getTask(id)).body).toContain('合入暂缓'))
    expect(await status(id)).toBe('review')
  }
  it.each([RELEASE_LOCK, ARTIFACT_LOCK])('有 %s：等它消失后自动合入，不重新验证', async (name) => {
    const lock = path.join(repo, '.git', name)
    await fs.writeFile(lock, '')
    const t = await reviewTask('src/b.ts', 'b\n')
    const app = await boot()
    await waits(app, t.id)
    await fs.rm(lock)
    await app.tracker.tick()
    await reaches(t.id, 'merged')
    expect([await ran(), await results(t.id)]).toEqual([['full'], 1])
    await expectClean()
  })

  it('主工作目录有改动挡住快进：不覆盖它，清理后自动合入', async () => {
    const t = await reviewTask('src/a.ts', 'export const a = 2\n')
    await put(repo, 'src/a.ts', '没提交的改动\n')
    const app = await boot()
    await waits(app, t.id)
    expect(await fs.readFile(path.join(repo, 'src/a.ts'), 'utf8')).toBe('没提交的改动\n')
    git(repo, 'checkout', '--', 'src/a.ts')
    await app.tracker.tick()
    await reaches(t.id, 'merged')
  })

  it('等待合入期间任务分支有新提交：旧的验证作废', async () => {
    const lock = path.join(repo, '.git', RELEASE_LOCK)
    await fs.writeFile(lock, '')
    const t = await reviewTask('src/b.ts', 'b\n')
    const app = await boot()
    await waits(app, t.id)
    commitTo(t.branch as string, 'src/c.ts', 'c\n')
    await fs.rm(lock)
    await app.tracker.tick()
    await reaches(t.id, 'merged')
    expect(await ran()).toEqual(['full', 'full'])
    expect(existsSync(path.join(repo, 'src/c.ts'))).toBe(true)
  })

  it('合并目录有来历不明的改动：不动它，通知用户一次，清理后自动继续', async () => {
    await put(wt, 'README.md', '别人的改动\n')
    const t = await reviewTask('src/b.ts', 'b\n')
    const { merger } = await boot()
    await waitFor(() => expect(told).toHaveLength(1))
    await waitFor(() => expect(merger.working).toBe(false))
    clock.advance(APP_MERGE_TICK_MS)
    await waitFor(() => expect(merger.working).toBe(false))
    expect([told.length, await status(t.id), await fs.readFile(path.join(wt, 'README.md'), 'utf8')]).toEqual([1, 'review', '别人的改动\n'])
    git(wt, 'checkout', '--', 'README.md')
    merger.kick()
    await reaches(t.id, 'merged')
  })

  realOnly('本机被独占：不开始；正在跑的到宽限期停下，之后重新验证', async () => {
    busy = '资源被独占'
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    const { merger } = await boot()
    await waitFor(() => expect(merger.view()).toMatchObject({ queue: [t.id], waiting: '资源被独占' }))
    busy = undefined
    merger.kick()
    const pid = await pidOf()
    busy = '资源被独占'
    merger.yieldResource(false)
    expect(alive(pid)).toBe(true)
    merger.yieldResource(true)
    await waitFor(() => expect(alive(pid)).toBe(false))
    await waitFor(() => expect(merger.working).toBe(false))
    busy = undefined
    await release()
    merger.kick()
    await reaches(t.id, 'merged')
  })
})

describe('退出后恢复', () => {
  realOnly('检查时被强制结束：重启后结束残余进程，重新验证，只合并一次', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    const first = await boot()
    const pid = await pidOf()
    first.crash()
    expect(alive(pid)).toBe(true)
    checks = { commands: [LOG('again')] }
    await boot()
    expect(alive(pid)).toBe(false)
    await reaches(t.id, 'merged')
    expect([await ran(), await results(t.id)]).toEqual([['hang', 'again'], 1])
    await expectClean()
  })

  realOnly('正常退出：正在跑的命令立即结束，重启后重新验证', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    const first = await boot()
    const pid = await pidOf()
    first.merger.stop()
    await waitFor(() => expect(alive(pid)).toBe(false))
    await waitFor(() => expect(first.merger.working).toBe(false))
    expect(await status(t.id)).toBe('review')
    await release()
    await boot()
    await reaches(t.id, 'merged')
    expect(await results(t.id)).toBe(1)
    await expectClean()
  })

  it('合并时（已暂存、未提交）退出：重启后重新验证', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    const rb = `review/${t.id}-20260101000000`
    git(wt, 'switch', '-q', '-c', rb, MAIN)
    git(wt, 'merge', '-q', '--no-ff', '--no-commit', t.branch as string)
    await fs.writeFile(path.join(data, 'app-merge.json'), JSON.stringify({ run: { kind: 'merge', taskId: t.id, reviewBranch: rb }, held: {} }))
    await boot()
    await reaches(t.id, 'merged')
    expect(await results(t.id)).toBe(1)
    await expectClean()
  })

  it('审查时退出：重启后重新审查', async () => {
    const t = await reviewTask('src/b.ts', 'b\n', { discussions: [await mkDiscussion()] })
    review = () => new Promise(() => undefined)
    const first = await boot()
    await waitFor(() => expect(reviewCalls).toBe(1))
    first.crash()
    review = async () => ({ verdict: 'ok', opinions: ['命名可以更清楚'], usage: [] })
    await boot()
    await reaches(t.id, 'merged')
    expect([reviewCalls, await results(t.id), (await board.getTask(t.id)).reviewNote]).toEqual([2, 1, '命名可以更清楚'])
    await expectClean()
  })

  it('提交后、快进前退出：没合入，重启后重新验证', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    const before = main()
    const first = await boot({ crashAt: 'committed' })
    await waitFor(async () => expect(await fs.readFile(path.join(data, 'app-merge.json'), 'utf8')).toContain('"commit"'))
    first.crash()
    expect(main()).toBe(before)
    await boot()
    await reaches(t.id, 'merged')
    expect([await ran(), await results(t.id)]).toEqual([['full', 'full'], 1])
    await expectClean()
  })

  it('快进后、记录前退出：重启后只补记录，不重复合并', async () => {
    const t = await reviewTask('src/b.ts', 'b\n')
    const before = main()
    const old = await boot({ crashAt: 'landed' })
    await waitFor(() => expect(main()).not.toBe(before))
    await old.settle()
    const landed = main()
    expect(await status(t.id)).toBe('review')
    await boot()
    await reaches(t.id, 'merged')
    expect([main(), (await board.getTask(t.id)).mergeCommit, await ran(), await results(t.id)]).toEqual([landed, landed, ['full'], 1])
    await expectClean()
  })
})

describe('审查', () => {
  const verdict = (r: DecisionReviewResult): DecisionReviewer => async () => r
  it('明确违背：打回，附原话和位置；审查看到的正是要合入的内容', async () => {
    const t = await reviewTask('src/b.ts', 'b\n', { discussions: [await mkDiscussion()] })
    let seen = ''
    review = async (i) => {
      seen = git(i.cwd, 'diff', '--name-only', i.base, i.head)
      return { verdict: 'violation', violations: [{ quote: '只要 CSV', origin: 'D-1 用户回复', file: 'src/b.ts', line: 1, explanation: '做成了别的格式' }], opinions: [], usage: [] }
    }
    await boot()
    await reaches(t.id, 'rejected')
    const r = (await board.getTask(t.id)).lastRejection
    expect(r?.reason).toBe('other')
    expect(r?.note).toContain('“只要 CSV”（D-1 用户回复）')
    expect(r?.note).toContain('src/b.ts:1')
    expect(seen).toBe('src/b.ts')
    await expectClean()
  })

  it('网络原因的 403：可重试，第二次成功后合并继续，不停下', async () => {
    const t = await reviewTask('src/b.ts', 'b\n', { discussions: [await mkDiscussion()] })
    const message = "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed"
    review = async () =>
      reviewCalls === 1
        ? { verdict: 'incomplete', reason: message, retryable: retryableError(message), opinions: [], usage: [] }
        : { verdict: 'ok', opinions: [], usage: [] }
    const { merger } = await boot()
    await waitFor(() => expect([reviewCalls, merger.view().current?.step]).toEqual([1, '核对没能完成，等待重试']))
    clock.advance(REVIEW_RETRY_MS[0])
    await reaches(t.id, 'merged')
    expect([reviewCalls, told]).toEqual([2, []])
  })

  it('没能完成：自动重试，次数用完就留在待合并并通知用户，不当作通过', async () => {
    const t = await reviewTask('src/b.ts', 'b\n', { discussions: [await mkDiscussion()] })
    const before = main()
    review = verdict({ verdict: 'incomplete', reason: '额度用完', retryable: true, opinions: [], usage: [] })
    const { merger } = await boot()
    for (const [i, ms] of REVIEW_RETRY_MS.entries()) {
      await waitFor(() => expect([reviewCalls, merger.view().current?.step]).toEqual([i + 1, '核对没能完成，等待重试']))
      clock.advance(ms)
    }
    await waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]).toContain('额度用完')
    expect([await status(t.id), main(), reviewCalls]).toEqual(['review', before, REVIEW_RETRY_MS.length + 1])
    await waitFor(() => expect(merger.view().held).toHaveLength(1))
    review = verdict({ verdict: 'ok', opinions: [], usage: [] })
    await merger.retry(t.id)
    await reaches(t.id, 'merged')
  })

  it('不值得重试的失败：不重试，直接停下', async () => {
    await reviewTask('src/b.ts', 'b\n', { discussions: [await mkDiscussion()] })
    review = verdict({ verdict: 'incomplete', reason: '缺少密钥', retryable: false, opinions: [], usage: [] })
    await boot()
    await waitFor(() => expect(told).toHaveLength(1))
    expect(reviewCalls).toBe(1)
  })

  it('审查期间用户又说了话：用最新的内容重新核对', async () => {
    const d = await mkDiscussion()
    const t = await reviewTask('src/b.ts', 'b\n', { discussions: [d] })
    review = async () => {
      if (reviewCalls === 1) await board.replyDiscussion(d, 'user', '改成只要 CSV')
      return { verdict: 'ok', opinions: [], usage: [] }
    }
    await boot()
    await reaches(t.id, 'merged')
    expect([reviewCalls, await results(t.id)]).toEqual([2, 1])
  })
})

describe('进度历史', () => {
  const history = async (): Promise<string[]> => {
    const raw = JSON.parse(await fs.readFile(path.join(data, 'app-merge-history.json'), 'utf8').catch(() => '{}')) as Record<string, number[]>
    return Object.entries(raw).flatMap(([k, v]) => v.map(() => (JSON.parse(k) as string[]).join(' '))).sort()
  }

  it('合入才记各步骤耗时；取消和打回的不记；历史够了之后给出预估', async () => {
    checks = { commands: [HANG()] }
    const t = await reviewTask('src/b.ts', 'b\n')
    const { merger } = await boot()
    await pidOf()
    merger.cancel(t.id)
    await waitFor(() => expect(merger.active).toBeUndefined())
    expect(await history()).toEqual([])

    checks = { commands: ['exit 1'] }
    const bad = await reviewTask('src/bad.ts', 'bad\n')
    await merger.requested(bad.id)
    await reaches(bad.id, 'rejected')
    expect(await history()).toEqual([])

    checks = { commands: [LOG('full')] }
    for (const [i, f] of ['src/c.ts', 'src/d.ts'].entries()) {
      const x = await reviewTask(f, `${i}\n`)
      await merger.requested(x.id)
      await reaches(x.id, 'merged')
      await waitFor(() => expect(merger.active).toBeUndefined())
    }
    expect(await history()).toEqual(['merge  试合并', 'merge  试合并', `merge  ${LOG('full')}`, `merge  ${LOG('full')}`, 'merge  提交', 'merge  提交'].sort())

    checks = { commands: [LOG('full'), HANG()] }
    await fs.rm(path.join(tmp, 'pid'), { force: true })
    const y = await reviewTask('src/e.ts', 'e\n')
    await merger.requested(y.id)
    await pidOf()
    // 第二条命令没有历史：不给数字
    expect(merger.view().current?.progress).toBeUndefined()
    merger.cancel(y.id)
    await waitFor(() => expect(merger.active).toBeUndefined())
  })

  it('历史文件损坏不影响合并；历史够了推送里带预估', async () => {
    await fs.writeFile(path.join(data, 'app-merge-history.json'), '{坏的')
    const { merger } = await boot()
    for (const [i, f] of ['src/b.ts', 'src/c.ts', 'src/d.ts'].entries()) {
      pushed.length = 0
      const t = await reviewTask(f, `${i}\n`)
      await merger.requested(t.id)
      await reaches(t.id, 'merged')
      await waitFor(() => expect(merger.active).toBeUndefined())
      // 前两次历史不够，不给数字
      expect(pushed.some((p) => p !== undefined)).toBe(i === 2)
    }
  })
})

describe('压力段', () => {
  const marker = (): string => path.join(repo, '.git', STRESS_MARKER)
  /** 一个已合并、等着跑压力段的任务。 */
  const pending = async (app?: App): Promise<Task> => {
    const t = await reviewTask(`src/s${Date.now()}.ts`, 's\n', { stressCheck: true })
    const a = app ?? (await boot())
    await a.merger.requested(t.id)
    await reaches(t.id, 'merged')
    await a.stress.onMerged(t.id)
    return t
  }
  const last = (): App => apps[apps.length - 1]

  it('没有合并排队时补跑；跑的期间发布被拦，通过后放开', async () => {
    checks = { commands: [LOG('light')], stress: { commands: [HANG()] } }
    const t = await pending()
    await pidOf()
    expect(last().merger.view().current).toMatchObject({ kind: 'stress', taskIds: [t.id] })
    expect(await fs.readFile(marker(), 'utf8')).toContain(t.id)
    await release()
    await waitFor(async () => expect((await board.getTask(t.id)).stressPending).toBeUndefined())
    await waitFor(() => expect(existsSync(marker())).toBe(false))
    // 压力段用自己的历史
    await waitFor(async () => expect(await fs.readFile(path.join(data, 'app-merge-history.json'), 'utf8')).toContain('[\\"stress\\"'))
    expect(notices).toEqual([])
    await expectClean()
  })

  it('重跑一次仍失败：建修复任务，写明失败的用例，发布继续被拦', async () => {
    checks = { commands: [LOG('light')], stress: { commands: [`${LOG('stress')}; printf '  1 failed\\n    [ui] › e2e/a.spec.ts:3:1 › 打开设置 ────\\n'; exit 1`] } }
    const t = await pending()
    const fix = await waitFor(async () => {
      const f = (await board.listTasks()).find((x) => x.stressFix)
      expect(f).toBeDefined()
      return f as Task
    })
    expect(fix.stressFix?.failedTests).toEqual(['e2e/a.spec.ts › 打开设置'])
    expect((await ran()).filter((x) => x === 'stress')).toHaveLength(2)
    await waitFor(async () => expect(await fs.readFile(marker(), 'utf8')).toContain(fix.id))
    expect(await status(t.id)).toBe('merged')
  })

  it('来了合并请求就停下让路，不限次数；全部合并完才重跑（D-159）', async () => {
    checks = { commands: [LOG('light')], stress: { commands: [HANG()] } }
    const s = await pending()
    const app = last()
    for (let i = 0; i < 4; i++) {
      await waitFor(async () => expect((await ran()).filter((x) => x === 'hang')).toHaveLength(i + 1))
      const first = await reviewTask(`src/y${i}.ts`, 'y\n')
      const second = await reviewTask(`src/z${i}.ts`, 'z\n')
      await app.merger.requested(first.id)
      await app.merger.requested(second.id)
      await reaches(first.id, 'merged')
      await reaches(second.id, 'merged')
    }
    // 每轮的两个任务都合并完才重跑一次；待跑的任务一直保留
    await waitFor(async () => expect((await ran()).filter((x) => x === 'hang')).toHaveLength(5))
    expect((await board.getTask(s.id)).stressPending).toBeDefined()
    await release()
    await waitFor(async () => expect((await board.getTask(s.id)).stressPending).toBeUndefined())
    expect((await ran()).filter((x) => x === 'hang')).toHaveLength(5)
  })

  realOnly('本机被独占时不跑，要让出时立即停下', async () => {
    checks = { commands: [LOG('light')], stress: { commands: [HANG()] } }
    const t = await pending()
    const { merger } = last()
    const pid = await pidOf()
    busy = '资源被独占'
    merger.yieldResource(false)
    await waitFor(() => expect(alive(pid)).toBe(false))
    await waitFor(() => expect(merger.view()).toMatchObject({ waiting: '资源被独占' }))
    expect((await board.getTask(t.id)).stressPending).toBeDefined()
    expect((await ran()).filter((x) => x === 'hang')).toHaveLength(1)
  })

  realOnly('跑到一半 app 被强制结束：重启后重新跑，不留残余进程', async () => {
    checks = { commands: [LOG('light')], stress: { commands: [HANG()] } }
    const t = await pending()
    const pid = await pidOf()
    last().crash()
    await release()
    await boot()
    await waitFor(async () => expect((await board.getTask(t.id)).stressPending).toBeUndefined())
    expect(alive(pid)).toBe(false)
    await expectClean()
  })
})

it('关掉开关：手上的合并做完，后面的不再处理', async () => {
  checks = { commands: [HANG()] }
  const a = await reviewTask('src/b.ts', 'b\n')
  const b = await reviewTask('src/c.ts', 'c\n')
  const { merger } = await boot()
  await pidOf()
  enabled = false
  const drained = merger.drain()
  expect(merger.active).toBeDefined()
  await release()
  await drained
  expect([await status(a.id), await status(b.id), merger.active]).toEqual(['merged', 'review', undefined])
})
