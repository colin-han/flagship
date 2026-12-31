import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from 'vitest'
import { realGit, RELEASE_LOCK, type GitResult } from '../../../src/main/artifacts/artifactGit'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { QuickChangeService } from '../../../src/main/review/quickChangeService'
import { quickCheckRunner, type QuickCheckRunner } from '../../../src/main/review/quickCheckRunner'
import { ReviewService } from '../../../src/main/review/reviewService'
import { readReviewSnapshot, realGitBytes } from '../../../src/main/review/reviewSnapshot'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { MergeChecks } from '../../../src/shared/mergeChecks'
import type { ReviewAction } from '../../../src/shared/review/types'
import { copyRepoTemplate } from '../../helpers/repoTemplate'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'
import { both, it, realOnly } from '../../helpers/realGit'

vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const run = promisify(execFile)
const ARCH = 'demo-architect'
let template: string
let tmp: string
let repo: string
let wt: string
let data: string
let board: BoardStore
let checks: MergeChecks | undefined
let ran: string[]
let notices: string[]
let timers: Array<() => void>
let runner: QuickCheckRunner

const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()
const trunk = (): Promise<string> => git(repo, 'rev-parse', 'refs/heads/trunk')
const put = async (dir: string, rel: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), content)
}
const commit = async (dir: string, msg: string): Promise<string> => {
  await git(dir, 'add', '.')
  await git(dir, 'commit', '-m', msg)
  return git(dir, 'rev-parse', 'HEAD')
}
/** 主工作分支往前走一个提交（没有检出，直接移动引用）。 */
const advance = async (rel: string, content: string): Promise<void> => {
  const dir = path.join(tmp, 'other')
  if (!existsSync(dir)) await git(repo, 'worktree', 'add', '-q', '--detach', dir, 'trunk')
  await git(dir, 'checkout', '-q', '--detach', 'trunk')
  await put(dir, rel, content)
  await git(repo, 'update-ref', 'refs/heads/trunk', await commit(dir, `other ${rel}`))
}

interface App {
  quick: QuickChangeService
  reviews: ReviewService
}
/** 一次「启动」：重启 = 再建一个。 */
function boot(over: { crashAfterLand?: boolean; busy?: () => string | undefined; git?: (cwd: string, args: readonly string[]) => Promise<GitResult> | undefined } = {}): App {
  const snapshot = (t: string, b: string): ReturnType<typeof readReviewSnapshot> => readReviewSnapshot(realGitBytes, repo, t, b, checks?.quick?.testFiles)
  const reviews = new ReviewService({ dir: data, board, targetBranch: () => 'trunk', snapshot, now: Date.now, appActor: 'flagship', onChange: () => undefined })
  const real = realGit()
  const g: typeof real = (cwd, args) => over.git?.(cwd, args) ?? real(cwd, args)
  const quick = new QuickChangeService({
    dir: data,
    board,
    reviews,
    git: g,
    repo: () => ({ path: repo, mainBranch: 'trunk' }),
    snapshot,
    mergeChecks: () => checks,
    run: (i) => {
      ran.push(i.command)
      return runner(i)
    },
    land: async (c) => {
      const r = await landReviewedCommit(repo, 'trunk', c, { git: g, exists: async (p) => existsSync(p), now: Date.now })
      if (over.crashAfterLand) throw new Error('app 退出')
      return r
    },
    busy: () => over.busy?.(),
    notifyArchitect: (_k, t) => void notices.push(t),
    onTaskCreated: () => undefined,
    appActor: 'flagship',
    now: Date.now,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => undefined,
    log: () => undefined
  })
  return { quick, reviews }
}

