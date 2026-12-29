import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from 'vitest'
import { assembleAnswer, entryFormKey, mainStepOf, parseDiscussionBody, parseForm } from '@flagship/board-core'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { runSetupCommand } from '../../../src/main/git/worktreeSetup'
import { MergeDeferTracker } from '../../../src/main/project/mergeNotice'
import { recordMerged } from '../../../src/main/project/mergeRecord'
import { STRESS_MARKER, StressService } from '../../../src/main/project/stressRuns'
import { AppMerger } from '../../../src/main/review/appMerger'
import { MainTasks } from '../../../src/main/review/mainTasks'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { MergeChecks } from '../../../src/shared/mergeChecks'
import type { Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { both, isRealGroup, it } from '../../helpers/realGit'
import { copyRepoTemplate } from '../../helpers/repoTemplate'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

/** 主任务与子任务（docs/requirements/subtasks.md）：同步主线、合入主任务分支、验收、确认、合回，以及每一步重启。 */

vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const MAIN = 'trunk'
const APP = 'flagship'
const ARCHITECT = 'demo-architect'
let tmp: string
let repo: string
let wt: string
let template: string
let data: string
let board: BoardStore
let events: EventLog
let checks: MergeChecks
let clock: ManualClock
let notices: string[]
let continued: string[]
let apps: App[]

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const tip = (branch: string): string => git(repo, 'rev-parse', `refs/heads/${branch}`)
const put = async (dir: string, rel: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), content)
}
/** 在分支上提交一个文件，不检出。 */
const commitTo = (branch: string, rel: string, content: string): void => {
  const text = (x: string): string => `data ${Buffer.byteLength(x)}\n${x}\n`
  const input = `commit refs/heads/${branch}\ncommitter test <test@example.invalid> ${Math.floor(Date.now() / 1000)} +0000\n${text(`改 ${rel}`)}from refs/heads/${branch}^0\nM 100644 inline ${rel}\n${text(content)}\n`
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input })
}
/** worker 在自己的 worktree 里把主工作分支合进任务分支，冲突的文件改成 content。 */
const resolveMain = async (branch: string, rel: string, content: string): Promise<void> => {
  const dir = path.join(tmp, 'wts', 'fix')
  git(repo, 'worktree', 'add', '-q', dir, branch)
  expect(() => git(dir, 'merge', '--no-edit', MAIN)).toThrow()
  await put(dir, rel, content)
  git(dir, 'add', rel)
  git(dir, 'commit', '-q', '--no-edit')
  git(repo, 'worktree', 'remove', dir)
}
const advance = async (rel: string, content: string): Promise<void> => {
  await put(repo, rel, content)
  git(repo, 'add', rel)
  git(repo, 'commit', '-qm', `主线 ${rel}`)
}
const show = (branch: string, rel: string): string | undefined => {
  try {
    return git(repo, 'show', `${branch}:${rel}`)
  } catch {
    return undefined
  }
}
const ran = async (): Promise<string[]> => (await fs.readFile(path.join(tmp, 'ran'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
const LOG = (name: string): string => `echo ${name} >> "${tmp}/ran"`

interface App {
  merger: AppMerger
  mains: MainTasks
  tracker: MergeDeferTracker
  crash: () => void
  /** 等这次「启动」里还在跑的快进（含收尾清理）全部结束：真实重启时旧进程已经退出，它的 git 命令不会再跑 */
  settle: () => Promise<void>
}

/** 一次「启动」。crashAt：landed = 快进完还没记录；committed = 验证完还没快进；asked = 建好确认讨论还没记到任务上。 */
async function boot(crashAt?: 'landed' | 'committed' | 'asked'): Promise<App> {
  let dead = false
  const inflight = new Set<Promise<unknown>>()
  const never = new Promise<never>(() => undefined)
  const live = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    if (dead) return never
    const r = await fn(...a)
    return dead ? never : r
  }
  const b = new Proxy(board, {
    get: (t, k) => {
      const v = Reflect.get(t, k) as unknown
      if (typeof v !== 'function') return v
      return live(async (...a: unknown[]) => {
        const r = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a)
        if (k === 'createDiscussion' && crashAt === 'asked') dead = true
        return r
      })
    }
  })
  const g = live(realGit())
  const exists = async (p: string): Promise<boolean> => existsSync(p)
  const ref: { app?: App } = {}
  const tracker = new MergeDeferTracker({
    git: g, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, exists,
    repo: () => ({ path: repo, mainBranch: MAIN }),
    taskStatus: (id) => b.getTask(id).then((t) => t.status),
    notifyReviewer: () => undefined,
    notifyArchitect: (_k, t) => void notices.push(t),
    land: live(async (c, target = MAIN) => {
      if (crashAt === 'committed') { dead = true; return never }
      const landing = landReviewedCommit(repo, target, c, { git: realGit(), exists, now: Date.now })
      inflight.add(landing)
      const r = await landing.finally(() => inflight.delete(landing))
      if (crashAt === 'landed') { dead = true; return never }
      return r
    }),
    onLanded: async (taskId, l, commit) => void (await recordMerged({ board: b, events }, l.actor, { taskId, mergeCommit: commit }))
  })
  tracker.start()
  const stress = new StressService({
    dir: data, board: b, appendEvent: (e) => events.append(e), appActor: APP, now: clock.now,
    gitCommonDir: async () => path.join(repo, '.git'), mainHead: async () => tip(MAIN),
    stressCommands: () => checks.stress?.commands ?? [], resourceBusy: () => undefined, notifyReviewer: () => undefined,
    app: { active: () => true, onPending: () => ref.app?.merger.kick() }
  })
  const merger = new AppMerger({
    dir: data, board: b, events, git: g, exists, stress,
    repo: () => ({ path: repo, mainBranch: MAIN }), worktree: async () => wt, mergeChecks: () => checks,
    exec: live(({ base, ...o }) => runSetupCommand({ ...o, command: o.command.replaceAll('$CHECK_BASE', base ?? MAIN), ...(isRealGroup ? {} : { sweep: false, onSpawn: undefined }), env: { ...process.env, LC_ALL: 'C' }, shellArgs: ['-c'] })),
    review: async () => ({ verdict: 'ok', opinions: [], usage: [] }),
    land: (id, l) => tracker.landOrDefer(id, l), dropLanding: (id) => tracker.drop(id), landings: () => tracker.landings,
    enabled: () => true, hold: () => undefined, busy: () => undefined,
    notifyArchitect: (_k, t) => void notices.push(t), notifyUser: async (_id, t) => void notices.push(t),
    onChange: () => undefined, mainBranchName: async (t) => `main/${t.id}`, onSynced: () => undefined, onFixLanded: (t) => void continued.push(t.id),
    appActor: APP, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => undefined
  })
  const mains = new MainTasks({
    board: b, events, git: g, repo: () => ({ path: repo, mainBranch: MAIN }),
    requestSync: (id) => merger.requestSync(id), syncBlocked: (id) => merger.syncBlocked(id), onConfirmed: () => merger.kick(),
    architect: () => ARCHITECT, notifyArchitect: (_k, t) => void notices.push(t), appActor: APP, now: clock.now, log: (m) => void notices.push(m)
  })
  const app: App = {
    merger, mains, tracker,
    crash: () => { dead = true; tracker.stop() },
    settle: async () => { await Promise.allSettled([...inflight]) }
  }
  ref.app = app
  apps.push(app)
  await merger.recover()
  merger.start()
  return app
}

beforeAll(async () => {
  template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'main-tasks-tpl-')))
  const r = path.join(template, 'repo')
  await fs.mkdir(r)
  git(r, 'init', '-q', '-b', MAIN)
  git(r, 'config', 'user.email', 'test@example.invalid')
  git(r, 'config', 'user.name', 'test')
  await put(r, 'src/a.ts', 'export const a = 1\n')
  git(r, 'add', '.')
  git(r, 'commit', '-qm', 'init')
  git(r, 'worktree', 'add', '-q', '--detach', path.join(template, 'wts', 'reviewer'), MAIN)
  await fs.mkdir(path.join(template, 'data'))
})
afterAll(() => fs.rm(template, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'main-tasks-')))
  repo = path.join(tmp, 'repo')
  wt = path.join(tmp, 'wts', 'reviewer')
  data = path.join(tmp, 'data')
  await copyRepoTemplate(template, tmp, 'repo', ['wts/reviewer'])
  events = new EventLog(data)
  board = new BoardStore(data, events)
  checks = { commands: [LOG('full:$CHECK_BASE')], stress: { commands: [LOG('stress')] }, quick: { commands: [LOG('sync:$CHECK_BASE')] } }
  clock = manualClock()
  notices = []
  continued = []
  apps = []
})
afterEach(async () => {
  for (const a of apps) {
    a.merger.stop()
    a.tracker.stop()
  }
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 })
})

