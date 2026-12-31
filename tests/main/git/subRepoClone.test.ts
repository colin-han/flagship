import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { BACKUP_DIR, SWAP_FILE } from '../../../src/main/git/subRepoClone'
import { SubRepoService } from '../../../src/main/project/subRepoService'
import { both, isRealGroup, it } from '../../helpers/realGit'
import { branchOf, commit, git, head, subRepoProject, web, type SubRepoProject } from '../../helpers/subRepoProject'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

/** 会话目录里的独立克隆换成 worktree（docs/requirements/multi-repo.md §7）：不丢提交，工作区的文件不动。 */
const BRANCH = 'task/TK-1-item'
let p: SubRepoProject
let clone: string
let tip: string
const source = (): string => web(p.repo)
const convert = (svc = p.svc): Promise<void> => svc.convertClone('libs/web', 'worker-1')
const isClone = async (): Promise<boolean> => (await readdir(join(clone, '.git')).then(() => true, () => false))
const backups = (): Promise<string[]> => readdir(join(p.tmp, 'wts', BACKUP_DIR)).catch(() => [])
const worktrees = (): string => git(source(), 'worktree', 'list', '--porcelain')
/** 原样没动：还是独立克隆，分支、提交、没跟踪的文件都在，本体那边没有多出 worktree */
const expectUntouched = async (): Promise<void> => {
  expect([await isClone(), branchOf(clone), head(clone), await readFile(join(clone, '.env'), 'utf8')]).toEqual([true, BRANCH, tip, '本机的\n'])
  expect(worktrees().match(/^worktree /gm)).toHaveLength(1)
  expect([await backups(), existsSync(join(p.data, SWAP_FILE))]).toEqual([[], false])
}

beforeEach(async () => {
  p = await subRepoProject()
  clone = web(p.dir('worker-1'))
  await mkdir(join(clone, '..'), { recursive: true })
  await cp(source(), clone, { recursive: true })
  git(clone, 'switch', '-q', '-c', BRANCH, 'develop')
  tip = await commit(clone, 'b.txt')
  await writeFile(join(clone, '.env'), '本机的\n')
})
afterEach(async () => {
  // 换好后会在后台补齐各目录，等它做完再删
  if (existsSync(clone) && !(await isClone())) await p.svc.syncMounts()
  await rm(p.tmp, { recursive: true, force: true })
})