/** 仓库目录检出 main；主工作分支 trunk 没有检出；Architect 在自己的 worktree 里改。只建一次，每个用例拷贝一份。 */
beforeAll(async () => {
  template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-quick-tpl-')))
  const r = path.join(template, 'repo')
  await fs.mkdir(r)
  await git(r, 'init', '-b', 'main')
  await git(r, 'config', 'user.name', 'Test')
  await git(r, 'config', 'user.email', 'test@example.com')
  await put(r, 'src/a.ts', 'one\ntwo\nthree\n')
  await commit(r, 'init')
  await git(r, 'branch', 'trunk')
  await git(r, 'worktree', 'add', '-q', '--detach', path.join(template, 'wt'), 'trunk')
})
afterAll(() => fs.rm(template, { recursive: true, force: true }))

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-quick-')))
  repo = path.join(tmp, 'repo')
  wt = path.join(tmp, 'wt')
  data = path.join(tmp, 'data')
  checks = undefined
  ran = []
  notices = []
  timers = []
  runner = quickCheckRunner({ logDir: path.join(tmp, 'logs'), env: () => process.env, timeoutSec: 20, shellArgs: ['-c'] })
  await copyRepoTemplate(template, tmp, 'repo', ['wt'])
  board = new BoardStore(data, new EventLog(data))
})
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const startWith = async (app: App, files: Record<string, string>): Promise<{ id: string; branch: string }> => {
  const r = await app.quick.start({ title: 'Fix label', actor: ARCH })
  await git(wt, 'switch', '-q', r.branch)
  for (const [p, c] of Object.entries(files)) await put(wt, p, c)
  await commit(wt, `fix: label (${r.id})`)
  return r
}
const submit = async (app: App, id: string, o: Parameters<QuickChangeService['submit']>[1] = { body: '改一行文案' }): Promise<string> => {
  const out = await app.quick.submit(id, o)
  await app.quick.settled()
  return out
}
const act = async (app: App, id: string, a: ReviewAction): Promise<string> => app.reviews.runAction(id, a, (await app.reviews.data(id)).versions.length)
const FIX = { 'src/a.ts': 'one\n2\nthree\n' }
/** 点「合入」并等 app 自动合入结束 */
const mergeAndWait = async (app: App, id: string): Promise<string> => {
  const out = await act(app, id, 'merge')
  await app.quick.settled()
  return out
}
const mergeHeadFile = (): Promise<string> => git(wt, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD')
/** 退回给 Architect：主工作分支不动，话题写明原因，并通知它 */
const expectHandedBack = async (app: App, id: string, why: string, before: string): Promise<void> => {
  expect(await trunk()).toBe(before)
  expect((await app.reviews.data(id)).approval).toMatchObject({ state: 'updating' })
  const d = await board.getDiscussion(id)
  expect(d.status).toBe('discussing')
  expect(d.body.split('暂时没有合入：').at(-1)).toContain(why)
  expect(notices.at(-1)).toContain(why)
  expect(notices.at(-1)).toContain('git merge trunk')
}
/** 工作区回到合并前：没有残留 */
const expectClean = async (head: string): Promise<void> => {
  expect(await git(wt, 'rev-parse', 'HEAD')).toBe(head)
  expect(await git(wt, 'status', '--porcelain')).toBe('')
  expect(existsSync(await mergeHeadFile())).toBe(false)
}
const readItems = async (): Promise<Record<string, { sync?: unknown }>> => (JSON.parse(await fs.readFile(path.join(data, 'quick-changes.json'), 'utf8')) as { items: Record<string, { sync?: unknown }> }).items

describe('直改：发起、检查、合入', () => {
  it('改一行：不建任务、不跑命令；合入后主工作分支快进到用户看的提交，话题定论，分支清理', async () => {
    const app = boot()
    const { id, branch } = await startWith(app, FIX)
    expect(branch).toBe(`quick/${id}-fix-label`)
    await submit(app, id)
    const head = await git(wt, 'rev-parse', 'HEAD')
    expect((await board.getDiscussion(id)).status).toBe('needs-user')
    expect(ran).toEqual([])
    expect((await app.reviews.view(id)).actions).toEqual(['merge', 'convert', 'abandon'])
    expect(await act(app, id, 'merge')).toContain('已合入')
    expect(await trunk()).toBe(head)
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await board.listTasks()).toEqual([])
    expect(await git(repo, 'branch', '--list', 'quick/*')).toBe('')
    expect((await app.reviews.view(id)).actions).toEqual(['undo'])
    expect(await app.quick.list()).toEqual([])
  })

  it('预留的编号不会和之后新建的话题撞上', async () => {
    const app = boot()
    const { id } = await app.quick.start({ title: '改文案', actor: ARCH })
    const other = await board.createDiscussion({ title: '别的', body: 'x', needsUser: false, createdBy: ARCH })
    expect(other.id).not.toBe(id)
    expect((await app.quick.start({ title: '再改', actor: ARCH })).id).not.toBe(other.id)
  })

  it('没有提交、提交说明缺编号：拒绝并说明', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await put(wt, 'src/a.ts', 'dirty\n')
    await expect(app.quick.submit(id, { body: 'x' })).rejects.toThrow('没提交')
    await git(wt, 'commit', '-qam', 'no id')
    await expect(app.quick.submit(id, { body: 'x' })).rejects.toThrow(`写上 ${id}`)
  })

  it('49 行加 100 行测试可以直改，50 行转为任务：改动在任务分支上，级别和状态可派单', async () => {
    const lines = (n: number): string => Array.from({ length: n }, (_, i) => `x${i}\n`).join('')
    const app = boot()
    const a = await startWith(app, { 'src/b.ts': lines(49), 'tests/b.test.ts': lines(100) })
    await submit(app, a.id, { body: 'x', testCommand: 'test -f {files}' })
    expect((await board.getDiscussion(a.id)).status).toBe('needs-user')
    const b = await startWith(app, { 'src/c.ts': lines(50) })
    const head = await git(wt, 'rev-parse', 'HEAD')
    expect(await submit(app, b.id)).toContain('已转为任务 TK-1')
    const t = await board.getTask('TK-1')
    expect(t).toMatchObject({ status: 'todo', level: 3 })
    expect(await git(repo, 'rev-parse', t.branch as string)).toBe(head)
    expect(await git(repo, 'branch', '--list', b.branch)).toBe('')
    await expect(board.getDiscussion(b.id)).rejects.toThrow()
    // worker 确认接受后沿用这个分支
    await board.dispatchTask('TK-1', 'demo-worker-1')
    expect((await board.claimTask('TK-1', 'demo-worker-1', 'task/other')).branch).toBe(t.branch)
  })

  it('4 个功能文件转为任务', async () => {
    const app = boot()
    const { id } = await startWith(app, { 'a.ts': '1\n', 'b.ts': '1\n', 'c.ts': '1\n', 'd.md': '1\n' })
    expect(await submit(app, id)).toContain('4 个文件')
  })

  it('直改检查与单元测试：{files} 换成对应的文件，命令和输出记进审查', async () => {
    checks = { commands: [], quick: { commands: ['echo lint {files}'], testCommand: 'echo test {files}', testFiles: ['spec/**'] } }
    const app = boot()
    const { id } = await startWith(app, { ...FIX, 'spec/a b.ts': 'x\n' })
    await submit(app, id)
    const v = (await app.reviews.data(id)).versions[0]
    expect(v?.checks.direct).toEqual([{ command: "echo lint 'spec/a b.ts' 'src/a.ts'", status: 'passed', output: 'lint spec/a b.ts src/a.ts\n' }])
    expect(v?.checks.tests).toEqual([{ command: "echo test 'spec/a b.ts'", status: 'passed', output: 'test spec/a b.ts\n' }])
  })

  realOnly('改了测试但没有命令：要求给出；失败、命令不存在、超时都不开审查', async () => {
    const app = boot()
    const { id } = await startWith(app, { 'tests/a.test.ts': 'x\n' })
    await expect(app.quick.submit(id, { body: 'x' })).rejects.toThrow('testCommand')
    await submit(app, id, { body: 'x', testCommand: 'echo boom; exit 3' })
    expect(notices.at(-1)).toMatch(/没有通过[\s\S]*boom[\s\S]*退出码 3/)
    await submit(app, id, { body: 'x', testCommand: 'no-such-command-xyz {files}' })
    expect(notices.at(-1)).toContain('退出码 127')
    runner = quickCheckRunner({ logDir: path.join(tmp, 'logs'), env: () => process.env, timeoutSec: 0.2, shellArgs: ['-c'] })
    await submit(app, id, { body: 'x', testCommand: 'sleep 30' })
    expect(notices.at(-1)).toContain('已终止')
    await expect(board.getDiscussion(id)).rejects.toThrow()
    expect(ran).toHaveLength(3)
  })

  it('检查改了文件：不算通过', async () => {
    checks = { commands: [], quick: { commands: ['echo more >> src/a.ts'] } }
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    expect(notices.at(-1)).toContain('检查期间有文件被改动')
    await expect(board.getDiscussion(id)).rejects.toThrow()
  })
})