// ---------- 步骤 ----------

const create = (title: string, over: Partial<Parameters<BoardStore['createTask']>[0]> = {}): Promise<Task> => board.createTask({ title, body: '说明', priority: 'P1', createdBy: ARCHITECT, level: 2, ...over })
/** 等门槛放行再派单、认领；返回分支名（子任务从主任务分支切出）。 */
const dispatch = async (app: App, id: string, worker = 'demo-worker-1'): Promise<string> => {
  await waitFor(async () => expect(await app.mains.gate({ id })).toBeUndefined())
  await board.dispatchTask(id, worker)
  const t = await board.getTask(id)
  const branch = t.branch ?? `task/${id}`
  await board.claimTask(id, worker, branch)
  if (t.parentId && !existsSync(path.join(repo, '.git/refs/heads', branch))) git(repo, 'branch', branch, (await board.getTask(t.parentId)).branch as string)
  return branch
}
const request = async (app: App, id: string): Promise<void> => {
  await board.updateTask(id, 'demo-worker-1', { status: 'review' })
  await events.append({ actor: 'demo-worker-1', kind: 'merge_requested', ref: id, text: `请求合并 ${id}` })
  await app.merger.requested(id)
}
const reaches = (id: string, s: string): Promise<void> => waitFor(async () => expect((await board.getTask(id)).status).toBe(s))
const step = async (id: string): Promise<string | undefined> => mainStepOf(await board.getTask(id), await board.listTasks())
const results = async (id: string): Promise<number> => (await events.list()).filter((e) => e.kind === 'merge_result' && e.ref === id).length
const idle = (app: App): Promise<void> => waitFor(() => expect(app.merger.working).toBe(false))
/** 做完一个子任务并合入主任务分支。 */
const finishSub = async (app: App, id: string, rel: string, content = `${rel}\n`): Promise<void> => {
  commitTo(await dispatch(app, id), rel, content)
  await request(app, id)
  await reaches(id, 'merged')
}
/** 建一个主任务和一个已合入的子任务，走到验收人请求合并。 */
const verified = async (app: App, tentative: boolean): Promise<string> => {
  const m = await create('大改动', { tentative })
  await finishSub(app, (await create('子任务', { parentId: m.id })).id, 'src/s1.ts')
  await dispatch(app, m.id, 'demo-worker-2')
  await board.updateTask(m.id, 'demo-worker-2', { note: '验收通过：逐条核对过' })
  await request(app, m.id)
  return m.id
}
const confirmOf = async (id: string): Promise<string> => (await board.getTask(id)).main?.confirm as string
const answer = async (discussion: string, picked: number, note = ''): Promise<void> => {
  const entries = parseDiscussionBody((await board.getDiscussion(discussion)).body)?.entries ?? []
  const i = entries.findLastIndex((e) => parseForm(e.body) !== null)
  const form = parseForm(entries[i]?.body ?? '') ?? []
  await board.replyDiscussion(discussion, 'user', assembleAnswer(entryFormKey(i), form, { decision: { picked: [picked], text: '' }, note: { picked: [], text: note } }, ''), undefined, { answerIfNeedsUser: true })
}

