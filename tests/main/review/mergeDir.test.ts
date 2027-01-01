import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { sessionWorktreeDirs } from '../../../src/main/git/projectArchive'
import { ownedDirs, projectWorktreeDirs, removeWorktrees } from '../../../src/main/git/projectCleanup'
import { MERGE_DIR_FILE, MergeDirectory, type MergeDirDeps } from '../../../src/main/review/mergeDir'
import { nameTaken, ownedAppDirs } from '../../../src/main/git/appDirs'
import type { SessionConfig } from '../../../src/shared/types'

/** 合并目录（D-161 改进一）：reviewer → merge。 */
let tmp: string
let repo: string
let root: string
let data: string
let on: boolean
let sessions: SessionConfig[]
let busy: string | undefined
let setups: string[]
let created: string[]
let logs: string[]

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const at = (name: string): string => path.join(root, name)
const cfg = (): { worktreeRoot: string; sessions: SessionConfig[] } => ({ worktreeRoot: root, sessions })
const phase = async (): Promise<string | undefined> => fs.readFile(path.join(data, MERGE_DIR_FILE), 'utf8').then((t) => (JSON.parse(t) as { phase: string }).phase, () => undefined)
const listed = (): string[] => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => path.basename(l.slice(9))).sort()
/** 与会话启动时一样：检出停靠分支，没有就从主工作分支建 */
const add = (name: string): void => void git(repo, 'worktree', 'add', '-q', ...(git(repo, 'branch', '--list', `demo/${name}`) === '' ? ['-b', `demo/${name}`, at(name), 'develop'] : [at(name), `demo/${name}`]))

/** 一次「启动」 */
const boot = (over: Partial<MergeDirDeps> = {}): MergeDirectory =>
  new MergeDirectory({
    dir: data,
    wanted: () => on && !nameTaken(cfg(), 'merge'),
    repo: () => repo,
    mainBranch: () => 'develop',
    pathOf: async (n) => at(n),
    git: realGit(),
    exists: async (p) => existsSync(p),
    inUse: async () => busy,
    ensure: async (n) => {
      if (existsSync(at(n))) return { created: false }
      add(n)
      created.push(n)
      return { created: true }
    },
    setup: async (d) => (setups.push(path.basename(d)), undefined),
    log: (m) => void logs.push(m),
    ...over
  })
const failMove: MergeDirDeps['git'] = async (cwd, args) => (args[1] === 'move' ? { code: 128, stdout: '', stderr: 'fatal: 搬不了' } : realGit()(cwd, args))

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'merge-dir-')))
  ;[repo, root, data] = ['repo', 'wts', 'data'].map((d) => path.join(tmp, d))
  for (const d of [repo, root, data]) await fs.mkdir(d)
  git(repo, 'init', '-q', '-b', 'develop')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'user.name', 'test')
  await fs.writeFile(path.join(repo, 'a.txt'), 'a\n')
  await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'init')
  on = true
  sessions = [{ role: 'reviewer', model: 's', cwd: 'worktree', modelProvider: 'x' }]
  busy = undefined
  setups = []
  created = []
  logs = []
})
afterEach(() => fs.rm(tmp, { recursive: true, force: true }))

const withDeps = async (): Promise<void> => {
  add('reviewer')
  await fs.mkdir(path.join(at('reviewer'), 'node_modules'))
  await fs.writeFile(path.join(at('reviewer'), 'node_modules', 'x'), '1')
}