describe('直改：不会合入用户没看过的内容', () => {
  it('分支在用户看过之后又变了：不合入，写明原因', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    const before = await trunk()
    await put(wt, 'src/a.ts', 'one\nevil\nthree\n')
    await commit(wt, `more (${id})`)
    expect(await act(app, id, 'merge')).toContain('没有合入')
    expect(await trunk()).toBe(before)
    const d = await board.getDiscussion(id)
    expect(d.status).toBe('discussing')
    expect(d.body).toContain('内容在你看过第 1 版之后又变了')
  })

  it('分支没有检出：app 不动它；Architect 合入最新、改动没变就自动合入', async () => {
    const app = boot()
    const { id, branch } = await startWith(app, FIX)
    await submit(app, id)
    await git(wt, 'switch', '-q', '--detach')
    await advance('src/z.ts', 'z\n')
    const before = await trunk()
    await mergeAndWait(app, id)
    await expectHandedBack(app, id, '没有检出', before)
    await git(wt, 'switch', '-q', branch)
    await git(wt, 'merge', '-q', '--no-edit', 'trunk')
    await submit(app, id, { note: '合入最新的 trunk' })
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await trunk()).toBe(await git(wt, 'rev-parse', 'HEAD'))
    expect((await app.reviews.data(id)).outcome).toMatchObject({ kind: 'merged', version: 2 })
  })

  it('正在发布：排队，锁消失后自动合入；重启也接着做', async () => {
    let app = boot()
    await app.quick.activate()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    const lock = path.join(repo, '.git', RELEASE_LOCK)
    await fs.writeFile(lock, '')
    const before = await trunk()
    expect(await act(app, id, 'merge')).toContain('正在发布')
    expect(await trunk()).toBe(before)
    expect(timers).toHaveLength(1)
    app.quick.stop()
    app = boot()
    await app.quick.activate()
    expect((await board.getDiscussion(id)).body.match(/暂时没有合入：正在发布/g)).toHaveLength(1)
    await fs.unlink(lock)
    await app.quick.tick()
    expect(await trunk()).toBe(await git(wt, 'rev-parse', 'HEAD'))
    expect((await board.getDiscussion(id)).status).toBe('settled')
  })

  it('主工作目录有挡住快进的改动：不合入并写明原因，清理后自动合入', async () => {
    const integration = path.join(tmp, 'integration')
    await git(repo, 'worktree', 'add', '-q', integration, 'trunk')
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    await put(integration, 'src/a.ts', 'local\n')
    const before = await trunk()
    expect(await act(app, id, 'merge')).toContain('主工作目录不干净')
    expect(await trunk()).toBe(before)
    expect(await fs.readFile(path.join(integration, 'src/a.ts'), 'utf8')).toBe('local\n')
    await git(integration, 'checkout', '--', 'src/a.ts')
    await app.quick.tick()
    expect(await fs.readFile(path.join(integration, 'src/a.ts'), 'utf8')).toBe(FIX['src/a.ts'])
    expect((await board.getDiscussion(id)).status).toBe('settled')
  })

  it('等待期间用户又提意见：之前的「合入」作废', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    const lock = path.join(repo, '.git', RELEASE_LOCK)
    await fs.writeFile(lock, '')
    await act(app, id, 'merge')
    await app.reviews.submit(id, '再等等')
    await fs.unlink(lock)
    const before = await trunk()
    await app.quick.tick()
    expect(await trunk()).toBe(before)
    expect((await board.getDiscussion(id)).status).not.toBe('settled')
  })
})

