import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GitResultFn } from '../../../src/main/git/integrationDir'
import { registrationCheck, type SubRepoPlaces } from '../../../src/main/git/subRepoMerge'

/**
 * 登记子仓库前的核对（TK-702 / TK-705）：只提示，复用 mounted / sharedRepo 的规则。假 git，不启动真实进程。
 * 目录与路径都是占位的（/repo、worker 名 worker-1 / worker-2），不写任何真实项目。
 */

const REPO = 'libs/web'
/** 假 git 报「不是仓库」时用的文案：默认英文，本地化用例里换成其他语言 */
const NOT_REPO_TEXT = 'fatal: not a git repository (or any of the parent directories): .git'

interface Stub {
  /** 有 git 仓库的目录 */
  repos: Set<string>
  /** 仓库的分支 */
  branches: Map<string, Set<string>>
  /** 查询直接失败的目录（失败时它本身是个仓库，有 .git） */
  failing: Set<string>
  notRepoText?: string
}

/** 按目录回答 rev-parse：--show-toplevel / --git-common-dir 与分支是否存在；其余命令不应出现 */
function stubGit(s: Stub): GitResultFn {
  return async (cwd, args) => {
    if (s.failing.has(cwd)) return { code: 128, stdout: '', stderr: 'fatal: boom' }
    if (args.includes('--show-toplevel')) {
      if (!s.repos.has(cwd)) return { code: 128, stdout: '', stderr: s.notRepoText ?? NOT_REPO_TEXT }
      return { code: 0, stdout: `${cwd}\n${join(cwd, '.git')}\n`, stderr: '' }
    }
    if (args[0] === 'rev-parse' && args.includes('--verify')) {
      const ref = String(args[args.length - 1])
      const branch = ref.replace('refs/heads/', '')
      return s.branches.get(cwd)?.has(branch) ? { code: 0, stdout: 'abc\n', stderr: '' } : { code: 1, stdout: '', stderr: '' }
    }
    throw new Error(`假 git 没有准备：${args.join(' ')}`)
  }
}

let tmp: string
let main: string
let w1: string
let w2: string
let places: SubRepoPlaces
const workers = (): Array<{ role: string; dir: string }> => [
  { role: 'worker-1', dir: w1 },
  { role: 'worker-2', dir: w2 }
]

async function setup(): Promise<void> {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-registration-')))
  main = join(tmp, 'main')
  w1 = join(tmp, 'wts', 'worker-1')
  w2 = join(tmp, 'wts', 'worker-2')
  // 目录都建出来；是不是 git 仓库由假 git 的 repos 决定，并按它写上 .git（mounted 据此区分「没有仓库」与「查询失败」）
  for (const d of [join(main, REPO), join(w1, REPO), join(w2, REPO)]) await mkdir(d, { recursive: true })
  places = { base: [main], sessions: [w1, w2] }
}

/** 按假 git 的设定，在有仓库或查询会失败的目录里放 .git */
async function materialize(s: Stub): Promise<void> {
  for (const d of new Set([...s.repos, ...s.failing])) await writeFile(join(d, '.git'), 'gitdir: fake\n')
}

const stub = (over: Partial<Stub> = {}): Stub => ({
  repos: new Set([join(main, REPO), join(w1, REPO)]),
  branches: new Map([[join(main, REPO), new Set(['main'])]]),
  failing: new Set(),
  ...over
})

/** 准备目录与假 git，再执行核对 */
async function check(s: Stub, repo: { path: string; branch?: string } = { path: REPO }): Promise<Awaited<ReturnType<typeof registrationCheck>>> {
  await materialize(s)
  return registrationCheck(stubGit(s), places, workers(), repo, 'main')
}

describe('登记子仓库前的核对（TK-702 / TK-705）', () => {
  it('共用仓库有工作分支，但 worker-2 目录缺这个仓库：只写明缺的 worker', async () => {
    await setup()
    expect(await check(stub())).toEqual({ problems: ['这些 worker 目录里缺这个仓库：worker-2'] })
  })

  it('所有目录都有仓库、工作分支也在：没有问题，不显示提示', async () => {
    await setup()
    expect(await check(stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]) }))).toEqual({ problems: [] })
  })

  it('共用仓库里没有这个工作分支：列出分支名', async () => {
    await setup()
    const s = stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]) })
    expect(await check(s, { path: REPO, branch: 'feat-x' })).toEqual({ problems: ['共用的仓库里没有工作分支 `feat-x`'] })
  })

  it('找不到共用的仓库：各目录都是独立克隆、主工作目录没有它', async () => {
    await setup()
    const r = await check(stub({ repos: new Set([join(w1, REPO), join(w2, REPO)]), branches: new Map() }))
    expect(r.problems).toContain('找不到共用的仓库：主工作目录里没有它，各会话目录里的都是独立克隆，没法核对合入')
    expect(r.unknown).toBeUndefined()
  })

  it('改了工作分支后，提示按新的分支更新', async () => {
    await setup()
    const s = stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]), branches: new Map([[join(main, REPO), new Set(['main', 'feat-y'])]]) })
    expect(await check(s, { path: REPO, branch: 'feat-x' })).toEqual({ problems: ['共用的仓库里没有工作分支 `feat-x`'] })
    expect(await check(s, { path: REPO, branch: 'feat-y' })).toEqual({ problems: [] })
  })

  it('缺仓库的 worker 目录补得了：改为保存后自动补建；目录还没建出来的同样（TK-706）', async () => {
    await setup()
    await writeFile(join(w2, '.git'), 'gitdir: fake\n')
    expect(await check(stub())).toEqual({ problems: [], willMount: ['worker-2'] })
    await rm(w2, { recursive: true })
    expect(await check(stub())).toEqual({ problems: [], willMount: ['worker-2'] })
  })

  it('补不了的照旧写明（TK-706）：没有工作分支、目标位置有别的内容', async () => {
    await setup()
    await writeFile(join(w2, '.git'), 'gitdir: fake\n')
    expect((await check(stub(), { path: REPO, branch: 'feat-x' })).willMount).toBeUndefined()
    await writeFile(join(w2, REPO, 'mine.txt'), '别动\n')
    expect(await check(stub())).toEqual({ problems: ['这些 worker 目录里缺这个仓库：worker-2'] })
  })

  it('查询失败：显示「查不了」和原因，不当作没问题', async () => {
    await setup()
    const r = await check(stub({ failing: new Set([join(main, REPO)]) }))
    expect(r.unknown).toContain('查不了共用的仓库')
    expect(r.unknown).toContain('boom')
    expect(r.problems).not.toContain('找不到共用的仓库：主工作目录里没有它，各会话目录里的都是独立克隆，没法核对合入')
  })

  it('git 输出是其他语言时，缺仓库仍按缺处理，不显示成「查不了」', async () => {
    await setup()
    const r = await check(stub({ notRepoText: '致命错误：不是 git 仓库' }))
    expect(r.problems).toEqual(['这些 worker 目录里缺这个仓库：worker-2'])
    expect(r.unknown).toBeUndefined()
  })

  it('目录里有 .git 但 git 查询失败：算查不了，不算缺仓库', async () => {
    await setup()
    const r = await check(stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]), failing: new Set([join(w2, REPO)]) }))
    expect(r.problems).toEqual([])
    expect(r.unknown).toContain('查不了 worker-2 目录')
  })
})