describe('搬目录', () => {
  it('正常搬：依赖留着，重新初始化一次；之后直接用，不再动', async () => {
    await withDeps()
    const m = boot()
    expect(await m.locate()).toBe(at('reviewer')) // 只看位置时不搬
    expect(await m.prepare()).toBe(at('merge'))
    expect([existsSync(at('reviewer')), existsSync(path.join(at('merge'), 'node_modules', 'x')), listed()]).toEqual([false, true, ['merge', 'repo']])
    expect(git(at('merge'), 'branch', '--show-current')).toBe('')
    expect([await m.prepare(), await m.locate(), await phase(), setups, created]).toEqual([at('merge'), at('merge'), 'ready', ['merge'], []])
  })

  it('没有原来的目录：直接建 merge', async () => {
    expect(await boot().prepare()).toBe(at('merge'))
    expect([created, setups, await phase()]).toEqual([['merge'], [], 'ready'])
  })

  it('有进程在用、有未提交改动、停在合并临时分支上：都不搬，继续用原来的；原因只记一次，解除后再搬', async () => {
    await withDeps()
    const m = boot()
    busy = '有进程在用这个目录（pid 1）'
    expect([await m.prepare(), await m.prepare()]).toEqual([at('reviewer'), at('reviewer')])
    expect(logs).toEqual([`[app 合并] 继续用 ${at('reviewer')}：${busy}`])
    busy = undefined
    await fs.writeFile(path.join(at('reviewer'), 'wip.txt'), 'x')
    expect(await m.prepare()).toBe(at('reviewer'))
    expect(existsSync(path.join(at('reviewer'), 'wip.txt'))).toBe(true)
    await fs.rm(path.join(at('reviewer'), 'wip.txt'))
    git(at('reviewer'), 'switch', '-q', '-c', 'review/TK-1-20260101000000')
    expect(await m.prepare()).toBe(at('reviewer'))
    expect(await phase()).toBeUndefined()
    git(at('reviewer'), 'switch', '-q', '--detach')
    expect(await m.prepare()).toBe(at('merge'))
  })

  it('搬失败：继续用原来的目录，下次再试', async () => {
    await withDeps()
    expect(await boot({ git: failMove }).prepare()).toBe(at('reviewer'))
    expect(logs[0]).toContain('搬不了')
    expect([await phase(), listed(), setups]).toEqual([undefined, ['repo', 'reviewer'], []])
    expect(await boot().prepare()).toBe(at('merge'))
  })

  it('merge 已被占用（不是 app 建的）：不碰它，用原来的目录，没有就建', async () => {
    add('merge')
    expect(await boot().prepare()).toBe(at('reviewer'))
    expect(created).toEqual(['reviewer'])
    expect(await boot().locate()).toBe(at('reviewer'))
    expect(ownedAppDirs(data, cfg())).toEqual([])
  })

  it('已有会话恰好叫 merge：用原来的目录', async () => {
    await withDeps()
    sessions.push({ role: 'merge', model: 's', cwd: 'worktree', modelProvider: 'x' })
    expect([await boot().prepare(), await boot().locate()]).toEqual([at('reviewer'), at('reviewer')])
    expect(existsSync(at('merge'))).toBe(false)
  })
})

describe('搬到一半退出，重启后接着做', () => {
  const pending = (): Promise<void> => fs.writeFile(path.join(data, MERGE_DIR_FILE), '{"phase":"pending"}\n')

  it('还没改目录名：重新搬', async () => {
    await withDeps()
    await pending()
    expect(await boot().locate()).toBe(at('reviewer'))
    expect(await boot().prepare()).toBe(at('merge'))
    expect(created).toEqual([])
  })

  it('目录名已改、登记没改：认出实际位置并补上登记，不重复建', async () => {
    await withDeps()
    await pending()
    await fs.rename(at('reviewer'), at('merge'))
    expect(await boot().locate()).toBe(at('merge'))
    expect(listed()).toEqual(['merge', 'repo'])
    expect(await boot().prepare()).toBe(at('merge'))
    expect([created, setups, await phase()]).toEqual([[], ['merge'], 'ready'])
  })

  it('搬完了、还没初始化完：重新初始化', async () => {
    await withDeps()
    await expect(boot({ setup: async () => Promise.reject(new Error('app 退出')) }).prepare()).rejects.toThrow('app 退出')
    expect(await phase()).toBe('pending')
    expect(await boot().prepare()).toBe(at('merge'))
    expect([setups, await phase()]).toEqual([['merge'], 'ready'])
  })
})