describe('直改：主工作分支前进，由 app 自动合入', () => {
  /** 审查已开、主工作分支又有了新提交；返回直改分支的提交 */
  const ready = async (app: App, files: Record<string, string> = FIX): Promise<{ id: string; branch: string; head: string }> => {
    const r = await startWith(app, files)
    await submit(app, r.id, { body: 'x', testCommand: 'sh {files}' })
    await advance('src/z.ts', 'z\n')
    return { ...r, head: await git(wt, 'rev-parse', 'HEAD') }
  }
  const ok: QuickCheckRunner = async () => ({ status: 'passed', output: 'ok' })
  const never = (): Promise<never> => new Promise(() => undefined)
  /** 一直跑到被中止 */
  const untilAbort: QuickCheckRunner = ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'failed', output: '' })))

  both('没有冲突、改动不变：点一次就合入，不用 Architect 处理', async () => {
    const app = boot()
    const { id, head } = await ready(app)
    const main = await trunk()
    expect(await mergeAndWait(app, id)).toContain('正在合入最新的 `trunk`')
    expect(await git(repo, 'rev-parse', 'trunk^1', 'trunk^2')).toBe(`${head}\n${main}`)
    expect(await git(repo, 'show', 'trunk:src/a.ts')).toBe('one\n2\nthree')
    const d = await board.getDiscussion(id)
    expect(d.status).toBe('settled')
    expect(d.body).toContain('正在合入最新的 `trunk`')
    expect(d.body).toContain(`- 提交：${(await trunk()).slice(0, 9)}`)
    expect((await app.reviews.data(id)).outcome).toMatchObject({ kind: 'merged', version: 2 })
    expect(notices.filter((n) => n.includes('git merge'))).toEqual([])
    expect(await git(wt, 'status', '--porcelain')).toBe('')
    expect(await git(repo, 'branch', '--list', 'quick/*')).toBe('')
  })

  /** 自动合入时和主工作分支有冲突，已退回给 Architect */
  const conflicted = async (app: App): Promise<{ id: string; before: string }> => {
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    const head = await git(wt, 'rev-parse', 'HEAD')
    await advance('src/a.ts', 'one\nTWO\nthree\n')
    const before = await trunk()
    await mergeAndWait(app, id)
    await expectHandedBack(app, id, '有冲突：`src/a.ts`', before)
    await expectClean(head)
    expect((await readItems())[id]?.sync).toBeUndefined()
    return { id, before }
  }

  both('有冲突：撤销合并，工作区没有残留', async () => {
    await conflicted(boot())
  })

  it('冲突由 Architect 解决后改动变了：回到等用户，再点一次才合入', async () => {
    const app = boot()
    const { id, before } = await conflicted(app)
    await git(wt, 'merge', '--no-edit', 'trunk').catch(() => undefined)
    await put(wt, 'src/a.ts', 'one\n2\nthree\n')
    await commit(wt, '解决冲突')
    await submit(app, id, { note: '合入最新的 trunk' })
    expect(await trunk()).toBe(before)
    const d = await board.getDiscussion(id)
    expect(d.status).toBe('needs-user')
    expect(d.body).toContain('不一样了，没有合入')
    expect((await app.reviews.data(id)).approval).toBeUndefined()
    await act(app, id, 'merge')
    expect((await board.getDiscussion(id)).status).toBe('settled')
  })

  it('没有冲突但紧挨着的行变了：退回，合并撤销', async () => {
    const text = (o: Record<number, string>): string => Array.from({ length: 20 }, (_, i) => `${o[i] ?? `line ${i}`}\n`).join('')
    await advance('src/long.ts', text({}))
    const app = boot()
    const { id } = await startWith(app, { 'src/long.ts': text({ 10: 'mine' }) })
    await submit(app, id)
    const head = await git(wt, 'rev-parse', 'HEAD')
    await advance('src/long.ts', text({ 12: 'theirs' }))
    const before = await trunk()
    await mergeAndWait(app, id)
    await expectHandedBack(app, id, '不一样了', before)
    await expectClean(head)
  })

  it('合入后检查：沿用提交时的测试命令；失败就退回，输出发给 Architect', async () => {
    runner = ok
    const app = boot()
    const { id, head } = await ready(app, { ...FIX, 'tests/a.test.ts': 'x\n' })
    checks = { commands: [], quick: { commands: ['lint {files}'] } }
    runner = async ({ command }) => (command.startsWith('sh') ? { status: 'failed', output: 'boom' } : { status: 'passed', output: '' })
    const before = await trunk()
    ran = []
    await mergeAndWait(app, id)
    expect(ran).toEqual(["lint 'src/a.ts' 'tests/a.test.ts'", "sh 'tests/a.test.ts'"])
    await expectHandedBack(app, id, '检查没有通过', before)
    expect(notices.at(-1)).toContain('boom')
    await expectClean(head)
  })

  it('提交钩子拦下：退回，没有残留', async () => {
    const app = boot({ git: (_c, a) => (a[0] === 'commit' ? Promise.resolve({ code: 1, stdout: '', stderr: 'hook says no' }) : undefined) })
    const { id, head } = await ready(app)
    const before = await trunk()
    await mergeAndWait(app, id)
    await expectHandedBack(app, id, '被提交钩子拦下', before)
    expect(notices.at(-1)).toContain('hook says no')
    await expectClean(head)
  })

  it('目录有没提交的内容、有进行中的合并：不动它', async () => {
    const app = boot()
    const a = await ready(app)
    await put(wt, 'notes.txt', '草稿\n')
    const before = await trunk()
    await mergeAndWait(app, a.id)
    await expectHandedBack(app, a.id, '没提交的内容', before)
    expect(await fs.readFile(path.join(wt, 'notes.txt'), 'utf8')).toBe('草稿\n')
    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(a.head)
    await fs.unlink(path.join(wt, 'notes.txt'))

    const b = await startWith(app, { 'src/b.ts': 'b\n' })
    await submit(app, b.id)
    await advance('src/y.ts', 'y\n')
    const main = await trunk()
    // 合并别的提交、内容一样：工作区看上去是干净的
    await fs.writeFile(await mergeHeadFile(), `${main}\n`)
    await mergeAndWait(app, b.id)
    await expectHandedBack(app, b.id, '进行中的合并', main)
    expect(existsSync(await mergeHeadFile())).toBe(true)
  })

  it('检查期间有人改了文件：合并不撤销，改动还在，告诉 Architect', async () => {
    runner = ok
    checks = { commands: [], quick: { commands: ['lint'] } }
    const app = boot()
    const { id, head } = await ready(app)
    runner = async () => {
      await put(wt, 'src/a.ts', '正在改\n')
      return { status: 'passed', output: '' }
    }
    const before = await trunk()
    await mergeAndWait(app, id)
    await expectHandedBack(app, id, '检查期间有文件被改动', before)
    expect(notices.at(-1)).toContain('没能撤销')
    expect(await fs.readFile(path.join(wt, 'src/a.ts'), 'utf8')).toBe('正在改\n')
    expect(await git(wt, 'rev-parse', 'HEAD^1')).toBe(head)
  })

  it('主工作分支连续前进：最多自动合入 3 次，之后交给 Architect', async () => {
    runner = ok
    checks = { commands: [], quick: { commands: ['lint'] } }
    const app = boot()
    const { id } = await ready(app)
    let n = 0
    runner = async () => {
      await advance(`src/more${++n}.ts`, 'x\n')
      return { status: 'passed', output: '' }
    }
    await mergeAndWait(app, id)
    expect(n).toBe(3)
    await expectHandedBack(app, id, '自动合入了 3 次', await trunk())
    expect(await git(repo, 'log', '-1', '--format=%s', 'trunk')).toBe('other src/more3.ts')
    // Architect 合并后重新提交，改动没变就自动合入
    runner = ok
    await git(wt, 'merge', '-q', '--no-edit', 'trunk')
    await submit(app, id, { note: '合入最新的 trunk' })
    expect((await board.getDiscussion(id)).status).toBe('settled')
  })

  it('期间只前进一次：自动再来一轮后合入', async () => {
    runner = ok
    checks = { commands: [], quick: { commands: ['lint'] } }
    const app = boot()
    const { id } = await ready(app)
    let n = 0
    runner = async () => {
      if (++n === 1) await advance('src/more.ts', 'x\n')
      return { status: 'passed', output: '' }
    }
    await mergeAndWait(app, id)
    expect(n).toBe(2)
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await git(repo, 'show', 'trunk:src/more.ts')).toBe('x')
  })

  it('检查要用的资源被占用：等，空出来后接着合入', async () => {
    runner = ok
    checks = { commands: [], quick: { commands: ['lint'] } }
    let busy: string | undefined
    const app = boot({ busy: () => busy })
    await app.quick.activate()
    const { id, head } = await ready(app)
    busy = '压测独占'
    await mergeAndWait(app, id)
    expect((await app.reviews.data(id)).approval).toMatchObject({ state: 'syncing', reason: expect.stringContaining('压测独占') as string })
    await expectClean(head)
    expect(timers).toHaveLength(1)
    busy = undefined
    await app.quick.tick()
    await app.quick.settled()
    expect((await board.getDiscussion(id)).status).toBe('settled')
  })

  /** 合入最新后正在跑检查 */
  const checking = async (app: App): Promise<{ id: string; branch: string; head: string }> => {
    runner = ok
    checks = { commands: [], quick: { commands: ['lint'] } }
    const r = await ready(app)
    runner = untilAbort
    ran = []
    await act(app, r.id, 'merge')
    await waitFor(() => expect(ran).toHaveLength(1))
    return r
  }

  it('过程中用户又提意见：停下并撤销合并，这次「合入」作废；之后可以再点', async () => {
    const app = boot()
    const { id, head } = await checking(app)
    const before = await trunk()
    await expect(app.quick.submit(id, { note: 'x' })).rejects.toThrow('正在')
    await expect(act(app, id, 'merge')).rejects.toThrow('稍后再试')
    await app.reviews.submit(id, '再等等')
    // submit 返回时分支已经恢复，Architect 可以接着改
    await expectClean(head)
    await app.quick.tick()
    await app.quick.settled()
    expect(await trunk()).toBe(before)
    expect((await app.reviews.data(id)).approval).toBeUndefined()
    runner = ok
    await mergeAndWait(app, id)
    expect((await board.getDiscussion(id)).status).toBe('settled')
  })

  it('过程中用户放弃、转为任务：不合入，合并撤销', async () => {
    const app = boot()
    const a = await checking(app)
    const before = await trunk()
    await act(app, a.id, 'abandon')
    expect((await board.getDiscussion(a.id)).status).toBe('closed')
    await expectClean(a.head)

    await git(wt, 'switch', '-q', '--detach', 'trunk')
    checks = undefined
    const b = await startWith(app, { 'src/b.ts': 'b\n' })
    await submit(app, b.id)
    await advance('src/y.ts', 'y\n')
    checks = { commands: [], quick: { commands: ['lint'] } }
    ran = []
    await act(app, b.id, 'merge')
    await waitFor(() => expect(ran).toHaveLength(1))
    const head = await git(repo, 'rev-parse', b.branch)
    await act(app, b.id, 'convert')
    const t = await board.getTask('TK-1')
    expect(await git(repo, 'rev-parse', t.branch as string)).toBe(await git(repo, 'rev-parse', `${head}^1`))
    expect(await git(repo, 'rev-parse', 'trunk^1')).toBe(before)
  })

  it('项目停止再启动：合并撤销后重新来，合入一次', async () => {
    let app = boot()
    const { id, head } = await checking(app)
    app.quick.stop()
    await app.quick.settled()
    await expectClean(head)
    expect(notices.filter((n) => n.includes('git merge'))).toEqual([])
    runner = ok
    app = boot()
    await app.quick.activate()
    await app.quick.settled()
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await git(repo, 'rev-parse', 'trunk^1')).toBe(head)
  })

  it('app 在检查时直接退出：重启认出自己的合并，撤销后重新来', async () => {
    let app = boot()
    runner = ok
    checks = { commands: [], quick: { commands: ['lint'] } }
    const { id, head } = await ready(app)
    runner = never
    ran = []
    await act(app, id, 'merge')
    await waitFor(() => expect(ran).toHaveLength(1))
    expect(await git(wt, 'rev-parse', 'HEAD^1')).toBe(head)
    runner = ok
    app = boot()
    await app.quick.activate()
    await app.quick.settled()
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await git(repo, 'rev-parse', 'trunk^1')).toBe(head)
  })

  /** 合并做到一半（还没提交）时 app 退出 */
  const halfMerged = async (): Promise<{ id: string; head: string }> => {
    let stuck = false
    const app = boot({ git: (_c, a) => (a[0] === 'commit' ? ((stuck = true), never()) : undefined) })
    const r = await ready(app)
    await act(app, r.id, 'merge')
    await waitFor(() => expect(stuck).toBe(true))
    expect(existsSync(await mergeHeadFile())).toBe(true)
    return r
  }

  it('合并没提交时退出：重启后不留半截合并，接着合入', async () => {
    const { id, head } = await halfMerged()
    const app = boot()
    await app.quick.activate()
    await app.quick.settled()
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await git(repo, 'rev-parse', 'trunk^1')).toBe(head)
  })

  it('半截合并之后有人改过文件：重启不动它，告诉 Architect', async () => {
    const { id } = await halfMerged()
    const before = await trunk()
    await put(wt, 'src/a.ts', '有人在改\n')
    const later = new Date(Date.now() + 60_000)
    await fs.utimes(path.join(wt, 'src/a.ts'), later, later)
    const app = boot()
    await app.quick.activate()
    await app.quick.settled()
    expect(notices.some((n) => n.includes('又有文件被改动'))).toBe(true)
    await expectHandedBack(app, id, '没提交的内容', before)
    expect(await fs.readFile(path.join(wt, 'src/a.ts'), 'utf8')).toBe('有人在改\n')
  })
})

