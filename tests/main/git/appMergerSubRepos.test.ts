import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from 'vitest'
import { ARTIFACT_LOCK, realGit } from '../../../src/main/artifacts/artifactGit'
import { DirGate } from '../../../src/main/git/dirGate'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { runSetupCommand } from '../../../src/main/git/worktreeSetup'
import { MergeDeferTracker } from '../../../src/main/project/mergeNotice'
import { recordMerged } from '../../../src/main/project/mergeRecord'
import { SubRepoRegistry } from '../../../src/main/project/subRepoRegistry'
import { SubRepoService } from '../../../src/main/project/subRepoService'
import { AppMerger } from '../../../src/main/review/appMerger'
import type { DecisionReviewInput, DecisionReviewer } from '../../../src/main/review/decisionReview'
import { MergeSubRepos } from '../../../src/main/review/mergeSubRepos'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { switchOn } from '../../../src/shared/roleSwitches'
import type { SubRepoConfig } from '../../../src/shared/subRepos'
import type { ProjectConfig, SessionConfig, Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { inProcess } from '../../helpers/inProcess'
import { makeParentDirs } from '../../helpers/parentDirs'
import { both, isRealGroup, it } from '../../helpers/realGit'
import { copyRepoTemplate } from '../../helpers/repoTemplate'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeVerifier } from '../../helpers/verifier'
import { waitFor } from '../../helpers/waitFor'

/**
 * app 合并多仓库项目的任务（docs/requirements/multi-repo.md §3）。主仓库 repo 检出工作分支 trunk；
 * 子仓库 libs/web 有本地工作分支，libs/api 还没有（起点是 origin/main）。
 */
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const MAIN = 'trunk'
const APP = 'flagship'
const WEB = 'libs/web'
const API = 'libs/api'
type Where = '.' | typeof WEB | typeof API
const ALL: readonly Where[] = ['.', WEB, API]

let tmp: string
let template: string
let repo: string
let wt: string
let data: string
let board: BoardStore
let events: EventLog
let clock: ManualClock
let cfg: ProjectConfig
let told: string[]
let blocked: Record<string, string>
let busy: string | undefined
let review: DecisionReviewer
let apps: App[]

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const at = (w: Where): string => path.join(repo, w)
const tip = (w: Where, branch = MAIN): string => {
  try {
    return git(at(w), 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)
  } catch {
    return ''
  }
}
/** 三个仓库的工作分支现在停在哪 */
const tips = (): string[] => ALL.map((w) => tip(w))
const has = (w: Where, file: string): boolean => {
  try {
    git(at(w), 'cat-file', '-e', `refs/heads/${MAIN}:${file}`)
    return true
  } catch {
    return false
  }
}
/** 在某个仓库的分支上提交一个文件，不检出；分支不存在就从起点建 */
const commitTo = (w: Where, branch: string, rel: string, content: string): void => {
  const ref = `refs/heads/${branch}`
  const from = tip(w, branch) !== '' ? ref : w === API && tip(API) === '' ? 'refs/remotes/origin/main' : `refs/heads/${MAIN}`
  const text = (s: string): string => `data ${Buffer.byteLength(s)}\n${s}\n`
  const input = `commit ${ref}\ncommitter test <test@example.invalid> ${Math.floor(Date.now() / 1000)} +0000\n${text(`改 ${rel}`)}from ${from}^0\nM 100644 inline ${rel}\n${text(content)}\n`
  execFileSync('git', ['fast-import', '--quiet'], { cwd: at(w), input })
}
/** 建一个待合并的任务，在这些仓库里各改一个文件 */
const reviewTask = async (edits: Partial<Record<Where, [string, string]>>, over: { discussions?: string[] } = {}): Promise<Task> => {
  const t = await board.createTask({ title: '改几个仓库', body: '## 背景\n\n说明', priority: 'P1', createdBy: 'user', level: 3, ...over })
  const branch = `task/${t.id}`
  // 只改子仓库时，主仓库也有任务分支，但没有提交
  if (!edits['.']) git(repo, 'branch', branch, MAIN)
  for (const w of ALL) {
    const e = edits[w]
    if (e) commitTo(w, branch, e[0], e[1])
  }
  await board.dispatchTask(t.id, 'demo-worker-1')
  await board.claimTask(t.id, 'demo-worker-1', branch)
  await board.updateTask(t.id, APP, { status: 'review' })
  await events.append({ actor: 'demo-worker-1', kind: 'merge_requested', ref: t.id, text: `请求合并 ${t.id}` })
  return board.getTask(t.id)
}
const everywhere = (): Promise<Task> => reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'], [API]: ['p.txt', 'p\n'] })
const status = async (id: string): Promise<string> => (await board.getTask(id)).status
const reaches = (id: string, s: string): Promise<void> =>
  waitFor(async () => {
    expect(await status(id)).toBe(s)
    expect((await events.list()).some((e) => e.kind === 'merge_result' && e.ref === id)).toBe(true)
  })
