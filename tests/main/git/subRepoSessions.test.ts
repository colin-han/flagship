import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { MERGE_DIR_NAME } from '../../../src/shared/roles'
import { both, it } from '../../helpers/realGit'
import { branchOf, commit, git, head, session, subRepoProject, web, type SubRepoProject } from '../../helpers/subRepoProject'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

/** 会话目录里的子仓库（docs/requirements/multi-repo.md §2、§6）：初始化之前建好、接受任务时整理、旧项目过渡。 */
const BRANCH = 'task/TK-1-item'
let p: SubRepoProject
let mine: string
const claim = (over: { branch?: string; lastAssignee?: string } = {}, who = 'demo-worker-1'): Promise<string> => p.svc.prepareClaim({ branch: BRANCH, ...over }, who)
const told = (): string => p.events.map((e) => e.text ?? '').join('\n')

beforeEach(async () => {
  p = await subRepoProject()
  mine = web(p.dir('worker-1'))
})
afterEach(async () => {
  await rm(p.tmp, { recursive: true, force: true })
})

describe('先建子仓库，再跑初始化脚本', () => {
  /** 脚本缺子仓库时自己去建，还会多占一个分支 */
  const script = async (cwd: string): Promise<{ ok: true; logFile: string }> => {
    if (!existsSync(join(web(cwd), '.git'))) git(web(p.repo), 'worktree', 'add', '-q', '-b', 'made-by-script', web(cwd), 'develop')
    return { ok: true, logFile: '/l.log' }
  }
  const scriptMade = (): string => git(web(p.repo), 'branch', '--list', 'made-by-script')

  it('新建会话目录：脚本运行时已经在位，停在起点、不占用分支', async () => {
    p.cfg.worktreeSetup = { command: './setup.sh' }
    p.cfg.sessions = [...p.cfg.sessions, session('worker-3')]
    p.script = script
    const dir = p.dir('worker-3')
    await p.setups.ensure({ ensureWorktree: async () => (git(p.repo, 'worktree', 'add', '-q', '--detach', dir), 'created') }, p.cfg, session('worker-3'), { dir })
    expect([scriptMade(), branchOf(web(dir)), head(web(dir))]).toEqual(['', '', git(web(p.repo), 'rev-parse', 'develop')])
  })

  it('手动重跑、合并目录也一样；已有的内容不动', async () => {
    p.cfg.worktreeSetup = { command: './setup.sh' }
    p.script = script
    await p.setups.run(p.cfg, session('worker-1'), p.dir('worker-1'))
    await writeFile(join(mine, 'a.txt'), '改到一半\n')
    await p.setups.run(p.cfg, session('worker-1'), p.dir('worker-1'))
    const merge = p.dir(MERGE_DIR_NAME)
    git(p.repo, 'worktree', 'add', '-q', '--detach', merge)
    await p.setups.run(p.cfg, { role: MERGE_DIR_NAME }, merge)
    expect([scriptMade(), await readFile(join(mine, 'a.txt'), 'utf8'), existsSync(join(web(merge), 'a.txt'))]).toEqual(['', '改到一半\n', true])
  })

  it('整个搬过来的合并目录：子仓库登记的位置跟着改', async () => {
    p.cfg.worktreeSetup = { command: './setup.sh' }
    await p.svc.syncMounts()
    const merge = p.dir(MERGE_DIR_NAME)
    git(p.repo, 'worktree', 'move', p.dir('worker-2'), merge)
    await p.setups.run(p.cfg, { role: MERGE_DIR_NAME }, merge)
    expect(git(web(p.repo), 'worktree', 'list', '--porcelain')).toContain(`worktree ${web(merge)}\n`)
  })

  it('没有配初始化脚本：新建的会话目录里也有；没有子仓库的项目不变', async () => {
    const dir = p.dir('worker-3')
    const make = { ensureWorktree: async (): Promise<'created'> => (git(p.repo, 'worktree', 'add', '-q', '--detach', dir), 'created') }
    await p.setups.ensure(make, p.cfg, session('worker-3'), { dir })
    expect(existsSync(join(web(dir), 'a.txt'))).toBe(true)
    git(web(p.repo), 'worktree', 'remove', web(dir))
    git(p.repo, 'worktree', 'remove', dir)
    delete p.cfg.subRepos
    await p.setups.ensure(make, p.cfg, session('worker-3'), { dir })
    expect(existsSync(web(dir))).toBe(false)
  })
})