describe('直改：重启', () => {
  it('快进之后、记录之前退出：重启只补记录，不重复合入', async () => {
    let app = boot({ crashAfterLand: true })
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    await expect(act(app, id, 'merge')).rejects.toThrow('app 退出')
    const landed = await trunk()
    expect(landed).toBe(await git(wt, 'rev-parse', 'HEAD'))
    await advance('src/z.ts', 'z\n')
    const later = await trunk()
    app = boot()
    await app.quick.activate()
    expect(await trunk()).toBe(later)
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect((await app.reviews.data(id)).outcome).toMatchObject({ kind: 'merged', commit: landed })
  })

  it('写「已合入」之前分支已删除；写结果时退出，重启补上记录', async () => {
    let app = boot()
    const { id, branch } = await startWith(app, FIX)
    await submit(app, id)
    const head = await git(wt, 'rev-parse', 'HEAD')
    let left: string | undefined
    app.reviews.finish = async () => {
      left = await git(repo, 'branch', '--list', branch)
      throw new Error('app 退出')
    }
    await expect(act(app, id, 'merge')).rejects.toThrow('app 退出')
    expect(left).toBe('')
    app = boot()
    await app.quick.activate()
    expect(await trunk()).toBe(head)
    expect((await board.getDiscussion(id)).status).toBe('settled')
    expect(await app.quick.list()).toEqual([])
  })

  it('检查被中断后重启时资源被独占：等空出来再重跑', async () => {
    checks = { commands: [], quick: { commands: ['echo ok'] } }
    const real = runner
    runner = ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'failed', output: '' })))
    let app = boot()
    const { id } = await startWith(app, FIX)
    await app.quick.submit(id, { body: 'x' })
    await waitFor(() => expect(ran).toHaveLength(1))
    app.quick.stop()
    await app.quick.settled()
    runner = real
    ran = []
    let busy: string | undefined = '压测独占'
    app = boot({ busy: () => busy })
    await app.quick.activate()
    await app.quick.settled()
    expect(ran).toEqual([])
    busy = undefined
    await app.quick.tick()
    await app.quick.settled()
    expect([ran, (await board.getDiscussion(id)).status]).toEqual([['echo ok'], 'needs-user'])
  })

  it('检查被中断：重启后重新检查并开审查', async () => {
    checks = { commands: [], quick: { commands: ['echo ok'] } }
    const real = runner
    runner = ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'failed', output: '' })))
    let app = boot()
    const { id } = await startWith(app, FIX)
    await app.quick.submit(id, { body: 'x' })
    await waitFor(() => expect(ran).toHaveLength(1))
    app.quick.stop()
    await app.quick.settled()
    expect(notices).toEqual([])
    runner = real
    app = boot()
    await app.quick.activate()
    await app.quick.settled()
    expect((await board.getDiscussion(id)).status).toBe('needs-user')
  })
})