const ran = async (): Promise<string[]> => (await fs.readFile(path.join(tmp, 'ran'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
const log = (name: string): string => `echo ${name} >> "${tmp}/ran"`
const setSub = (p: string, change: Partial<SubRepoConfig>): void => void (cfg = { ...cfg, subRepos: (cfg.subRepos ?? []).map((r) => (r.path === p ? { ...r, ...change } : r)) })
const without = (p: string): void => void (cfg = { ...cfg, subRepos: (cfg.subRepos ?? []).map((r) => (r.path === p ? { path: r.path } : r)) })
/** 合并目录里每个仓库都干净、没有停在分支上，合并临时分支都删了 */
const expectClean = async (): Promise<void> => {
  await waitFor(async () => expect((JSON.parse(await fs.readFile(path.join(data, 'app-merge.json'), 'utf8').catch(() => '{}')) as { run?: unknown }).run).toBeUndefined())
  for (const w of ALL) {
    expect(git(at(w), 'for-each-ref', '--format=%(refname)', 'refs/heads/review/')).toBe('')
    const dir = path.join(wt, w)
    if (existsSync(dir)) expect([w, git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current')]).toEqual([w, '', ''])
  }
}

interface App {
  merger: AppMerger
  tracker: MergeDeferTracker
  crash: () => void
  settle: () => Promise<void>
  /** 到了 crashAfter 指定的时间点 */
  reached: Promise<void>
}

/** 会移动工作分支的 git 命令 */
const moves = (args: readonly string[]): boolean => (args[0] === 'update-ref' && args[1] === `refs/heads/${MAIN}`) || (args[0] === 'merge' && args[1] === '--ff-only')

/** 一次「启动」。crashAfter：合入时做完第几次移动就被强制结束（0 = 一个都没动）；'landed' = 全部合入、还没记录。 */
async function boot(over: { crashAfter?: number | 'landed' } = {}): Promise<App> {
  let dead = false
  let moved = 0
  const inflight = new Set<Promise<unknown>>()
  const never = new Promise<never>(() => undefined)
  const live = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    if (dead) return never
    const r = await fn(...a)
    return dead ? never : r
  }
  let arrive = (): void => undefined
  const reached = new Promise<void>((resolve) => (arrive = resolve))
  const crash = (): void => {
    dead = true
    arrive()
  }
  const g = live(realGit())
  /** 合入用的：到了指定的时间点就停住 */
  const landGit: typeof g = async (cwd, args) => {
    if (dead) return never
    if (moves(args) && moved === over.crashAfter) { crash(); return never }
    const running = g(cwd, args)
    inflight.add(running)
    const r = await running.finally(() => inflight.delete(running))
    if (moves(args)) moved++
    return r
  }
  const exists = async (p: string): Promise<boolean> => existsSync(p)
  const b = new Proxy(board, { get: (t, k) => { const v = Reflect.get(t, k) as unknown; return typeof v === 'function' ? live((v as (...a: unknown[]) => Promise<unknown>).bind(t)) : v } })
  const svc = service(g)
  const tracker = new MergeDeferTracker({
    git: g, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, exists,
    repo: () => ({ path: repo, mainBranch: MAIN }),
    taskStatus: (id) => b.getTask(id).then((t) => t.status),
    notifyReviewer: () => undefined,
    notifyArchitect: () => undefined,
    gate: async (id) => svc.gate(await b.getTask(id)),
    land: async (c, target, group) => {
      const r = await landReviewedCommit(repo, target ?? MAIN, c, { git: landGit, exists, now: Date.now }, group)
      if (over.crashAfter === 'landed') { crash(); return never }
      return r
    },
    onLanded: async (taskId, l, commit) => void (await recordMerged({ board: b, events }, l.actor, { taskId, mergeCommit: commit }))
  })
  tracker.start()
  const merger = new AppMerger({
    dir: data, board: b, events, git: landGit, exists,
    repo: () => ({ path: repo, mainBranch: MAIN }),
    worktree: async () => wt,
    parents: makeParentDirs({ data, repo, root: path.join(tmp, 'wts'), git: g }),
    subRepos: new MergeSubRepos({ git: g, cfg: () => cfg, places: () => svc.places(), blocked: async (p) => blocked[p], fill: live((d) => svc.fillMergeDir(d)), clonesWith: (t, branch) => svc.clonesWith(t, branch) }),
    verifier: makeVerifier({ dir: data, board: b, events, git: g, repo: () => ({ path: repo, mainBranch: MAIN }), exec: async () => { throw new Error('不该验证') } }),
    mergeChecks: () => cfg.mergeChecks,
    exec: live(({ root, base, ...o }) => {
      void base
      return runSetupCommand({ ...o, ...(isRealGroup ? {} : inProcess()), env: { ...process.env, LC_ALL: 'C', ROOT: root ?? o.cwd }, shellArgs: ['-c'] })
    }),
    review: live((i, s) => review(i, s)),
    land: (id, l) => tracker.landOrDefer(id, l),
    dropLanding: (id) => tracker.drop(id),
    landings: () => tracker.landings,
    enabled: () => switchOn(cfg, 'appMerge'),
    hold: () => undefined,
    busy: () => busy,
    notifyArchitect: () => undefined,
    notifyUser: async (_id, t) => void told.push(t),
    onChange: () => undefined,
    mainBranchName: async (t) => `task/${t.id}`,
    onSynced: () => undefined,
    onFixLanded: () => undefined,
    appActor: APP, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    log: () => undefined
  })
  const app: App = { merger, tracker, crash: () => { crash(); tracker.stop() }, settle: async () => { await Promise.allSettled([...inflight]) }, reached }
  apps.push(app)
  await merger.recover()
  merger.start()
  return app
}

const service = (g: ReturnType<typeof realGit>): SubRepoService =>
  new SubRepoService({
    cfg: () => cfg, dir: data, git: g, gate: new DirGate(), lock: (fn) => fn(), appActor: APP, appendEvent: async () => undefined,
    mainDir: async () => repo,
    mergeDir: async () => wt,
    sessionDir: async (s) => path.join(tmp, 'wts', s.role),
    sessionOf: (name) => cfg.sessions.find((s) => `demo-${s.role}` === name)
  })

const worker = { role: 'worker-1', model: 'm', modelProvider: 'claude-official', cwd: 'worktree' } as SessionConfig

beforeAll(async () => {
  template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'app-merge-sub-tpl-')))
  const init = async (dir: string, branch: string, files: Record<string, string>): Promise<void> => {
    await fs.mkdir(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', branch)
    git(dir, 'config', 'user.email', 'test@example.invalid')
    git(dir, 'config', 'user.name', 'test')
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(dir, f), text)
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'init')
  }
  const r = path.join(template, 'repo')
  await init(r, MAIN, { '.gitignore': 'libs/\n', 'a.txt': '1\n' })
  await init(path.join(r, WEB), MAIN, { 'a.txt': '1\n' })
  git(path.join(r, WEB), 'switch', '-q', '-c', 'other')
  await init(path.join(r, API), 'main', { 'a.txt': '1\n' })
  const api = path.join(r, API)
  git(api, 'update-ref', 'refs/remotes/origin/main', 'main')
  git(api, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  git(r, 'worktree', 'add', '-q', '--detach', path.join(template, 'wts', 'merge'), MAIN)
  await fs.mkdir(path.join(template, 'data'))
})
afterAll(() => fs.rm(template, { recursive: true, force: true, maxRetries: 5 }))

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'app-merge-sub-')))
  repo = path.join(tmp, 'repo')
  wt = path.join(tmp, 'wts', 'merge')
  data = path.join(tmp, 'data')
  await copyRepoTemplate(template, tmp, 'repo', ['wts/merge'])
  events = new EventLog(data)
  board = new BoardStore(data, events)
  clock = manualClock()
  cfg = {
    slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: MAIN, goal: '', worktreeRoot: path.join(tmp, 'wts'), sessions: [worker],
    mergeChecks: { commands: [log('main')] },
    subRepos: [{ path: API, checks: [log('api')] }, { path: WEB, checks: [log('web')] }]
  } as unknown as ProjectConfig
  told = []
  blocked = {}
  busy = undefined
  apps = []
  review = async () => ({ verdict: 'ok', opinions: [], usage: [] })
})
afterEach(async () => {
  for (const a of apps) {
    a.merger.stop()
    a.tracker.stop()
  }
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 })
})