describe('全程', () => {
  both('两个子任务同时开发、先后合入，验收后一次合回：中途主工作分支不变，最后只多一个合并提交', async () => {
    const app = await boot()
    const before = tip(MAIN)
    const m = await create('大改动', { tentative: false })
    const a = await create('子任务一', { parentId: m.id })
    const b = await create('子任务二', { parentId: m.id })
    const ba = await dispatch(app, a.id)
    const bb = await dispatch(app, b.id, 'demo-worker-2')
    const branch = (await board.getTask(m.id)).branch as string
    expect(tip(branch)).toBe(before)
    commitTo(ba, 'src/s1.ts', 's1\n')
    commitTo(bb, 'src/s2.ts', 's2\n')
    await request(app, a.id)
    await request(app, b.id)
    await reaches(a.id, 'merged')
    await reaches(b.id, 'merged')
    expect([show(branch, 'src/s1.ts'), show(branch, 'src/s2.ts')]).toEqual(['s1', 's2'])
    expect(tip(MAIN)).toBe(before)
    expect(await ran()).toEqual([`full:${branch}`, `full:${branch}`])
    expect(await step(m.id)).toBe('verify')

    await dispatch(app, m.id, 'demo-worker-3')
    expect(await step(m.id)).toBe('verifying')
    await request(app, m.id)
    await reaches(m.id, 'merged')
    expect(git(repo, 'rev-parse', `${MAIN}^1`)).toBe(before)
    expect(git(repo, 'rev-parse', `${MAIN}^2`)).toBe(tip(branch))
    expect([show(MAIN, 'src/s1.ts'), show(MAIN, 'src/s2.ts')]).toEqual(['s1', 's2'])
    await idle(app)
    expect((await ran()).at(-1)).toBe(`full:${MAIN}`)
    expect(existsSync(path.join(repo, '.git', STRESS_MARKER))).toBe(false)
    expect(git(repo, 'for-each-ref', 'refs/heads/review/')).toBe('')
  })
})

