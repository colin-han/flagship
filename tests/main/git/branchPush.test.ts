import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, vi } from 'vitest'
import { realGit, RELEASE_LOCK } from '../../../src/main/artifacts/artifactGit'
import type { GitResultFn } from '../../../src/main/git/integrationDir'
import { realNet } from '../../../src/main/git/repoBranch'
import { BranchPush, pushReason } from '../../../src/main/project/branchPush'
import type { NewEvent } from '../../../src/main/store/eventLog'
import type { RepoPush } from '../../../src/shared/branchPush'
import type { ProjectConfig } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { both, isRealGroup, it } from '../../helpers/realGit'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

/** 合入后推送工作分支 trunk（docs/requirements/multi-repo.md §3.8）：主仓库 repo，子仓库 libs/web、libs/api，各有一个远端。 */
const MAIN = 'trunk'
const WEB = 'libs/web'
const API = 'libs/api'
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let tmp: string
let repo: string
let data: string
let cfg: Pick<ProjectConfig, 'pushAfterMerge' | 'repoPath' | 'mainBranch' | 'remote' | 'subRepos'>
let calls: string[][]
let events: NewEvent[]
let clock: ManualClock
/** 联网命令执行之前 */
let before: (cwd: string, args: readonly string[]) => Promise<void>

