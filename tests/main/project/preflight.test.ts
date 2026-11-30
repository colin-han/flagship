import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyFixes, runPreflight, type PreflightDeps } from '../../../src/main/project/preflight'
import { GitSetupError, assertRepoAndBranch } from '../../../src/main/git/gitService'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/** 真实 git：预检与一键补全（TK-210）。 */
const run = promisify(execFile)
const git = async (cwd: string, ...a: string[]): Promise<string> => (await run('git', a, { cwd })).stdout.trim()
let tmp: string
let repo: string
const deps: PreflightDeps = { usedBy: async () => [], claude: async () => ({ available: true, providers: [{ name: 'claude-official', ok: true }] }) }
const input = () => ({ repoPath: repo, mainBranch: 'develop', worktreeRoot: path.join(repo, '.wt') })

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-preflight-')))
  repo = path.join(tmp, 'repo')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'T')
  await git(repo, 'config', 'user.email', 't@t')
})
afterEach(() => fs.rm(tmp, { recursive: true, force: true }))

describe('预检与补全（真实 git）', () => {
  it(
    '没有 develop、没有 CLAUDE.md、.gitignore 不完整：列出三项，补全后全部通过，且不提交',
    async () => {
      await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules')
      await git(repo, 'add', '.gitignore')
      await git(repo, 'commit', '-m', 'init')
      const head = await git(repo, 'rev-parse', 'HEAD')
      const before = await runPreflight(input(), deps)
      expect(before.filter((i) => i.fix).map((i) => i.fix?.id).sort()).toEqual(['claudeMd', 'createMainBranch', 'gitignore'])
      expect(before.find((i) => i.id === 'mainBranch')?.level).toBe('error')

      const done = await applyFixes(input(), ['createMainBranch', 'gitignore', 'claudeMd'], { name: 'Demo' }, deps)
      expect(done).toHaveLength(3)
      const after = await runPreflight(input(), deps)
      // 补全写了文件（未提交），所以只剩“工作区不干净”这一条警告
      expect(after.filter((i) => i.level !== 'ok').map((i) => i.id)).toEqual(['clean'])
      expect(await fs.readFile(path.join(repo, '.gitignore'), 'utf8')).toBe('node_modules\n.env.local\n.wt/\n')
      expect(await fs.readFile(path.join(repo, 'CLAUDE.md'), 'utf8')).toContain('# Demo 仓库约定')
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head) // 不自动提交
      expect(await git(repo, 'rev-parse', 'develop')).toBe(head)
      // 幂等：再次补全不改动
      expect(await applyFixes(input(), ['createMainBranch', 'gitignore', 'claudeMd'], { name: 'Demo' }, deps)).toEqual([])
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '工作区不干净只警告；改选基线分支创建；已有 CLAUDE.md 不覆盖',
    async () => {
      await fs.writeFile(path.join(repo, 'CLAUDE.md'), 'mine')
      await git(repo, 'add', '.')
      await git(repo, 'commit', '-m', 'init')
      await git(repo, 'branch', 'base2')
      await fs.writeFile(path.join(repo, 'dirty.txt'), 'x')
      const items = await runPreflight(input(), deps)
      expect(items.find((i) => i.id === 'clean')?.level).toBe('warn')
      await applyFixes(input(), ['createMainBranch', 'claudeMd'], { name: 'X', base: 'base2' }, deps)
      expect(await git(repo, 'rev-parse', 'develop')).toBe(await git(repo, 'rev-parse', 'base2'))
      expect(await fs.readFile(path.join(repo, 'CLAUDE.md'), 'utf8')).toBe('mine')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '非仓库 / 没有提交：预检报 ✗，createProject 的校验也用同样措辞与建议',
    async () => {
      const notRepo = path.join(tmp, 'plain')
      await fs.mkdir(notRepo)
      const a = await runPreflight({ repoPath: notRepo, mainBranch: 'main', worktreeRoot: path.join(tmp, 'wt') }, deps)
      expect(a.find((i) => i.id === 'repo')?.level).toBe('error')
      await expect(assertRepoAndBranch(notRepo, 'main')).rejects.toThrow(/git init/)

      const b = await runPreflight(input(), deps)
      expect(b.find((i) => i.id === 'commits')?.level).toBe('error')
      const err = await assertRepoAndBranch(repo, 'develop').catch((e: unknown) => e)
      expect(err).toBeInstanceOf(GitSetupError)
      expect((err as GitSetupError).code).toBe('NO_COMMITS')
      expect((err as GitSetupError).message).toContain('先提交一次')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '提供 trust 检查时：传入仓库根目录，失败信息作为提示（TK-248）',
    async () => {
      await git(repo, 'commit', '--allow-empty', '-m', 'init')
      const seen: string[] = []
      const items = await runPreflight(input(), {
        ...deps,
        trust: async (d) => {
          seen.push(d)
          throw new Error('尚未被 Claude Code 信任：请运行 claude')
        }
      })
      expect(seen).toHaveLength(1)
      expect(items.find((i) => i.id === 'trust')).toMatchObject({ level: 'error', detail: '尚未被 Claude Code 信任：请运行 claude' })
      const ok = await runPreflight(input(), { ...deps, trust: async () => undefined })
      expect(ok.find((i) => i.id === 'trust')?.level).toBe('ok')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '同一仓库已被其他项目使用时警告',
    async () => {
      await git(repo, 'commit', '--allow-empty', '-m', 'init')
      const items = await runPreflight(input(), { ...deps, usedBy: async () => [{ slug: 'old', name: 'Old' }] })
      expect(items.find((i) => i.id === 'duplicate')?.level).toBe('warn')
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