describe('各种组合', () => {
  both('主仓库和两个子仓库都改：各跑各的检查，一起合入；没有工作分支的这时建出来', async () => {
    const t = await everywhere()
    const before = tips()
    await boot()
    await reaches(t.id, 'merged')
    expect([has('.', 'm.txt'), has(WEB, 'w.txt'), has(API, 'p.txt')]).toEqual([true, true, true])
    expect(before[2]).toBe('')
    expect((await ran()).sort()).toEqual(['api', 'main', 'web'])
    const done = await board.getTask(t.id)
    expect(done.mergeCommit).toBe(tip('.'))
    expect(done.subRepoChanges?.map((c) => [c.path, c.branch, c.commit])).toEqual([[API, MAIN, tip(API, `task/${t.id}`)], [WEB, MAIN, tip(WEB, `task/${t.id}`)]])
    // 都是合并提交
    for (const w of ALL) expect(git(at(w), 'log', '-n1', '--format=%P', MAIN).split(' ')).toHaveLength(2)
    expect(existsSync(path.join(repo, 'm.txt'))).toBe(true)
    expect(git(at(WEB), 'branch', '--show-current')).toBe('other') // 仓库目录归用户，不切它检出的分支
    await expectClean()
  })

  it('只改主仓库：子仓库不动、不跑它们的检查，没设置检查命令也不挡', async () => {
    without(WEB)
    const t = await reviewTask({ '.': ['m.txt', 'm\n'] })
    const [, web, api] = tips()
    await boot()
    await reaches(t.id, 'merged')
    expect(tips()).toEqual([(await board.getTask(t.id)).mergeCommit, web, api])
    expect(await ran()).toEqual(['main'])
    await expectClean()
  })

  it('只改子仓库：不跑主仓库的检查，主仓库没设置检查命令也不挡，主仓库不动，照样标「已合并」', async () => {
    delete cfg.mergeChecks
    const t = await reviewTask({ [WEB]: ['w.txt', 'w\n'] })
    const [main, , api] = tips()
    await boot()
    await reaches(t.id, 'merged')
    expect([tip('.'), has(WEB, 'w.txt'), tip(API)]).toEqual([main, true, api])
    expect([await ran(), (await board.getTask(t.id)).mergeCommit]).toEqual([['web'], main])
    await expectClean()
  })

  it('检查时合并目录里是合在一起的代码；没改的子仓库停在起点', async () => {
    cfg = { ...cfg, mergeChecks: { commands: [`test -f m.txt && test -f ${WEB}/w.txt && test -f ${API}/a.txt && ${log('齐')}`] } }
    setSub(WEB, { checks: 'none' })
    const t = await reviewTask({ '.': ['m.txt', '主\n'], [WEB]: ['w.txt', '子\n'] })
    await boot()
    await reaches(t.id, 'merged')
    expect(await ran()).toEqual(['齐'])
  })

  both('变基合入：没有合并提交，工作分支接在原来的后面，任务分支不动', async () => {
    setSub(WEB, { landing: 'rebase' })
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'] })
    commitTo(WEB, `task/${t.id}`, 'w2.txt', 'w2\n')
    const mine = tip(WEB, `task/${t.id}`)
    commitTo(WEB, MAIN, 'other.txt', 'o\n')
    const before = tip(WEB)
    await boot()
    await reaches(t.id, 'merged')
    expect(git(at(WEB), 'log', '--format=%s', `${before}..${MAIN}`).split('\n')).toEqual(['改 w2.txt', '改 w.txt'])
    expect(git(at(WEB), 'rev-parse', `${MAIN}~2`)).toBe(before)
    expect([has(WEB, 'other.txt'), has(WEB, 'w2.txt'), tip(WEB, `task/${t.id}`)]).toEqual([true, true, mine])
    await expectClean()
  })

  it('变基后没有新内容的，当作没改', async () => {
    setSub(WEB, { landing: 'rebase' })
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', '一样\n'] })
    commitTo(WEB, MAIN, 'w.txt', '一样\n')
    const before = tip(WEB)
    await boot()
    await reaches(t.id, 'merged')
    expect([tip(WEB), await ran()]).toEqual([before, ['main']])
    await expectClean()
  })

  it('请求合并之后任务分支又有提交：以现在的为准，记录跟着更新', async () => {
    const t = await reviewTask({ [WEB]: ['w.txt', 'w\n'] })
    await board.editTask(t.id, APP, undefined, (x) => void (x.subRepoChanges = [{ path: WEB, branch: MAIN, commit: tip(WEB, `task/${t.id}`) }]))
    commitTo(WEB, `task/${t.id}`, 'w2.txt', 'w2\n')
    commitTo(API, `task/${t.id}`, 'p.txt', 'p\n')
    await boot()
    await reaches(t.id, 'merged')
    expect([has(WEB, 'w2.txt'), has(API, 'p.txt')]).toEqual([true, true])
    expect((await board.getTask(t.id)).subRepoChanges?.map((c) => c.path)).toEqual([API, WEB])
  })

  it('升级前就打开「app 自动合并」、没登记子仓库的项目：转换后自动带上，任务的主仓库和子仓库一起合入', async () => {
    cfg = { ...cfg, appMerge: true }
    delete cfg.subRepos
    const listed = (): string[] | undefined => cfg.subRepos?.map((r) => r.path)
    const t = await everywhere() // 请求合并时还没有子仓库列表，任务上没有记录
    expect(t.subRepoChanges).toBeUndefined()
    const g = realGit()
    const list = new SubRepoRegistry({
      git: g, net: g, cfg: () => cfg, dir: data,
      save: async (edit) => void (cfg = { ...cfg, subRepos: edit(cfg.subRepos ?? []) }),
      tasks: () => board.listTasks(), dirs: async () => [], checkDirs: async () => [], sync: async () => undefined,
      takenOver: async () => void told.push('切换'), appendEvent: async () => undefined, appActor: APP
    })
    await list.open()
    expect([listed(), told]).toEqual([[API, WEB], []]) // 本来就由 app 合并，不用再切换
    const before = tips()
    const app = await boot()
    // 新带上的还没有检查命令：等着，不会只合主仓库
    await waitFor(() => expect(app.merger.view().held).toMatchObject([{ taskId: t.id, auto: true }]))
    expect([await status(t.id), tips()]).toEqual(['review', before])
    setSub(WEB, { checks: 'none' })
    setSub(API, { checks: 'none' })
    app.merger.kick()
    await reaches(t.id, 'merged')
    expect([has('.', 'm.txt'), has(WEB, 'w.txt'), has(API, 'p.txt')]).toEqual([true, true, true])
  })
})