describe('换成 worktree', () => {
  both('提交都到了本体，停在原来的分支上，工作区的文件没变，旧的 .git 留备份', async () => {
    // 克隆自己的工作分支上也有没合入的提交；还有一个游离的标签
    git(clone, 'switch', '-q', 'develop')
    const onWork = await commit(clone, 'w.txt')
    git(clone, 'switch', '-q', BRANCH)
    const develop = git(source(), 'rev-parse', 'develop')
    expect((await p.svc.checkDirs(p.cfg.subRepos ?? []))[0]?.clones).toEqual([{ role: 'worker-1', name: 'worker-1' }])

    await convert()
    expect([await isClone(), branchOf(clone), head(clone), git(clone, 'status', '--porcelain')]).toEqual([false, BRANCH, tip, ''])
    expect(await readFile(join(clone, '.env'), 'utf8')).toBe('本机的\n')
    expect([git(source(), 'rev-parse', BRANCH), git(source(), 'rev-parse', 'clone/worker-1/develop'), git(source(), 'rev-parse', 'develop')]).toEqual([tip, onWork, develop])
    expect(git(source(), 'for-each-ref', 'refs/flagship-clone/')).toBe('')
    const [kept] = await backups()
    expect(existsSync(join(p.tmp, 'wts', BACKUP_DIR, kept as string, 'git', 'HEAD'))).toBe(true)
    expect(p.events.map((e) => e.text).join('\n')).toContain('clone/worker-1/develop')
    expect((await p.svc.checkDirs(p.cfg.subRepos ?? []))[0]?.clones).toBeUndefined()
  })

  it('本体已有同名分支：落后的快进，分叉的不覆盖、另起名字保留', async () => {
    git(source(), 'branch', BRANCH, 'develop')
    git(clone, 'switch', '-q', '-c', 'side', 'develop')
    const mineSide = await commit(clone, 's1.txt')
    git(clone, 'switch', '-q', BRANCH)
    git(source(), 'switch', '-q', '-c', 'side', 'develop')
    const theirs = await commit(source(), 's2.txt')
    git(source(), 'switch', '-q', 'other')
    await convert()
    expect([git(source(), 'rev-parse', BRANCH), git(source(), 'rev-parse', 'side'), git(source(), 'rev-parse', 'clone/worker-1/side')]).toEqual([tip, theirs, mineSide])
  })

  it('有未提交改动、没跟踪的文件、stash、没做完的合并：不换，写明原因', async () => {
    await writeFile(join(clone, 'new.txt'), 'x\n')
    await expect(convert()).rejects.toThrow('有 1 个文件的改动没提交（new.txt）')
    await rm(join(clone, 'new.txt'))
    git(clone, 'update-ref', 'refs/stash', 'HEAD')
    await expect(convert()).rejects.toThrow('git stash')
    git(clone, 'update-ref', '-d', 'refs/stash')
    await writeFile(join(clone, '.git', 'MERGE_HEAD'), `${tip}\n`)
    await expect(convert()).rejects.toThrow('没做完的合并')
    await rm(join(clone, '.git', 'MERGE_HEAD'))
    await expectUntouched()
  })

  it('取提交失败、换的中途失败：退回原样', async () => {
    const failing = (at: (args: readonly string[]) => boolean): SubRepoService =>
      new SubRepoService({ ...p.deps, git: async (cwd, args) => (at(args) ? { code: 1, stdout: '', stderr: 'fatal: boom' } : p.deps.git(cwd, args)) })
    await expect(convert(failing((a) => a[0] === 'fetch'))).rejects.toThrow('取不到它的提交：fatal: boom')
    await expectUntouched()
    // 取完核对时发现缺：不换
    await expect(convert(failing((a) => a[0] === 'branch' && a.includes(BRANCH)))).rejects.toThrow('建不出分支')
    await expectUntouched()
    for (const step of ['add', 'repair']) {
      let hit = false
      await expect(convert(failing((a) => a[0] === 'worktree' && a[1] === step && !hit && (hit = true)))).rejects.toThrow('已退回原样')
      await expectUntouched()
    }
    await convert()
    expect(head(clone)).toBe(tip)
  })

  it('会话正在工作、目录正在初始化：不换', async () => {
    p.busy.add('worker-1')
    await expect(convert()).rejects.toThrow('正在工作')
    p.busy.clear()
    let done = (): void => undefined
    const setup = p.setups.gate.run(p.dir('worker-1'), () => new Promise<void>((r) => (done = r)))
    await expect(convert()).rejects.toThrow('正在初始化')
    done()
    await setup
    await expectUntouched()
  })
})

describe('中途退出后重新打开项目', () => {
  /** 做到第几步时退出：0 = 建好了临时 worktree，1 = 旧的 .git 已移走，2 = 新的 .git 已放好 */
  const stopAt = async (step: number): Promise<string> => {
    const backup = join(p.tmp, 'wts', BACKUP_DIR, 'worker-1-libs-web-1')
    git(source(), 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', clone, `+refs/heads/${BRANCH}:refs/heads/${BRANCH}`)
    await mkdir(backup, { recursive: true })
    await writeFile(join(p.data, SWAP_FILE), JSON.stringify({ dir: clone, source: source(), backup, branch: BRANCH }))
    git(source(), 'worktree', 'add', '--no-checkout', '--detach', join(backup, 'wt'), tip)
    if (step >= 1) await rename(join(clone, '.git'), join(backup, 'git'))
    if (step >= 2) await rename(join(backup, 'wt', '.git'), join(clone, '.git'))
    return backup
  }

  both('还没换上：退回原样，可以重新换', async () => {
    for (const step of isRealGroup ? [1] : [0, 1]) {
      await stopAt(step)
      await p.svc.open()
      await expectUntouched()
    }
    expect(p.events.map((e) => e.text).join('\n')).toContain('已退回原样')
    if (isRealGroup) return
    await convert()
    expect([await isClone(), head(clone)]).toEqual([false, tip])
  })

  both('已经换上：接着做完', async () => {
    const backup = await stopAt(2)
    await p.svc.open()
    expect([await isClone(), branchOf(clone), head(clone), git(clone, 'status', '--porcelain')]).toEqual([false, BRANCH, tip, ''])
    expect([existsSync(join(backup, 'git', 'HEAD')), existsSync(join(backup, 'wt')), existsSync(join(p.data, SWAP_FILE))]).toEqual([true, false, false])
    expect(worktrees()).toContain(`worktree ${clone}\n`)
  })
})