describe('依赖变了或上次初始化失败就重装', () => {
  const commit = async (rel: string): Promise<void> => {
    await fs.mkdir(path.dirname(path.join(repo, rel)), { recursive: true })
    await fs.writeFile(path.join(repo, rel), `${rel}\n`)
    git(repo, 'add', rel)
    git(repo, 'commit', '-qm', rel)
  }

  it('主工作分支改了依赖清单或 patches/：下次使用前停到最新提交上重装', async () => {
    await boot().prepare()
    await commit('src/a.ts')
    await boot().prepare()
    expect(setups).toEqual([])
    await commit('package.json')
    await boot().prepare()
    expect(setups).toEqual(['merge'])
    expect(git(at('merge'), 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'develop'))
    await commit('patches/dep+1.0.0.patch')
    await boot().prepare()
    await boot().prepare()
    expect(setups).toEqual(['merge', 'merge'])
  })

  it('初始化失败：这次照常使用，下次重装', async () => {
    await withDeps()
    expect(await boot({ setup: async () => '装不上' }).prepare()).toBe(at('merge'))
    expect(await boot().prepare()).toBe(at('merge'))
    await boot().prepare()
    expect(setups).toEqual(['merge'])
  })

  it('新建时初始化失败：下次重装', async () => {
    await boot({ ensure: async (n) => (add(n), { created: true, failed: '装不上' }) }).prepare()
    await boot().prepare()
    expect(setups).toEqual(['merge'])
  })

  it('试合并进来的内容改了依赖：当场重装，之后回到主工作分支时再装一次', async () => {
    const m = boot()
    await m.prepare()
    await m.refresh(at('merge'), ['src/a.ts'])
    expect(setups).toEqual([])
    await m.refresh(at('merge'), ['yarn.lock'])
    expect(setups).toEqual(['merge'])
    await m.prepare()
    expect(setups).toEqual(['merge', 'merge'])
  })

  it('有未提交的改动、停在合并临时分支上：不动目录，下次再装', async () => {
    await boot().prepare()
    await commit('package.json')
    await fs.writeFile(path.join(at('merge'), 'a.txt'), '改了\n')
    await boot().prepare()
    await fs.writeFile(path.join(at('merge'), 'a.txt'), 'a\n')
    git(at('merge'), 'switch', '-q', '-c', 'review/TK-1-20260101000000')
    await boot().prepare()
    expect(setups).toEqual([])
    git(at('merge'), 'switch', '-q', '--detach')
    await boot().prepare()
    expect(setups).toEqual(['merge'])
  })

  it('以前登记的 ready（没记装到哪个提交）：直接接着用，重装一次', async () => {
    await boot().prepare()
    await fs.writeFile(path.join(data, MERGE_DIR_FILE), '{"phase":"ready"}\n')
    expect(await boot().prepare()).toBe(at('merge'))
    await boot().prepare()
    expect([setups, created]).toEqual([['merge'], ['merge']])
  })
})

describe('开关', () => {
  it('没打开「app 自动合并」：一直是 reviewer 目录，不搬', async () => {
    on = false
    await withDeps()
    expect([await boot().prepare(), await boot().locate()]).toEqual([at('reviewer'), at('reviewer')])
    expect([listed(), await phase(), setups]).toEqual([['repo', 'reviewer'], undefined, []])
    expect(git(at('reviewer'), 'branch', '--show-current')).toBe('demo/reviewer')
  })

  it('来回切换：关掉后 reviewer 能在自己的停靠分支上重建，merge 留着；再打开接着用 merge', async () => {
    await withDeps()
    await boot().prepare()
    on = false
    expect(await boot().locate()).toBe(at('reviewer'))
    add('reviewer') // reviewer 会话启动
    expect(git(at('reviewer'), 'branch', '--show-current')).toBe('demo/reviewer')
    expect(existsSync(at('merge'))).toBe(true)
    on = true
    expect([await boot().prepare(), await boot().locate()]).toEqual([at('merge'), at('merge')])
    expect(listed()).toEqual(['merge', 'repo', 'reviewer'])
  })
})

it('清理与归档包含 app 建的合并目录；有未提交改动的不删', async () => {
  await boot().prepare()
  const mine = ownedAppDirs(data, cfg())[0]?.dir
  expect(mine).toBe(at('merge'))
  expect(projectWorktreeDirs(cfg(), ownedDirs(data, cfg()))).toContain(at('merge'))
  expect(sessionWorktreeDirs(cfg(), data)).toContainEqual({ role: 'merge', dir: at('merge') })
  await fs.writeFile(path.join(at('merge'), 'wip.txt'), 'x')
  expect(await removeWorktrees(repo, [at('merge')])).toMatchObject([{ ok: false }])
  await fs.rm(path.join(at('merge'), 'wip.txt'))
  expect(await removeWorktrees(repo, [at('merge')])).toMatchObject([{ ok: true }])
})

it('清理与归档包含父任务目录；已经删掉的只留给费用统计', async () => {
  await fs.writeFile(path.join(data, 'parent-dirs.json'), JSON.stringify({ 'TK-1': { setupAt: 'x' }, 'TK-2': { gone: true } }))
  expect(ownedAppDirs(data, cfg(), { groups: ['parent'] })).toEqual([{ role: 'parent-TK-1', dir: at('parent-TK-1') }])
  expect(ownedAppDirs(data, cfg(), { gone: true, groups: ['parent'] }).map((x) => x.role)).toEqual(['parent-TK-1', 'parent-TK-2'])
  expect(projectWorktreeDirs(cfg(), ownedDirs(data, cfg()))).toContain(at('parent-TK-1'))
  expect(sessionWorktreeDirs(cfg(), data)).toContainEqual({ role: 'parent-TK-1', dir: at('parent-TK-1') })
})