describe('等设置', () => {
  it('缺检查命令：写明是哪个仓库，只提示一次，设置好后自动继续', async () => {
    without(WEB)
    delete cfg.mergeChecks
    const t = await everywhere()
    const before = tips()
    const { merger } = await boot()
    await waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]).toContain(`主仓库、子仓库 ${WEB} 还没设置检查命令`)
    merger.kick()
    clock.advance(60_000)
    await waitFor(() => expect(merger.view().held).toMatchObject([{ taskId: t.id, auto: true, reason: expect.stringContaining(WEB) as string }]))
    expect([told.length, tips(), await ran(), await status(t.id)]).toEqual([1, before, [], 'review'])
    expect((await board.getTask(t.id)).body).toContain('还没设置检查命令')

    cfg = { ...cfg, mergeChecks: { commands: [log('main')] } }
    setSub(WEB, { checks: 'none' })
    merger.kick()
    await reaches(t.id, 'merged')
    expect((await ran()).sort()).toEqual(['api', 'main'])
    expect(merger.view().held).toEqual([])
  })

  it('等着的任务不挡别的任务', async () => {
    without(WEB)
    const a = await reviewTask({ [WEB]: ['w.txt', 'w\n'] })
    const b = await reviewTask({ [API]: ['p.txt', 'p\n'] })
    await boot()
    await reaches(b.id, 'merged')
    expect([await status(a.id), has(API, 'p.txt')]).toEqual(['review', true])
  })

  it('子仓库的工作分支有问题：改了它的等着，处理好后自动继续', async () => {
    blocked[WEB] = '两边各有新提交'
    const t = await everywhere()
    const before = tips()
    const { merger } = await boot()
    await waitFor(() => expect(told[0]).toContain('两边各有新提交'))
    expect(tips()).toEqual(before)
    blocked = {}
    merger.kick()
    await reaches(t.id, 'merged')
  })

  it('改过的子仓库已经不在列表里：等着并说明，不会只合主仓库', async () => {
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'] })
    await board.editTask(t.id, APP, undefined, (x) => void (x.subRepoChanges = [{ path: WEB, branch: MAIN, commit: tip(WEB, `task/${t.id}`) }]))
    cfg = { ...cfg, subRepos: (cfg.subRepos ?? []).filter((r) => r.path !== WEB) }
    const before = tips()
    await boot()
    await waitFor(() => expect(told[0]).toContain(`${WEB} 已经不在子仓库列表里`))
    expect([await status(t.id), tips()]).toEqual(['review', before])
  })
})