describe('直改：转为任务、放弃、撤销、线索', () => {
  it('用户点「转为任务」：审查关闭，未解决的意见写进任务，分支保留', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    await app.reviews.saveDraft(id, { id: 'd1', body: '换个词', anchor: { path: 'src/a.ts', side: 'new', start: 2, end: 2, version: 1 } })
    await app.reviews.submit(id, '')
    await act(app, id, 'convert')
    const t = await board.getTask('TK-1')
    expect(t.body).toContain('换个词')
    expect(await git(repo, 'show', `${t.branch}:src/a.ts`)).toContain('2')
    expect((await board.getDiscussion(id)).status).toBe('closed')
    await expect(act(app, id, 'merge')).rejects.toThrow()
  })

  it('审查已开、新的一版超限：转为任务，话题里写明原因，主工作分支不动', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    const before = await trunk()
    await put(wt, 'src/big.ts', 'x\n'.repeat(60))
    await commit(wt, `more (${id})`)
    expect(await submit(app, id, { note: '补充' })).toContain('已转为任务 TK-1')
    const d = await board.getDiscussion(id)
    expect(d.status).toBe('closed')
    expect(d.body).toMatch(/没有合入，转为任务 TK-1：超过直改上限：功能代码改动 62 行/)
    expect(await trunk()).toBe(before)
  })

  it('放弃：话题关闭，主工作分支不动', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    const before = await trunk()
    await act(app, id, 'abandon')
    expect((await board.getDiscussion(id)).status).toBe('closed')
    expect(await trunk()).toBe(before)
  })

  realOnly('撤销：反向改动再走一次审查，合入后内容还原', async () => {
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    await act(app, id, 'merge')
    await act(app, id, 'undo')
    expect(notices.at(-1)).toContain('git revert')
    await expect(act(app, id, 'undo')).rejects.toThrow('不能撤销')
    const u = await app.quick.start({ title: 'Undo', actor: ARCH, undoOf: id })
    await git(wt, 'switch', '-q', u.branch)
    await git(wt, 'revert', '--no-edit', 'HEAD')
    await git(wt, 'commit', '-q', '--amend', '-m', `revert (${u.id})`)
    await submit(app, u.id)
    expect((await app.reviews.data(id)).undo?.discussion).toBe(u.id)
    await act(app, u.id, 'merge')
    expect(await git(repo, 'show', 'trunk:src/a.ts')).toBe('one\ntwo\nthree')
  })

  it('打回线索：列出上次完整检查之后合入的直改；只跑分档的合并不算', async () => {
    checks = { commands: ['test'], tiers: [{ name: 'docs', when: ['docs/**'], commands: [] }] }
    const app = boot()
    const { id } = await startWith(app, FIX)
    await submit(app, id)
    await act(app, id, 'merge')
    expect(await app.quick.uncheckedNotice()).toContain(`${id}《Fix label》`)
    await advance('docs/a.md', 'x\n')
    await app.quick.onTaskMerged(await trunk())
    expect(await app.quick.uncheckedNotice()).toBeDefined()
    await advance('src/z.ts', 'x\n')
    await app.quick.onTaskMerged(await trunk())
    expect(await app.quick.uncheckedNotice()).toBeUndefined()
  })
})