describe('同步主工作分支', () => {
  it('没有新改动：跳过；有新改动且没有冲突：自动合入并跑同步检查，主工作分支不变', async () => {
    const app = await boot()
    const m = await create('大改动', { tentative: false })
    await finishSub(app, (await create('一', { parentId: m.id })).id, 'src/s1.ts')
    const branch = (await board.getTask(m.id)).branch as string
    const at = tip(branch)
    const b = await create('二', { parentId: m.id })
    expect(await app.mains.gate(b)).toBeUndefined()
    expect(tip(branch)).toBe(at)

    await advance('src/new.ts', 'new\n')
    const main = tip(MAIN)
    expect(await app.mains.gate(b)).toMatchObject({ skip: false, reason: expect.stringContaining('同步') as string })
    await dispatch(app, b.id)
    expect([show(branch, 'src/new.ts'), show(branch, 'src/s1.ts'), tip(MAIN)]).toEqual(['new', 'src/s1.ts', main])
    expect((await ran()).at(-1)).toBe(`sync:${branch}`)
  })

  both('有冲突：交给接手的子任务先解决，别的子任务等着；解决的部分合入后接着开发', async () => {
    const app = await boot()
    const m = await create('大改动', { tentative: false })
    await finishSub(app, (await create('一', { parentId: m.id })).id, 'src/a.ts', 'export const a = 2\n')
    await advance('src/a.ts', 'export const a = 3\n')
    const branch = (await board.getTask(m.id)).branch as string
    const b = await create('二', { parentId: m.id })
    const c = await create('三', { parentId: m.id })
    const bb = await dispatch(app, b.id)
    expect((await board.getTask(b.id)).syncFix).toMatchObject({ main: tip(MAIN), files: ['src/a.ts'] })
    expect(await app.mains.gate(c)).toMatchObject({ skip: true, reason: expect.stringContaining(b.id) as string })

    // 没把主工作分支合进来就请求合并：打回
    commitTo(bb, 'src/b.ts', 'b\n')
    await request(app, b.id)
    await reaches(b.id, 'rejected')
    await board.updateTask(b.id, 'demo-worker-1', { status: 'in_progress' })
    await resolveMain(bb, 'src/a.ts', 'export const a = 23\n')
    await request(app, b.id)
    await reaches(b.id, 'in_progress')
    await waitFor(() => expect(continued).toEqual([b.id])) // 状态先落盘，随后才通知
    const now = await board.getTask(b.id)
    expect([now.syncFix, now.assignee, (await board.getTask(m.id)).main?.sync]).toEqual([undefined, 'demo-worker-1', undefined])
    expect(show(branch, 'src/a.ts')).toBe('export const a = 23')
    expect(await app.mains.gate(c)).toBeUndefined()

    commitTo(bb, 'src/c.ts', 'c\n')
    await request(app, b.id)
    await reaches(b.id, 'merged')
    expect(show(branch, 'src/c.ts')).toBe('c')
  })

  it('检查没过：同样交给接手的 worker，附上输出；验收前没过的由验收人在主任务分支上解决', async () => {
    const app = await boot()
    const m = await create('大改动', { tentative: false })
    await finishSub(app, (await create('一', { parentId: m.id })).id, 'src/s1.ts')
    await advance('src/new.ts', 'new\n')
    checks = { ...checks, quick: { commands: ['echo 类型不对; exit 1'] } }
    await dispatch(app, m.id)
    const t = await board.getTask(m.id)
    expect(t.main?.sync?.output).toContain('类型不对')
    expect(await step(m.id)).toBe('verifying')
  })
})