const at = (w: string): string => join(repo, w)
const up = (w: string): string => join(tmp, 'up', w === '.' ? 'main' : w)
const tip = (dir: string, ref = `refs/heads/${MAIN}`): string => {
  try {
    return git(dir, 'rev-parse', '--verify', '--quiet', ref)
  } catch {
    return ''
  }
}
/** 三个远端的工作分支现在停在哪 */
const remotes = (): string[] => ['.', WEB, API].map((w) => tip(up(w)))
const locals = (): string[] => ['.', WEB, API].map((w) => tip(at(w)))
async function commit(dir: string, file: string): Promise<string> {
  await writeFile(join(dir, file), `${file}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
  return tip(dir, 'HEAD')
}
async function make(w: string): Promise<void> {
  await mkdir(at(w), { recursive: true })
  git(at(w), 'init', '-q', '-b', MAIN)
  git(at(w), 'config', 'user.name', 'Test')
  git(at(w), 'config', 'user.email', 'test@example.invalid')
  await commit(at(w), 'a.txt')
  await mkdir(up(w), { recursive: true })
  git(up(w), 'init', '-q', ...(isRealGroup ? ['--bare'] : []), '-b', 'other')
  git(at(w), 'remote', 'add', 'origin', up(w))
}

function make1(): BranchPush {
  const g = realGit()
  const log = (fn: GitResultFn): GitResultFn => async (cwd, args) => {
    calls.push([...args])
    return fn(cwd, args)
  }
  const net = realNet(g)
  return new BranchPush({
    dir: data, cfg: () => cfg, git: log(g),
    net: async (cwd, args) => {
      await before(cwd, args)
      calls.push([...args])
      return net(cwd, args)
    },
    places: async () => ({ base: [repo], sessions: [] }),
    exists: async (p) => existsSync(p),
    appendEvent: async (e) => void events.push(e),
    appActor: 'flagship', onChange: () => undefined,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => undefined
  })
}
const states = (p: BranchPush): Record<string, RepoPush['state']> => Object.fromEntries((p.view().last?.repos ?? []).map((r) => [r.path ?? '.', r.state]))
const detail = (p: BranchPush, w: string): string => p.view().last?.repos.find((r) => (r.path ?? '.') === w)?.detail ?? ''
const pending = async (): Promise<unknown> => (JSON.parse(await readFile(join(data, 'branch-push.json'), 'utf8')) as { pending?: true }).pending
/** 合入一次，等推送做完 */
async function landed(p: BranchPush): Promise<void> {
  const n = p.view().last?.at
  clock.advance(1)
  await p.request()
  await waitFor(() => {
    expect(p.view()).toMatchObject({ running: false })
    expect(p.view().last?.at).not.toBe(n)
  })
}
const pushes = (): string[][] => calls.filter((a) => a[0] === 'push')

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-branch-push-')))
  repo = join(tmp, 'repo')
  data = join(tmp, 'data')
  await mkdir(data)
  for (const w of ['.', WEB, API]) await make(w)
  cfg = { pushAfterMerge: true, repoPath: repo, mainBranch: MAIN, subRepos: [{ path: API }, { path: WEB }] }
  calls = []
  events = []
  clock = manualClock()
  before = async () => undefined
})

describe('默认关闭', () => {
  it('合入后不联网、不运行任何 git 命令；重试也拒绝', async () => {
    for (const off of [undefined, false]) {
      cfg = { ...cfg, pushAfterMerge: off }
      const p = make1()
      await p.start()
      await p.request()
      await expect(p.retry()).rejects.toThrow('没有打开')
      expect([calls, events, p.view(), remotes()]).toEqual([[], [], { enabled: false, running: false }, ['', '', '']])
      p.stop()
    }
  })

  it('上次没推完、之后关掉了：打开项目时也不推', async () => {
    await writeFile(join(data, 'branch-push.json'), '{"pending":true}\n')
    cfg = { ...cfg, pushAfterMerge: undefined }
    await make1().start()
    await waitFor(async () => expect(await pending()).toBeUndefined())
    expect(calls).toEqual([])
  })
})

describe('推送', () => {
  both('远端没有这个分支就新建；之后只推领先的；从不强制，只推工作分支', async () => {
    git(at(WEB), 'branch', 'task/TK-1')
    git(at(WEB), 'branch', 'review/TK-1-1')
    if (isRealGroup) git(at(WEB), 'tag', '-a', 'v1', '-m', 'v1')
    git(at(WEB), 'config', 'push.followTags', 'true')
    const p = make1()
    await p.start()
    await landed(p)
    expect(states(p)).toEqual({ '.': 'pushed', [API]: 'pushed', [WEB]: 'pushed' })
    expect(remotes()).toEqual(locals())
    for (const w of ['.', WEB, API]) expect(git(up(w), 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${MAIN}`)
    expect(events).toEqual([{ actor: 'flagship', kind: 'notice', level: 'info', text: `已推送工作分支 ${MAIN}：主仓库、子仓库 ${API}、子仓库 ${WEB}` }])

    await commit(at(WEB), 'b.txt')
    calls = []
    await landed(p)
    expect(states(p)).toEqual({ '.': 'current', [API]: 'current', [WEB]: 'pushed' })
    expect(remotes()).toEqual(locals())
    // 推检查过的提交，没有任何强制或跳过钩子的参数
    expect(pushes()).toEqual([['push', '--no-follow-tags', '--no-recurse-submodules', 'origin', `${tip(at(WEB))}:refs/heads/${MAIN}`]])
    expect(await pending()).toBeUndefined()
  })

  it('没有新内容：不推，也不写时间线', async () => {
    const p = make1()
    await p.start()
    await landed(p)
    events = []
    await landed(p)
    expect([Object.values(states(p)), events]).toEqual([['current', 'current', 'current'], []])
  })

  it('用创建项目时选的远端；没有远端的跳过并写明；还没有工作分支、等决定原工作分支的不推', async () => {
    git(repo, 'remote', 'add', 'mine', up(WEB))
    cfg = { ...cfg, remote: 'mine', subRepos: [{ path: API, branch: 'next' }, { path: WEB }, { path: 'libs/none' }, { path: 'libs/new' }] }
    for (const w of ['libs/none', 'libs/new']) await make(w)
    git(at('libs/none'), 'config', '--unset', 'remote.origin.url')
    git(at('libs/none'), 'config', '--unset', 'remote.origin.fetch')
    git(at('libs/new'), 'branch', '-m', MAIN, 'start')
    cfg = { ...cfg, subRepos: cfg.subRepos?.filter((r) => r.path !== WEB) }
    const p = make1()
    await p.start()
    await landed(p)
    expect(states(p)).toEqual({ '.': 'pushed', [API]: 'skipped', 'libs/none': 'skipped', 'libs/new': 'current' })
    expect([detail(p, 'libs/none'), detail(p, 'libs/new')]).toEqual(['没有远端', `还没有工作分支 ${MAIN}`])
    expect([tip(up(WEB)), tip(up('.'))]).toEqual([tip(repo), ''])
    expect(events.map((e) => [e.kind, e.text])).toEqual([['notice', `已推送工作分支 ${MAIN}：主仓库；跳过、没有推送：子仓库 ${API}（以前填的工作分支 next 还等你决定怎么处理）、子仓库 libs/none（没有远端）`]])
  })

  it('推送时又有合入：接着再推一次，不会漏', async () => {
    const p = make1()
    await p.start()
    let first = true
    before = async (_cwd, args) => {
      if (args[0] !== 'push' || !first) return
      first = false
      await commit(repo, 'later.txt')
      await p.request()
    }
    await p.request()
    await waitFor(() => expect(remotes()).toEqual(locals()))
    await waitFor(() => expect(p.view().running).toBe(false))
    expect(git(up('.'), 'log', '--format=%s', MAIN).split('\n')[0]).toBe('add later.txt')
  })
})

