import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { FullTestDir, ownedTestDirs } from '../../../src/main/fullTest/fullTestDir'
import { ensureWorktree } from '../../../src/main/git/gitService'
import { createDetached } from '../../../src/main/review/parentDirs'
import { both, it } from '../../helpers/realGit'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

let tmp: string
let repo: string
let data: string
let dir: string
let setups: number
let setupError: string | undefined
let taken: boolean
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = async (rel: string, text: string): Promise<string> => {
  await fs.writeFile(path.join(repo, rel), text)
  git(repo, 'add', rel)
  git(repo, 'commit', '-qm', `改 ${rel}`)
  return git(repo, 'rev-parse', 'HEAD')
}
const make = (): FullTestDir =>
  new FullTestDir({
    dir: data, mainBranch: () => 'trunk', taken: () => taken, path: async () => dir, git: realGit(), exists: async (p) => existsSync(p),
    create: () => createDetached({ git: realGit(), ensure: ensureWorktree, repo, dir, parking: 'demo/full-test', branch: 'trunk' }),
    setup: async () => (setups++, setupError)
  })
const signal = new AbortController().signal

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'full-test-dir-')))
  ;[repo, data, dir] = ['repo', 'data', 'wts/full-test'].map((x) => path.join(tmp, x))
  await fs.mkdir(repo)
  await fs.mkdir(data)
  git(repo, 'init', '-q', '-b', 'trunk')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'user.name', 'test')
  await commit('a.txt', '1\n')
  setups = 0
  setupError = undefined
  taken = false
})
afterEach(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }))

both('建目录、停在指定提交、清掉测试留下的改动；依赖没变不重装', async () => {
  const d = make()
  const first = git(repo, 'rev-parse', 'HEAD')
  expect(await d.locate()).toBeUndefined()
  expect(await d.prepare(first, signal)).toBe(dir)
  await fs.writeFile(path.join(dir, 'a.txt'), '测试改的\n')
  await fs.writeFile(path.join(dir, 'left.txt'), '测试留下的\n')
  await d.clean()
  expect([git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current')]).toEqual(['', ''])
  const second = await commit('b.txt', '2\n')
  await commit('c.txt', '3\n')
  await d.prepare(second, signal)
  expect([git(dir, 'rev-parse', 'HEAD'), existsSync(path.join(dir, 'c.txt')), setups]).toEqual([second, false, 1])
  await d.prepare(await commit('package.json', '{}\n'), signal)
  expect(setups).toBe(2)
})

it('初始化失败：报出原因，下次重新初始化', async () => {
  setupError = '装不上依赖'
  const head = git(repo, 'rev-parse', 'HEAD')
  await expect(make().prepare(head, signal)).rejects.toThrow('装不上依赖')
  setupError = undefined
  await make().prepare(head, signal)
  expect(setups).toBe(2)
})

it('不碰别人的东西：同名会话、已有的目录、开始前就有的改动', async () => {
  const head = git(repo, 'rev-parse', 'HEAD')
  taken = true
  await expect(make().prepare(head, signal)).rejects.toThrow('已有会话')
  taken = false
  await fs.mkdir(dir, { recursive: true })
  await expect(make().prepare(head, signal)).rejects.toThrow('已被占用')
  expect(ownedTestDirs(data, { worktreeRoot: path.join(tmp, 'wts'), sessions: [] })).toEqual([])
  await fs.rm(dir, { recursive: true })

  await make().prepare(head, signal)
  expect(ownedTestDirs(data, { worktreeRoot: path.join(tmp, 'wts'), sessions: [] })).toEqual([{ role: 'full-test', dir }])
  await fs.writeFile(path.join(dir, 'a.txt'), '有人改的\n')
  await expect(make().prepare(head, signal)).rejects.toThrow('未提交的改动')
  expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('有人改的\n')
})

it('只看代码：不初始化依赖；之后要执行时，依赖变过就补上', async () => {
  const d = make()
  const first = git(repo, 'rev-parse', 'HEAD')
  await d.prepare(first, signal)
  const before = setups
  const changed = await commit('package.json', '{"a":1}\n')
  expect(await d.prepare(changed, signal, true)).toBe(dir)
  expect([git(dir, 'rev-parse', 'HEAD'), setups]).toEqual([changed, before])
  await d.prepare(changed, signal)
  expect(setups).toBe(before + 1)
})