describe('用户确认', () => {
  it('确认前不合回；选「合回」后才合回', async () => {
    const app = await boot()
    const before = tip(MAIN)
    const id = await verified(app, true)
    await idle(app)
    await app.mains.check()
    expect(await step(id)).toBe('confirm')
    const d = await board.getDiscussion(await confirmOf(id))
    expect(d).toMatchObject({ status: 'needs-user', subscribers: expect.arrayContaining([ARCHITECT]) as string[] })
    expect(d.body).toContain('验收通过：逐条核对过')
    expect(d.body).toContain('src/s1.ts')
    // 任何会话都绕不过：直接改状态、代答、把讨论定论
    await expect(board.updateTask(id, ARCHITECT, { status: 'merged' })).rejects.toThrow('等用户')
    await expect(board.updateTask(id, ARCHITECT, { tentative: false })).rejects.toThrow('只有用户')
    await board.replyDiscussion(d.id, ARCHITECT, assembleAnswer(entryFormKey(0), [], { decision: { picked: [0], text: '' } }, ''), 'settled')
    await app.mains.check()
    app.merger.kick()
    await idle(app)
    expect([tip(MAIN), await step(id), (await board.getDiscussion(d.id)).status]).toEqual([before, 'confirm', 'needs-user'])

    await answer(d.id, 0)
    await app.mains.check()
    await reaches(id, 'merged')
    expect(show(MAIN, 'src/s1.ts')).toBe('src/s1.ts')
    expect((await board.getDiscussion(d.id)).status).toBe('settled')
  })

  it('选「还要改」：退回验收人并告诉 Architect；加子任务后重新验收、重新问', async () => {
    const app = await boot()
    const id = await verified(app, true)
    await app.mains.check()
    const first = await confirmOf(id)
    await answer(first, 1, '按钮再大一点')
    await app.mains.check()
    const t = await board.getTask(id)
    expect([t.status, t.assignee, t.main?.confirm]).toEqual(['rejected', 'demo-worker-2', undefined])
    expect(t.lastRejection?.note).toContain('按钮再大一点')
    expect(notices.join()).toContain('按钮再大一点')
    const withdrawn: string[] = []
    board.onTaskWithdrawn = (x, owner) => void withdrawn.push(`${x} ${owner}`)
    const more = await create('改按钮', { parentId: id })
    expect([(await board.getTask(id)).status, await step(id), withdrawn]).toEqual(['todo', 'subtasks', [`${id} demo-worker-2`]])
    await finishSub(app, more.id, 'src/s2.ts')
    await dispatch(app, id, 'demo-worker-2')
    await request(app, id)
    await app.mains.check()
    expect(await confirmOf(id)).not.toBe(first)
    expect(show(MAIN, 'src/s1.ts')).toBeUndefined()
  })

  it('选「放弃」：主任务取消，分支保留，主工作分支不变', async () => {
    const app = await boot()
    const before = tip(MAIN)
    const id = await verified(app, true)
    await app.mains.check()
    await answer(await confirmOf(id), 2)
    await app.mains.check()
    const t = await board.getTask(id)
    expect([t.status, tip(MAIN), show(t.branch as string, 'src/s1.ts')]).toEqual(['cancelled', before, 'src/s1.ts'])
  })

  it('等确认时用户改回普通：关掉确认讨论，直接合回', async () => {
    const app = await boot()
    const id = await verified(app, true)
    await app.mains.check()
    const d = await confirmOf(id)
    await board.updateTask(id, 'user', { tentative: false })
    await app.mains.check()
    app.merger.kick()
    await reaches(id, 'merged')
    expect((await board.getDiscussion(d)).status).toBe('closed')
  })
})

