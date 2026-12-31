import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GitResultFn } from '../../../src/main/git/integrationDir'
import { registrationCheck, type SubRepoPlaces } from '../../../src/main/git/subRepoMerge'

/**
 * 登记子仓库前的核对（TK-702）：只提示，复用 mounted / sharedRepo 的规则。假 git，不启动真实进程。
 * 目录与路径都是占位的（/repo、worker 名 worker-1 / worker-2），不写任何真实项目。
 */

const REPO = 'libs/web'

interface Stub {
  /** 有 git 仓库的目录 */
  repos: Set<string>
  /** 仓库的分支 */
  branches: Map<string, Set<string>>
  /** 查询直接失败的目录 */
  failing: Set<string>
}

/** 按目录回答 rev-parse：--show-toplevel / --git-common-dir 与分支是否存在；其余命令不应出现 */
function stubGit(s: Stub): GitResultFn {
  return async (cwd, args) => {
    if (s.failing.has(cwd)) return { code: 128, stdout: '', stderr: 'fatal: boom' }
    if (args.includes('--show-toplevel')) {
      if (!s.repos.has(cwd)) return { code: 128, stdout: '', stderr: 'fatal: not a git repository' }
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
  // 目录都建出来；有没有 git 仓库由假 git 的 repos 决定（没有的回答「不是 git 仓库」）
  for (const d of [join(main, REPO), join(w1, REPO), join(w2, REPO)]) await mkdir(d, { recursive: true })
  places = { base: [main], sessions: [w1, w2] }
}

const stub = (over: Partial<Stub> = {}): Stub => ({
  repos: new Set([join(main, REPO), join(w1, REPO)]),
  branches: new Map([[join(main, REPO), new Set(['main'])]]),
  failing: new Set(),
  ...over
})

describe('登记子仓库前的核对（TK-702）', () => {
  it('共用仓库有工作分支、worker-2 目录缺仓库：只提示缺的那个 worker', async () => {
    await setup()
    const git = stubGit(stub())
    const r = await registrationCheck(git, places, workers(), { path: REPO }, 'main')
    expect(r).toEqual({ problems: ['这些 worker 目录里缺这个仓库：worker-2'] })
  })

  it('所有目录都有仓库、工作分支也在：没有问题，不显示提示', async () => {
    await setup()
    const git = stubGit(stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]) }))
    expect(await registrationCheck(git, places, workers(), { path: REPO }, 'main')).toEqual({ problems: [] })
  })

  it('共用仓库里没有这个工作分支：列出分支名', async () => {
    await setup()
    const git = stubGit(stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]) }))
    const r = await registrationCheck(git, places, workers(), { path: REPO, branch: 'feat-x' }, 'main')
    expect(r).toEqual({ problems: ['共用的仓库里没有工作分支 `feat-x`'] })
  })

  it('某个 worker 目录里缺这个仓库：写明是哪一个', async () => {
    await setup()
    const git = stubGit(stub())
    const r = await registrationCheck(git, places, workers(), { path: REPO }, 'main')
    expect(r.problems).toEqual(['这些 worker 目录里缺这个仓库：worker-2'])
    expect(r.unknown).toBeUndefined()
  })

  it('找不到共用的仓库：各目录都是独立克隆、主工作目录没有它', async () => {
    await setup()
    const git = stubGit(stub({ repos: new Set([join(w1, REPO), join(w2, REPO)]), branches: new Map() }))
    const r = await registrationCheck(git, places, workers(), { path: REPO }, 'main')
    expect(r.problems).toContain('找不到共用的仓库：主工作目录里没有它，各会话目录里的都是独立克隆，没法核对合入')
    expect(r.unknown).toBeUndefined()
  })

  it('改了工作分支后，提示按新的分支更新', async () => {
    await setup()
    const git = stubGit(stub({ repos: new Set([join(main, REPO), join(w1, REPO), join(w2, REPO)]), branches: new Map([[join(main, REPO), new Set(['main', 'feat-y'])]]) }))
    expect(await registrationCheck(git, places, workers(), { path: REPO, branch: 'feat-x' }, 'main')).toEqual({ problems: ['共用的仓库里没有工作分支 `feat-x`'] })
    expect(await registrationCheck(git, places, workers(), { path: REPO, branch: 'feat-y' }, 'main')).toEqual({ problems: [] })
  })

  it('查询失败：显示「查不了」和原因，不当作没问题', async () => {
    await setup()
    const git = stubGit(stub({ failing: new Set([join(main, REPO)]) }))
    const r = await registrationCheck(git, places, workers(), { path: REPO }, 'main')
    expect(r.unknown).toContain('查不了共用的仓库')
    expect(r.unknown).toContain('boom')
    expect(r.problems).not.toContain('找不到共用的仓库：主工作目录里没有它，各会话目录里的都是独立克隆，没法核对合入')
  })
})
