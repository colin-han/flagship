import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import { PlanError, validateArchivePlan, within, type PlanScope } from '../../../src/main/git/archivePlan'
import { both, it } from '../../helpers/realGit'

// 真实（临时）git 仓库：check-ignore / ls-files 的行为以真实 git 为准。
vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let wt: string
let claude: string
let outside: string
let scope: PlanScope

const it_ = (p: string, reason = '理由'): { path: string; reason: string } => ({ path: p, reason })

/** 期望抛出 PlanError，并返回问题列表。 */
async function problems(p: Promise<unknown>): Promise<string[]> {
  try {
    await p
  } catch (e) {
    if (e instanceof PlanError) return e.problems
    throw e
  }
  throw new Error('应当被拒绝')
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-plan-')))
  repo = path.join(tmp, 'repo')
  wt = path.join(tmp, 'repo-worktrees', 'worker-1')
  claude = path.join(tmp, 'home', '.claude', 'projects', '-repo')
  outside = path.join(tmp, 'elsewhere')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await fs.writeFile(path.join(repo, '.gitignore'), 'logs/\nnode_modules/\n*.tmp\n')
  await fs.mkdir(path.join(repo, 'src'))
  await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'x\n')
  await fs.mkdir(path.join(repo, 'cache'))
  await fs.writeFile(path.join(repo, 'cache', 'tracked.txt'), 't\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-m', 'init')
  // 被忽略的运行数据
  await fs.mkdir(path.join(repo, 'logs'))
  await fs.writeFile(path.join(repo, 'logs', 'app.log'), 'log\n')
  await fs.writeFile(path.join(repo, 'build.tmp'), 'tmp\n')
  // 被忽略的目录里有已跟踪文件：强制跟踪进来
  await fs.writeFile(path.join(repo, 'cache', 'x.tmp'), 'x\n')
  await git(repo, 'worktree', 'add', '-b', 'task/TK-1', wt)
  await fs.mkdir(path.join(wt, 'node_modules', 'pkg'), { recursive: true })
  await fs.writeFile(path.join(wt, 'node_modules', 'pkg', 'index.js'), '1\n')
  await fs.mkdir(claude, { recursive: true })
  await fs.writeFile(path.join(claude, 's.jsonl'), '{}\n')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'secret.txt'), 's\n')
  scope = { repoPath: repo, worktreeDirs: [wt], claudeDirs: [claude] }
})

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('归档清单白名单', () => {
  it('within：等于或在其下', () => {
    expect(within('/a/b', '/a/b')).toBe(true)
    expect(within('/a/b', '/a/b/c')).toBe(true)
    expect(within('/a/b', '/a/bc')).toBe(false)
    expect(within('/a/b', '/a')).toBe(false)
  })

  it('可打包：仓库 / worktree 内任意路径（含已跟踪、被忽略）与会话记录；可清理：被忽略的路径与已打包的会话记录', async () => {
    const r = await validateArchivePlan(
      {
        include: [it_(path.join(repo, 'logs')), it_('src/a.ts'), it_(path.join(wt, 'node_modules')), it_(claude, '会话记录')],
        cleanup: [it_(path.join(repo, 'logs', 'app.log')), it_(path.join(repo, 'build.tmp')), it_(path.join(wt, 'node_modules')), it_(path.join(claude, 's.jsonl'))]
      },
      scope
    )
    expect(r.include.map((i) => [i.path, i.kind])).toEqual(
      expect.arrayContaining([
        [path.join(repo, 'logs'), 'dir'],
        [path.join(repo, 'src', 'a.ts'), 'file'], // 相对路径按主仓库解析
        [path.join(wt, 'node_modules'), 'dir'],
        [claude, 'dir']
      ])
    )
    expect(r.cleanup.map((i) => i.path).sort()).toEqual([path.join(claude, 's.jsonl'), path.join(repo, 'build.tmp'), path.join(repo, 'logs', 'app.log'), path.join(wt, 'node_modules')].sort())
    expect(r.include.find((i) => i.path === claude)?.reason).toBe('会话记录')
  })

  both('拒绝：清理已跟踪文件 / 含已跟踪文件的目录、.git、主仓库目录本身、worktree 根目录、仓库外路径、不存在的路径、缺理由', async () => {
    const ps = await problems(
      validateArchivePlan(
        {
          include: [it_(path.join(outside, 'secret.txt')), it_(path.join(repo, '.git', 'config')), it_(path.join(repo, 'nope')), it_(path.join(repo, 'src'), ' ')],
          cleanup: [it_(path.join(repo, 'src', 'a.ts')), it_(path.join(repo, 'cache')), it_(path.join(repo, '.git')), it_(repo), it_(wt), it_(outside)]
        },
        scope
      )
    )
    const text = ps.join('\n')
    expect(text).toContain(`打包 ${path.join(outside, 'secret.txt')}：不在本项目仓库`)
    expect(text).toContain('不能包含 .git')
    expect(text).toContain(`打包 ${path.join(repo, 'nope')}：路径不存在`)
    expect(text).toContain('缺少理由')
    expect(text).toContain(`清理 ${path.join(repo, 'src', 'a.ts')}：没有被 .gitignore 忽略`)
    expect(text).toContain(`清理 ${path.join(repo, 'cache')}：没有被 .gitignore 忽略`)
    expect(text).toContain('不能删除主仓库目录本身')
    expect(text).toContain('worktree 默认就会删除')
    expect(text).toContain(`清理 ${outside}：不在本项目仓库`)
  })

  it('被忽略的目录里有强制跟踪的文件：不能清理', async () => {
    await fs.mkdir(path.join(repo, 'logs', 'keep'), { recursive: true })
    await fs.writeFile(path.join(repo, 'logs', 'keep', 'README'), 'k\n')
    await git(repo, 'add', '-f', 'logs/keep/README')
    await git(repo, 'commit', '-m', 'keep')
    expect((await problems(validateArchivePlan({ include: [], cleanup: [it_(path.join(repo, 'logs'))] }, scope))).join('\n')).toMatch(/已跟踪|没有被 .gitignore 忽略/)
  })

  it('会话记录没打包就清理：拒绝', async () => {
    const ps = await problems(validateArchivePlan({ include: [], cleanup: [it_(claude)] }, scope))
    expect(ps.join('\n')).toContain('必须同时放进打包清单')
  })

  it('符号链接不能把路径带出白名单', async () => {
    await fs.symlink(outside, path.join(repo, 'logs', 'link'))
    const ps = await problems(validateArchivePlan({ include: [it_(path.join(repo, 'logs', 'link'))], cleanup: [] }, scope))
    expect(ps.join('\n')).toContain('不在本项目仓库')
  })

  it('去重：同一路径或被目录覆盖的子路径只留一次', async () => {
    const r = await validateArchivePlan({ include: [it_(path.join(repo, 'logs', 'app.log')), it_(path.join(repo, 'logs')), it_(path.join(repo, 'logs'))], cleanup: [] }, scope)
    expect(r.include.map((i) => i.path)).toEqual([path.join(repo, 'logs')])
  })
})