describe('先全部查一遍', () => {
  both('一个仓库的远端有本地没有的提交：都不推，写明是哪个；同步后重试就都推上去', async () => {
    const p = make1()
    await p.start()
    await landed(p)
    const old = remotes()
    // 别人推进了 libs/web 的远端
    const other = join(tmp, 'other')
    await mkdir(other)
    git(other, 'init', '-q', '-b', 'x')
    git(other, 'config', 'user.name', 'Test')
    git(other, 'config', 'user.email', 'test@example.invalid')
    git(other, 'remote', 'add', 'origin', up(WEB))
    git(other, 'fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${MAIN}:refs/remotes/origin/${MAIN}`)
    git(other, 'switch', '-q', '-c', 'mine', `refs/remotes/origin/${MAIN}`)
    const theirs = await commit(other, 'theirs.txt')
    git(other, 'push', '--no-follow-tags', 'origin', `${theirs}:refs/heads/${MAIN}`)
    for (const w of ['.', WEB]) await commit(at(w), 'b.txt')
    calls = []
    events = []
    await landed(p)
    expect(states(p)).toEqual({ '.': 'held', [API]: 'current', [WEB]: 'failed' })
    expect(detail(p, WEB)).toBe(`远端 origin 的 ${MAIN} 有本地没有的 1 个提交，请先同步`)
    expect([pushes(), remotes()]).toEqual([[], [old[0], theirs, old[2]]])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message_to_user', text: expect.stringContaining(`- 子仓库 ${WEB}：远端 origin`) as string })

    // 同样的失败不再打扰，只记在时间线
    await landed(p)
    expect(events.map((e) => e.kind)).toEqual(['message_to_user', 'notice'])

    git(at(WEB), 'merge', '-q', '--no-ff', '-m', 'sync', `refs/remotes/origin/${MAIN}`)
    const n = p.view().last?.at
    clock.advance(1)
    await p.retry()
    await waitFor(() => expect(p.view().last?.at).not.toBe(n))
    expect(states(p)).toEqual({ '.': 'pushed', [API]: 'current', [WEB]: 'pushed' })
    expect(remotes()).toEqual(locals())
  })

  it('只是本地落后也不推；连不上远端、没有选定的远端：都不推并写明原因', async () => {
    const p = make1()
    await p.start()
    await landed(p)
    const old = remotes()
    await commit(repo, 'b.txt')
    git(at(WEB), 'commit', '-q', '--allow-empty', '-m', 'x')
    git(up(WEB), 'update-ref', `refs/heads/${MAIN}`, tip(at(WEB)))
    git(at(WEB), 'reset', '-q', '--hard', 'HEAD~1')
    await rename(up(API), `${up(API)}-gone`)
    calls = []
    await landed(p)
    expect(states(p)).toEqual({ '.': 'held', [API]: 'failed', [WEB]: 'failed' })
    expect(detail(p, API)).toContain('连不上远端 origin：')
    expect([pushes(), tip(up('.'))]).toEqual([[], old[0]])

    await rename(`${up(API)}-gone`, up(API))
    git(at(WEB), 'merge', '-q', '--ff-only', `refs/remotes/origin/${MAIN}`)
    cfg = { ...cfg, remote: 'mine' }
    await landed(p)
    expect(detail(p, '.')).toBe('没有名为 mine 的远端（现有：origin）')
    expect(pushes()).toEqual([])
  })

  it('找不到子仓库、目录读不了：都不推', async () => {
    await rm(at(API), { recursive: true })
    const p = make1()
    await p.start()
    await landed(p)
    expect(states(p)).toEqual({ '.': 'held', [API]: 'failed', [WEB]: 'held' })
    expect(remotes()).toEqual(['', '', ''])
  })
})

describe('推到一半', () => {
  it('一个被拒绝：其余照推，逐个写明；重试只补推没推上去的', async () => {
    const p = make1()
    await p.start()
    const fail = `To x\n ! [remote rejected] a -> ${MAIN} (pre-receive hook declined)\nerror: failed to push some refs to 'x'\n`
    let deny = true
    const net = (p as unknown as { d: { net: GitResultFn } }).d
    const real = net.net
    net.net = async (cwd, args) => (deny && args[0] === 'push' && cwd === at(WEB) ? { code: 1, stdout: '', stderr: `remote: 分支受保护\n${fail}` } : real(cwd, args))
    await landed(p)
    expect(states(p)).toEqual({ '.': 'pushed', [API]: 'pushed', [WEB]: 'failed' })
    expect(detail(p, WEB)).toBe('推不上去：pre-receive hook declined；分支受保护')
    expect(events[0]?.text).toBe(`工作分支 ${MAIN} 只推送了一部分，已合入的结果不受影响。\n- 子仓库 ${WEB}：推不上去：pre-receive hook declined；分支受保护\n- 已推送：主仓库、子仓库 ${API}\n\n处理好后，下次合入时会一起补推，也可以在「项目设置 → 合并检查 → 合入后推送工作分支」里点「重试」。`)
    deny = false
    calls = []
    await landed(p)
    expect([states(p), pushes()]).toEqual([{ '.': 'current', [API]: 'current', [WEB]: 'pushed' }, [expect.arrayContaining([`${tip(at(WEB))}:refs/heads/${MAIN}`])]])
    expect(remotes()).toEqual(locals())
  })

  it('推之前项目停止了：不再推，也不写结果；下次打开接着推完', async () => {
    const p = make1()
    await p.start()
    let stopped = (): void => undefined
    const reached = new Promise<void>((r) => (stopped = r))
    before = async (_cwd, args) => {
      if (args[0] !== 'push') return
      p.stop()
      stopped()
    }
    await p.request()
    await reached
    await waitFor(() => expect(p.view().running).toBe(false))
    expect([remotes().filter(Boolean).length, await pending(), events]).toEqual([1, true, []])
    before = async () => undefined
    const next = make1()
    await next.start()
    await waitFor(() => expect(remotes()).toEqual(locals()))
    await waitFor(() => expect(events).toHaveLength(1))
  })

  it('发布脚本正在运行：等它结束再推', async () => {
    const lock = join(repo, '.git', RELEASE_LOCK)
    await writeFile(lock, '')
    const p = make1()
    await p.start()
    await p.request()
    await waitFor(() => expect(p.view().waiting).toBe('等发布脚本结束'))
    expect([pushes(), remotes()]).toEqual([[], ['', '', '']])
    await rm(lock)
    await waitFor(() => expect(clock.pending()).toBeGreaterThan(0))
    clock.advance(5_000)
    await waitFor(() => expect(remotes()).toEqual(locals()))
    await waitFor(() => expect(p.view()).toMatchObject({ running: false }))
    expect(p.view().waiting).toBeUndefined()
  })
})

it('失败原因：取远端的说明，去掉地址里的密钥', () => {
  expect(pushReason("To https://u:secret@example.com/x\n ! [rejected]        a -> b (fetch first)\nerror: failed to push some refs to 'https://u:secret@example.com/x'\n")).toBe('fetch first')
  expect(pushReason("fatal: unable to access 'https://u:secret@example.com/x': Could not resolve host\n")).toBe("unable to access 'https://example.com/x': Could not resolve host")
  expect(pushReason('')).toBe('没有给出原因')
})