describe('接受任务时整理', () => {
  both('新任务更新到起点，缺的补上；接着做的切到已有的任务分支', async () => {
    const first = await claim()
    expect(first).toContain('起点 `develop`')
    expect([branchOf(mine), head(mine)]).toEqual(['', git(web(p.repo), 'rev-parse', 'develop')])
    const tip = await p.advance()
    expect(await claim()).toContain(`（${tip.slice(0, 7)}），已停在起点`)
    expect(head(mine)).toBe(tip)

    git(web(p.repo), 'branch', BRANCH, 'develop~1')
    expect(await claim()).toContain('在任务分支上')
    expect(branchOf(mine)).toBe(BRANCH)
  })

  it('没有工作分支：用远端默认分支；都没有时写明，不动', async () => {
    p.cfg.mainBranch = 'trunk'
    git(web(p.repo), 'worktree', 'add', '-q', '--detach', mine, 'develop')
    expect(await claim()).toContain('没有起点，**没有整理**；没有本地工作分支 trunk，也找不到 origin 的默认分支')
    const tip = await p.advance()
    git(web(p.repo), 'update-ref', 'refs/remotes/origin/main', tip)
    git(web(p.repo), 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    expect(await claim()).toContain('起点 `origin/main`')
    expect(head(mine)).toBe(tip)
  })

  it('有没提交的改动、提交不在任何分支上：不动，告诉 worker；提交在别的任务分支上的可以切走', async () => {
    await claim()
    const start = head(mine)
    await p.advance()
    await writeFile(join(mine, 'new.txt'), 'x\n')
    expect(await claim()).toContain('有 1 个文件的改动没提交（new.txt），没有动它')
    expect([head(mine), existsSync(join(mine, 'new.txt'))]).toEqual([start, true])

    git(mine, 'add', 'new.txt')
    git(mine, 'commit', '-q', '-m', 'loose')
    const loose = head(mine)
    expect(await claim()).toContain('不在任何分支上，没有动它')
    expect(head(mine)).toBe(loose)

    git(mine, 'switch', '-q', '-c', 'task/TK-9-x')
    expect(await claim()).toContain('已停在起点')
    expect([branchOf(mine), git(web(p.repo), 'rev-parse', 'task/TK-9-x')]).toEqual(['', loose])
  })

  both('要检出的文件和本机被忽略的文件重名：不覆盖', async () => {
    await claim()
    git(web(p.repo), 'switch', '-q', 'develop')
    await writeFile(join(web(p.repo), '.gitignore'), '')
    await commit(web(p.repo), '.env', '入库的')
    git(web(p.repo), 'switch', '-q', 'other')
    await writeFile(join(mine, '.env'), '本机的\n')
    expect(await claim()).toContain('git 拒绝切换')
    expect(await readFile(join(mine, '.env'), 'utf8')).toBe('本机的\n')
  })

  both('任务换人：先把原会话目录切开；有没提交的改动时不动并写明', async () => {
    const old = web(p.dir('worker-2'))
    await claim({}, 'demo-worker-2')
    git(old, 'switch', '-q', '-c', BRANCH)
    const tip = await commit(old, 'b.txt')
    await writeFile(join(old, 'b.txt'), '还没提交\n')
    const refused = await claim({ lastAssignee: 'demo-worker-2' })
    expect(refused).toContain('任务分支还检出在 worker-2 的目录里')
    expect([branchOf(old), await readFile(join(old, 'b.txt'), 'utf8')]).toEqual([BRANCH, '还没提交\n'])

    git(old, 'checkout', '-q', '--', 'b.txt')
    expect(await claim({ lastAssignee: 'demo-worker-2' })).toContain('在任务分支上')
    expect([branchOf(old), head(old), branchOf(mine), head(mine)]).toEqual(['', tip, BRANCH, tip])
  })

  it('原会话目录里的子仓库已经没了、只剩登记：清掉登记后照常切换', async () => {
    const old = web(p.dir('worker-2'))
    git(web(p.repo), 'worktree', 'add', '-q', '-b', BRANCH, old, 'develop')
    await rm(old, { recursive: true })
    expect(await claim({ lastAssignee: 'demo-worker-2' })).toContain('在任务分支上')
    expect(branchOf(mine)).toBe(BRANCH)
  })

  it('任务分支检出在 app 不管的目录里：不动', async () => {
    const own = join(p.tmp, 'elsewhere')
    git(web(p.repo), 'worktree', 'add', '-q', '-b', BRANCH, own, 'develop')
    expect(await claim()).toContain('app 不动那个目录')
    expect(branchOf(own)).toBe(BRANCH)
  })

  it('目录正在初始化：不整理，提示稍后再调；没有子仓库、没有任务分支时不多说', async () => {
    let done = (): void => undefined
    const setup = p.setups.gate.run(p.dir('worker-1'), () => new Promise<void>((r) => (done = r)))
    await waitFor(() => expect(p.setups.gate.busy(p.dir('worker-1'))).toBe(true))
    expect(await claim()).toContain('正在初始化')
    expect(existsSync(mine)).toBe(false)
    done()
    await setup
    expect(await p.svc.prepareClaim({}, 'demo-worker-1')).toBe('')
    delete p.cfg.subRepos
    expect(await claim()).toBe('')
  })
})

describe('已有项目过渡：检出着工作分支的目录', () => {
  it('没有改动就切开，停在原来的提交上；有改动、会话正在工作时不动', async () => {
    git(web(p.repo), 'worktree', 'add', '-q', mine, 'develop')
    const at = head(mine)
    await writeFile(join(mine, 'a.txt'), '改了\n')
    await p.svc.syncMounts()
    expect([branchOf(mine), told()]).toEqual(['develop', expect.stringContaining('检出着工作分支 develop')])
    git(mine, 'checkout', '-q', '--', 'a.txt')
    p.busy.add('worker-1')
    await p.svc.syncMounts()
    expect(branchOf(mine)).toBe('develop')
    p.busy.clear()
    await p.svc.syncMounts()
    expect([branchOf(mine), head(mine)]).toEqual(['', at])
  })

  it('仓库目录里检出着什么都不动；停在任务分支上的也不动', async () => {
    git(web(p.repo), 'switch', '-q', 'develop')
    git(web(p.repo), 'worktree', 'add', '-q', '-b', BRANCH, mine)
    await p.svc.syncMounts()
    expect([branchOf(web(p.repo)), branchOf(mine)]).toEqual(['develop', BRANCH])
  })

  it('主工作目录和仓库目录不是同一个：主工作目录里的切开，之后跟着起点更新', async () => {
    const main = join(p.tmp, 'main')
    git(p.repo, 'worktree', 'add', '-q', '--detach', main)
    git(web(p.repo), 'worktree', 'add', '-q', web(main), 'develop')
    p.deps.mainDir = async () => main
    await p.svc.syncMounts()
    expect(branchOf(web(main))).toBe('')
    const tip = await p.advance()
    await p.svc.syncMounts()
    expect(head(web(main))).toBe(tip)
  })
})