describe('打回：所有仓库都不动', () => {
  both('一个子仓库冲突、一个变基冲突：一次说清是哪些仓库，不跑检查', async () => {
    setSub(API, { landing: 'rebase' })
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['a.txt', '任务\n'], [API]: ['a.txt', '任务\n'] })
    commitTo(WEB, MAIN, 'a.txt', '别人\n')
    commitTo(API, MAIN, 'a.txt', '别人\n')
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    const r = (await board.getTask(t.id)).lastRejection
    expect(r).toMatchObject({ reason: 'conflict', conflicts: [`${API}/a.txt`, `${WEB}/a.txt`] })
    expect(r?.note).toContain(`有冲突的仓库：子仓库 ${API}、子仓库 ${WEB}`)
    expect(r?.note).toContain('不要用合并提交解决')
    expect([tips(), await ran()]).toEqual([before, []])
    await expectClean()
  })

  it('主仓库冲突：子仓库也不动', async () => {
    const t = await reviewTask({ '.': ['a.txt', '任务\n'], [WEB]: ['w.txt', 'w\n'] })
    commitTo('.', MAIN, 'a.txt', '别人\n')
    git(repo, 'reset', '-q', '--hard', MAIN)
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection).toMatchObject({ conflicts: ['a.txt'], note: '有冲突的仓库：主仓库' })
    expect(tips()).toEqual(before)
    await expectClean()
  })

  it('子仓库的检查失败：重跑一次仍失败就打回，写明仓库', async () => {
    setSub(WEB, { checks: [`${log('web')}; echo 具体原因; touch 留下的; exit 3`] })
    const t = await everywhere()
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    const r = (await board.getTask(t.id)).lastRejection
    expect(r?.note).toContain(`子仓库 ${WEB}：`)
    expect(r?.checkOutput).toContain('具体原因')
    expect((await ran()).filter((x) => x === 'web')).toHaveLength(2)
    expect(tips()).toEqual(before)
    await expectClean()
  })

  it('检查命令改了子仓库里的文件：打回，写明仓库', async () => {
    setSub(WEB, { checks: ['echo 改 > a.txt'] })
    const t = await everywhere()
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection?.note).toContain(`子仓库 ${WEB}：`)
    expect(tips()).toEqual(before)
    await expectClean()
  })

  it('审查看所有改过的仓库；不通过时都不动', async () => {
    const d = await board.createDiscussion({ title: '导出格式', body: '用哪种格式？', createdBy: 'user', status: 'discussing' } as Parameters<BoardStore['createDiscussion']>[0])
    const seen: DecisionReviewInput[] = []
    review = async (i) => {
      seen.push(i)
      return { verdict: 'violation', violations: [{ decision: '用 CSV', quote: '用 CSV', file: `${WEB}/w.txt`, line: 1, why: '写成了别的' }], opinions: [], usage: [] } as unknown as Awaited<ReturnType<DecisionReviewer>>
    }
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'] }, { discussions: [d.id] })
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    const [i] = seen
    expect(i?.subRepos?.map((r) => [r.path, r.cwd, r.base])).toEqual([[WEB, path.join(wt, WEB), before[1]]])
    expect(git(at(WEB), 'diff', '--name-only', i?.subRepos?.[0]?.base ?? '', i?.subRepos?.[0]?.head ?? '')).toBe('w.txt')
    expect(tips()).toEqual(before)
    await expectClean()
  })

  it('子任务改了子仓库：打回说明，不会只合主仓库', async () => {
    cfg = { ...cfg, appMerge: true }
    const m = await board.createTask({ title: '父', body: 'b', priority: 'P1', createdBy: 'user', level: 3, tentative: true })
    git(repo, 'branch', 'task/main', MAIN)
    await board.editTask(m.id, APP, undefined, (x) => void (x.branch = 'task/main'))
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'] })
    await board.editTask(t.id, APP, undefined, (x) => void (x.parentId = m.id))
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    expect((await board.getTask(t.id)).lastRejection?.note).toContain('父任务和子任务只支持主仓库')
    expect([tips(), tip('.', 'task/main')]).toEqual([before, before[0]])
  })
})