describe('重启后接着走，不重复合并', () => {
  const restart = async (old: App): Promise<App> => {
    await old.settle()
    old.crash()
    return boot()
  }
  for (const at of ['committed', 'landed'] as const) {
    it(`同步主线：${at === 'landed' ? '快进完' : '验证完还没快进'}时重启`, async () => {
      let app = await boot()
      const m = await create('大改动', { tentative: false })
      await finishSub(app, (await create('一', { parentId: m.id })).id, 'src/s1.ts')
      await idle(app)
      app.crash()
      await advance('src/new.ts', 'new\n')
      const b = await create('二', { parentId: m.id })
      app = await boot(at)
      await app.mains.gate(b)
      const branch = (await board.getTask(m.id)).branch as string
      if (at === 'landed') await waitFor(() => expect(show(branch, 'src/new.ts')).toBe('new'))
      else await waitFor(() => expect(git(repo, 'for-each-ref', 'refs/heads/review/')).not.toBe(''))
      await waitFor(async () => expect(await fs.readFile(path.join(data, 'app-merge.json'), 'utf8')).toContain('"sync"'))
      if (at === 'committed') await waitFor(async () => expect(await ran()).toContain(`sync:${branch}`))
      app = await restart(app)
      await dispatch(app, b.id)
      expect(git(repo, 'rev-list', '--merges', '--count', `${MAIN}..${branch}`)).toBe('2') // 子任务一次、同步一次
    })

    ;(at === 'landed' ? both : it)(`子任务合入：${at === 'landed' ? '快进完' : '验证完还没快进'}时重启`, async () => {
      let app = await boot()
      const m = await create('大改动', { tentative: false })
      const a = await create('一', { parentId: m.id })
      commitTo(await dispatch(app, a.id), 'src/s1.ts', 's1\n')
      await idle(app)
      app.crash()
      app = await boot(at)
      await request(app, a.id)
      await waitFor(async () => expect(await fs.readFile(path.join(data, 'app-merge.json'), 'utf8')).toContain('"commit"'))
      if (at === 'landed') await waitFor(async () => expect(show((await board.getTask(m.id)).branch as string, 'src/s1.ts')).toBe('s1'))
      await restart(app)
      await reaches(a.id, 'merged')
      await waitFor(async () => expect(await results(a.id)).toBe(1))
      expect(git(repo, 'rev-list', '--merges', '--count', `${MAIN}..${(await board.getTask(m.id)).branch as string}`)).toBe('1')
    })
  }

  it('解决冲突的部分已快进、还没记录时重启：任务回到执行中，不会被当成已合并', async () => {
    let app = await boot()
    const m = await create('大改动', { tentative: false })
    await finishSub(app, (await create('一', { parentId: m.id })).id, 'src/a.ts', 'export const a = 2\n')
    await advance('src/a.ts', 'export const a = 3\n')
    const b = await create('二', { parentId: m.id })
    const bb = await dispatch(app, b.id)
    await resolveMain(bb, 'src/a.ts', 'export const a = 23\n')
    await idle(app)
    app.crash()
    app = await boot('landed')
    await request(app, b.id)
    const branch = (await board.getTask(m.id)).branch as string
    await waitFor(() => expect(show(branch, 'src/a.ts')).toBe('export const a = 23'))
    await restart(app)
    await reaches(b.id, 'in_progress')
    await waitFor(() => expect(continued).toEqual([b.id]))
    expect(await results(b.id)).toBe(0)
  })

  it('验收中重启：任务仍归验收人，请求合并后照常合回', async () => {
    let app = await boot()
    const m = await create('大改动', { tentative: false })
    await finishSub(app, (await create('一', { parentId: m.id })).id, 'src/s1.ts')
    await dispatch(app, m.id, 'demo-worker-2')
    await idle(app)
    app = await restart(app)
    expect([await step(m.id), (await board.getTask(m.id)).assignee]).toEqual(['verifying', 'demo-worker-2'])
    await request(app, m.id)
    await reaches(m.id, 'merged')
  })

  it('等确认时重启：不重复提问；答复时 app 没开着，打开后照样处理', async () => {
    let app = await boot('asked')
    const id = await verified(app, true)
    void app.mains.check()
    await waitFor(async () => expect(await board.listDiscussions()).toHaveLength(1))
    expect(await confirmOf(id)).toBeUndefined()
    app = await restart(app)
    await app.mains.check()
    const d = await confirmOf(id)
    expect((await board.listDiscussions()).map((x) => x.id)).toEqual([d])
    app.crash()
    await answer(d, 0)
    app = await boot()
    await app.mains.check()
    await reaches(id, 'merged')
    await waitFor(async () => expect(await results(id)).toBe(1))
  })

  it('合回主工作分支时重启：只合一次', async () => {
    const first = await boot()
    const before = tip(MAIN)
    const id = await verified(first, true)
    await first.mains.check()
    await answer(await confirmOf(id), 0)
    await idle(first)
    first.crash()
    const app = await boot('landed')
    await app.mains.check()
    await waitFor(() => expect(tip(MAIN)).not.toBe(before))
    await restart(app)
    await reaches(id, 'merged')
    await waitFor(async () => expect(await results(id)).toBe(1))
    expect(git(repo, 'rev-parse', `${MAIN}^1`)).toBe(before)
  })
})