describe('解决主工作分支同步冲突的子任务', () => {
  it('改了子仓库：打回并写明是哪个，不会当作没改', async () => {
    cfg = { ...cfg, appMerge: true }
    const m = await board.createTask({ title: '父', body: 'b', priority: 'P1', createdBy: 'user', level: 3, tentative: true })
    git(repo, 'branch', 'task/main', MAIN)
    await board.editTask(m.id, APP, undefined, (x) => void (x.branch = 'task/main'))
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'] })
    await board.editTask(t.id, APP, undefined, (x) => {
      x.parentId = m.id
      x.syncFix = { main: tip('.'), files: ['a.txt'] } as NonNullable<Task['syncFix']>
    })
    const before = tips()
    await boot()
    await reaches(t.id, 'rejected')
    const now = await board.getTask(t.id)
    expect(now.lastRejection?.note).toContain(`改了子仓库 ${WEB}`)
    expect([now.syncFix?.files, tips(), tip('.', 'task/main')]).toEqual([['a.txt'], before, before[0]])
  })
})

describe('合入', () => {
  it('有一个仓库现在不能前进：全部不动；挡路的没了以后一起合入', async () => {
    git(at(WEB), 'switch', '-q', MAIN)
    await fs.writeFile(path.join(at(WEB), 'w.txt'), '用户自己的\n')
    const t = await everywhere()
    const before = tips()
    const { tracker } = await boot()
    await waitFor(() => expect(tracker.landings).toEqual([t.id]))
    expect([tips(), await status(t.id)]).toEqual([before, 'review'])
    expect((await board.getTask(t.id)).body).toContain('w.txt')
    await fs.rm(path.join(at(WEB), 'w.txt'))
    await tracker.tick()
    await reaches(t.id, 'merged')
    expect([has('.', 'm.txt'), has(WEB, 'w.txt'), has(API, 'p.txt')]).toEqual([true, true, true])
    // 用户检出着工作分支的，工作区一起更新
    expect([existsSync(path.join(at(WEB), 'w.txt')), git(at(WEB), 'status', '--porcelain')]).toEqual([true, ''])
    await expectClean()
  })

  it('主仓库现在不能前进：子仓库也不动', async () => {
    await fs.writeFile(path.join(repo, 'm.txt'), '用户自己的\n')
    const t = await everywhere()
    const before = tips()
    const { tracker } = await boot()
    await waitFor(() => expect(tracker.landings).toEqual([t.id]))
    expect(tips()).toEqual(before)
    await fs.rm(path.join(repo, 'm.txt'))
    await tracker.tick()
    await reaches(t.id, 'merged')
  })

  it.each([['有工作分支的', WEB], ['还没有工作分支的', API]] as const)('检查期间%s子仓库被别人推进：都不动，重新合并并检查', async (_n, w) => {
    const other = 'refs/heads/别人'
    commitTo(w, '别人', 'other.txt', 'o\n')
    // 第一次检查时有人推进了工作分支
    cfg = { ...cfg, mergeChecks: { commands: [log('main')] } }
    let first = true
    review = async () => {
      if (first) git(at(w), 'update-ref', `refs/heads/${MAIN}`, other)
      first = false
      return { verdict: 'ok', opinions: [], usage: [] }
    }
    const d = await board.createDiscussion({ title: '导出格式', body: '用哪种格式？', createdBy: 'user', status: 'discussing' } as Parameters<BoardStore['createDiscussion']>[0])
    const t = await reviewTask({ '.': ['m.txt', 'm\n'], [WEB]: ['w.txt', 'w\n'], [API]: ['p.txt', 'p\n'] }, { discussions: [d.id] })
    await boot()
    await reaches(t.id, 'merged')
    expect((await ran()).filter((x) => x === 'main')).toHaveLength(2)
    expect([has(w, 'other.txt'), has(WEB, 'w.txt'), has(API, 'p.txt'), has('.', 'm.txt')]).toEqual([true, true, true, true])
    await expectClean()
  })
})

describe('合入到一半退出', () => {
  /** 做完第 n 次移动后退出时，各仓库应该停在哪：先子仓库、后主仓库 */
  const crashed = async (n: number | 'landed', t: Task, before: string[]): Promise<void> => {
    const a = await boot({ crashAfter: n })
    await a.reached
    await a.settle()
    a.crash()
    // 进程没了，它拿着的锁留在原处
    const lock = path.join(repo, '.git', ARTIFACT_LOCK)
    if (existsSync(lock)) await fs.writeFile(lock, (await fs.readFile(lock, 'utf8')).replace(/^\d+/, '999999'))
    expect(tips().filter((x, i) => x !== before[i])).toHaveLength(n === 'landed' ? 3 : n)
    expect((JSON.parse(await fs.readFile(path.join(data, 'app-merge.json'), 'utf8')) as { run?: { targets?: unknown[] } }).run?.targets).toHaveLength(2)
    expect(await status(t.id)).toBe('review')
  }

  it('一个都还没动：重新验证后合入', async () => {
    const t = await everywhere()
    await crashed(0, t, tips())
    await boot()
    await reaches(t.id, 'merged')
    expect((await ran()).filter((x) => x === 'main')).toHaveLength(2)
    expect([has('.', 'm.txt'), has(WEB, 'w.txt'), has(API, 'p.txt')]).toEqual([true, true, true])
    await expectClean()
  })

  it.each([1, 2, 'landed'] as const)('动了 %s 个：接着做完，不重新检查，只记录一次', async (n) => {
    const t = await everywhere()
    await crashed(n, t, tips())
    const half = tips()
    await boot()
    await reaches(t.id, 'merged')
    expect((await ran()).filter((x) => x === 'main')).toHaveLength(1)
    expect([has('.', 'm.txt'), has(WEB, 'w.txt'), has(API, 'p.txt')]).toEqual([true, true, true])
    if (n === 'landed') expect(tips()).toEqual(half)
    expect((await events.list()).filter((e) => e.kind === 'merge_result' && e.ref === t.id)).toHaveLength(1)
    await expectClean()
  })

  both('动了一个后，剩下的仓库被别人推进：停下说明哪些已合入、哪些没有；重试后合完', async () => {
    const t = await everywhere()
    const before = tips()
    await crashed(1, t, before)
    // libs/api 先合入；libs/web 被别人推进
    expect(tips().map((x, i) => x !== before[i])).toEqual([false, false, true])
    commitTo(WEB, MAIN, 'other.txt', 'o\n')
    const half = tips()
    const { merger } = await boot()
    await waitFor(() => expect(told).toHaveLength(1))
    expect(told[0]).toContain(`已合入：子仓库 ${API}（${MAIN}）`)
    expect(told[0]).toMatch(new RegExp(`没有合入：子仓库 ${WEB}（${MAIN}）已有别的提交.*主仓库`))
    expect([tips(), await status(t.id)]).toEqual([half, 'review'])
    await expectClean()
    await merger.retry(t.id)
    await reaches(t.id, 'merged')
    expect([has(WEB, 'other.txt'), has(WEB, 'w.txt'), has('.', 'm.txt'), tip(API)]).toEqual([true, true, true, half[2]])
    await expectClean()
  })

  it('动了子仓库后，主仓库被别人推进：同样停下说明', async () => {
    const t = await everywhere()
    await crashed(2, t, tips())
    commitTo('.', MAIN, 'other.txt', 'o\n')
    git(repo, 'reset', '-q', '--hard', MAIN)
    const half = tips()
    await boot()
    await waitFor(() => expect(told[0]).toContain(`没有合入：主仓库（${MAIN}）已有别的提交`))
    expect([tips(), await status(t.id)]).toEqual([half, 'review'])
  })

  it('接着做时，旧版本压力段留下的改动和记录也清掉', async () => {
    const t = await everywhere()
    await crashed(1, t, tips())
    const file = path.join(data, 'app-merge.json')
    const old = path.join(tmp, 'wts', 'old')
    git(repo, 'worktree', 'add', '-q', '--detach', old, MAIN)
    await fs.writeFile(path.join(old, 'a.txt'), '压力段改的\n')
    await fs.writeFile(file, JSON.stringify({ ...(JSON.parse(await fs.readFile(file, 'utf8')) as object), oldStress: { dir: old } }))
    await boot()
    expect(git(old, 'status', '--porcelain')).toBe('')
    await reaches(t.id, 'merged')
    await expectClean()
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).not.toHaveProperty('oldStress')
  })

  it('接着做时资源被占用也先做完', async () => {
    const t = await everywhere()
    await crashed(1, t, tips())
    busy = '资源占用中'
    await boot()
    await reaches(t.id, 'merged')
  })
})
