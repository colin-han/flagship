import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { applyFixes, checkSetupRepo, checkSetupTrust, runPreflight, type PreflightDeps } from '../../../src/main/project/preflight'
import type { PreflightFixId } from '../../../src/shared/projectPreflight'
import { GitSetupError, assertRepoAndBranch } from '../../../src/main/git/gitService'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { both, it } from '../../helpers/realGit'

/** 真实 git：预检与一键补全（TK-210）。 */
const run = promisify(execFile)
const git = async (cwd: string, ...a: string[]): Promise<string> => (await run('git', a, { cwd })).stdout.trim()
let tmp: string
let repo: string
const deps: PreflightDeps = { usedBy: async () => [], claude: async () => ({ available: true, providers: [{ name: 'claude-official', ok: true }] }) }
const input = () => ({ repoPath: repo, mainBranch: 'develop', worktreeRoot: path.join(repo, '.wt') })
const exists = async (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false)

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-preflight-')))
  repo = path.join(tmp, 'repo')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'T')
  await git(repo, 'config', 'user.email', 't@t')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('预检与补全（真实 git）', () => {
  it(
    '换仓库目录校验（TK-481）：主仓库通过；git worktree（.git 是文件）、没有提交、不是仓库都不通过；已被别的项目使用只是提示',
    async () => {
      await git(repo, 'commit', '--allow-empty', '-m', 'init')
      const used: PreflightDeps['usedBy'] = async (p) => (p === repo ? [{ slug: 'demo', name: 'Demo' }] : [])
      const ok = await checkSetupRepo(repo, { usedBy: used })
      expect(ok.errors).toEqual([])
      expect(ok.warnings.join('；')).toMatch(/已被项目 Demo 使用/)
      const wt = path.join(tmp, 'wt')
      await git(repo, 'worktree', 'add', '-b', 'feat', wt)
      expect(await fs.stat(path.join(wt, '.git'))).toSatisfy((st: { isFile(): boolean }) => st.isFile())
      const bad = await checkSetupRepo(wt, { usedBy: async () => [] })
      expect(bad.errors.join('；')).toMatch(/worktree.*主仓库/)
      const empty = path.join(tmp, 'empty')
      await fs.mkdir(empty)
      await git(empty, 'init', '-b', 'main')
      expect((await checkSetupRepo(empty, { usedBy: async () => [] })).errors.join('；')).toMatch(/没有任何提交/)
      const plain = path.join(tmp, 'plain')
      await fs.mkdir(plain)
      expect((await checkSetupRepo(plain, { usedBy: async () => [] })).errors.join('；')).toMatch(/不是 git 仓库/)
      expect((await checkSetupRepo(path.join(tmp, 'nope'), { usedBy: async () => [] })).errors.join('；')).toMatch(/路径不存在/)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '建项目助手的信任检查（TK-490）：与预检同一判断；未信任不算换仓库的错误，信任后变为已信任',
    async () => {
      await git(repo, 'commit', '--allow-empty', '-m', 'init')
      let trusted = false
      const trust = async (): Promise<void> => {
        if (!trusted) throw new Error(`仓库 ${repo} 尚未被 Claude Code 信任：请先确认`)
      }
      expect((await checkSetupRepo(repo, { usedBy: async () => [], trust })).errors).toEqual([])
      expect(await checkSetupTrust(repo, { usedBy: async () => [], trust })).toEqual({ trusted: false, detail: expect.stringContaining('尚未被 Claude Code 信任') })
      trusted = true
      expect(await checkSetupTrust(repo, { usedBy: async () => [], trust })).toEqual({ trusted: true })
      const plain = path.join(tmp, 'plain-trust')
      await fs.mkdir(plain)
      expect(await checkSetupTrust(plain, { usedBy: async () => [], trust })).toBeUndefined() // 不是 git 仓库：交给仓库校验去报
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '没有 develop（仓库目录检出 main）、没有 CLAUDE.md、.gitignore 不完整：列出三项；补全时先建 develop，补全提交落在 develop 上、main 不变（本机看板 TK-50）',
    async () => {
      await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules')
      await git(repo, 'add', '.gitignore')
      await git(repo, 'commit', '-m', 'init')
      const head = await git(repo, 'rev-parse', 'HEAD')
      // worktree 根目录放在仓库外面
      const req = { ...input(), worktreeRoot: path.join(tmp, 'wts') }
      const before = await runPreflight(req, deps)
      expect(before.filter((i) => i.fix).map((i) => i.fix?.id).sort()).toEqual(['claudeMd', 'createMainBranch', 'gitignore'])
      expect(before.find((i) => i.id === 'mainBranch')?.level).toBe('error')

      const done = await applyFixes(req, ['createMainBranch', 'gitignore', 'claudeMd'], { name: 'Demo' }, deps)
      expect(done).toHaveLength(3)
      const after = await runPreflight(req, deps)
      // 补全的文件已自动提交在 develop 上，主工作目录干净：预检全部通过
      expect(after.filter((i) => i.level !== 'ok')).toEqual([])
      const wt = path.join(tmp, 'wts', 'integration')
      expect(await fs.readFile(path.join(wt, '.gitignore'), 'utf8')).toBe('node_modules\n.env.local\n')
      expect(await fs.readFile(path.join(wt, 'CLAUDE.md'), 'utf8')).toContain('# Demo 仓库约定')
      // 自动提交一次（同时含两个文件），落在 develop 上：develop = main + 这次提交
      expect(await git(repo, 'rev-list', '--count', `${head}..develop`)).toBe('1')
      expect((await git(repo, 'show', '--name-only', '--format=%s', 'develop')).split('\n')).toEqual(['chore: 补全 .gitignore / CLAUDE.md（Flagship 新建项目）', '', '.gitignore', 'CLAUDE.md'])
      expect(done.join('；')).toMatch(/已提交 [0-9a-f]{7,}，在主工作分支 develop 上/)
      // 仓库目录还在 main 上，历史与工作区都没变（补全的文件只出现在主工作目录）
      expect(await git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
      expect(await git(repo, 'status', '--porcelain')).toBe('')
      expect(await exists(path.join(repo, 'CLAUDE.md'))).toBe(false)
      expect(await git(wt, 'symbolic-ref', '--short', 'HEAD')).toBe('develop')
      expect(await git(wt, 'status', '--porcelain')).toBe('')
      // 幂等：再次补全不改动、不产生多余提交
      expect(await applyFixes(req, ['createMainBranch', 'gitignore', 'claudeMd'], { name: 'Demo' }, deps)).toEqual([])
      expect(await git(repo, 'rev-list', '--count', `${head}..develop`)).toBe('1')
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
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

  describe('初始化仓库（TK-402）', () => {
    const identity = (): void => {
      vi.stubEnv('GIT_AUTHOR_NAME', 'T')
      vi.stubEnv('GIT_AUTHOR_EMAIL', 't@example.com')
      vi.stubEnv('GIT_COMMITTER_NAME', 'T')
      vi.stubEnv('GIT_COMMITTER_EMAIL', 't@example.com')
    }
    const plainDir = async (name: string): Promise<string> => {
      const dir = path.join(tmp, name)
      await fs.mkdir(dir)
      await fs.writeFile(path.join(dir, 'existing.txt'), 'mine')
      return dir
    }
    const inputOf = (dir: string) => ({ repoPath: dir, mainBranch: 'develop', worktreeRoot: path.join(tmp, 'wt') })

    it(
      '非仓库目录：repo 项仍是 error 但带 initRepo 修复；路径不存在不提供修复',
      async () => {
        const dir = await plainDir('plain')
        const items = await runPreflight(inputOf(dir), deps)
        expect(items.find((i) => i.id === 'repo')).toMatchObject({ level: 'error', fix: { id: 'initRepo' } })
        const missing = await runPreflight(inputOf(path.join(tmp, 'nope')), deps)
        const item = missing.find((i) => i.id === 'repo')
        expect(item?.level).toBe('error')
        expect(item?.fix).toBeUndefined()
        await expect(applyFixes(inputOf(path.join(tmp, 'nope')), ['initRepo'], { name: 'X' }, deps)).rejects.toThrow(/路径不存在/)
        await expect(applyFixes(inputOf(dir), ['gitignore'], { name: 'X' }, deps)).rejects.toThrow(/不是 git 仓库/)
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    both(
      'initRepo：当前分支 = 主工作分支、空的初始提交之后只有一个补全提交、原有文件仍未跟踪；重复执行幂等',
      async () => {
        identity()
        const dir = await plainDir('plain')
        const done = await applyFixes(inputOf(dir), ['initRepo'], { name: 'X' }, deps)
        expect(done.join('；')).toMatch(/已初始化.*初始提交.*未提交/)
        expect(await git(dir, 'symbolic-ref', '--short', 'HEAD')).toBe('develop')
        expect(await git(dir, 'rev-list', '--count', 'HEAD')).toBe('2')
        expect(await git(dir, 'ls-tree', '-r', 'HEAD~1')).toBe('') // 初始提交是空树
        expect(await git(dir, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('.gitignore\nCLAUDE.md') // 目录里原有的文件不会被提交
        expect(await git(dir, 'status', '--porcelain')).toBe('?? existing.txt')
        expect(await applyFixes(inputOf(dir), ['initRepo'], { name: 'X' }, deps)).toEqual([])
        expect(await git(dir, 'rev-list', '--count', 'HEAD')).toBe('2')
        const after = await runPreflight(inputOf(dir), deps)
        expect(after.find((i) => i.id === 'repo')?.level).toBe('ok')
        expect(after.find((i) => i.id === 'mainBranch')?.level).toBe('ok')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '主工作分支为空时 initRepo 用 main',
      async () => {
        identity()
        const dir = await plainDir('plain')
        await applyFixes({ ...inputOf(dir), mainBranch: '' }, ['initRepo'], { name: 'X' }, deps)
        expect(await git(dir, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '空仓库（没有提交）：预检给 initialCommit 修复，补一个空提交后不再报错；初始提交在仓库目录所在的分支上，补全提交在主工作分支上',
      async () => {
        identity()
        const req = { ...input(), worktreeRoot: path.join(tmp, 'wts') }
        const items = await runPreflight(req, deps)
        expect(items.find((i) => i.id === 'commits')).toMatchObject({ level: 'error', fix: { id: 'initialCommit' } })
        await applyFixes(req, ['initialCommit'], { name: 'X' }, deps)
        // 还没有任何提交时建不出别的分支：空的初始提交只能落在仓库目录当前所在的分支 main 上；之后的补全落在 develop（本机看板 TK-50）
        expect(await git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
        expect(await git(repo, 'rev-list', '--count', 'HEAD')).toBe('1') // 只有空的初始提交
        expect(await git(repo, 'ls-tree', '--name-only', 'HEAD')).toBe('')
        expect(await git(repo, 'status', '--porcelain')).toBe('')
        expect(await git(repo, 'rev-list', '--count', 'develop')).toBe('2') // 空的初始提交 + 补全提交
        expect((await runPreflight(req, deps)).filter((i) => i.level === 'error')).toEqual([])
        expect(await applyFixes(req, ['initialCommit'], { name: 'X' }, deps)).toEqual([])
        expect(await git(repo, 'rev-list', '--count', 'develop')).toBe('2')
        expect(await git(repo, 'rev-list', '--count', 'HEAD')).toBe('1')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      'initRepo 与 createMainBranch / gitignore / claudeMd 同批：先初始化，其余基于新事实',
      async () => {
        identity()
        const dir = await plainDir('plain')
        const req = { ...inputOf(dir), mainBranch: 'trunk', releaseBranch: 'rel' }
        const done = await applyFixes(req, ['claudeMd', 'gitignore', 'createReleaseBranch', 'createMainBranch', 'initRepo'], { name: 'Demo' }, deps)
        expect(done.length).toBeGreaterThanOrEqual(5)
        expect(await git(dir, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk')
        expect(await git(dir, 'rev-parse', 'rel')).toBe(await git(dir, 'rev-parse', 'trunk'))
        expect(await git(dir, 'rev-list', '--count', 'HEAD')).toBe('2') // 初始空提交 + 补全提交
        expect(await fs.readFile(path.join(dir, '.gitignore'), 'utf8')).toContain('.env.local')
        expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain('# Demo 仓库约定')
        // 新建的两个文件已自动提交（在初始提交之后），目录里原有的文件仍未提交
        expect(await git(dir, 'status', '--porcelain')).toBe('?? existing.txt')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '一次应用完：非仓库目录只勾 initRepo，一并补全并提交，主工作分支存在，再预检没有可修复项',
      async () => {
        identity()
        const dir = await plainDir('plain')
        const req = { ...inputOf(dir), releaseBranch: 'rel' }
        const done = await applyFixes(req, ['initRepo'], { name: 'Demo' }, deps)
        expect(done.join('；')).toMatch(/已初始化.*\.gitignore.*已提交.*CLAUDE\.md.*已提交.*创建分支 rel/)
        expect(await git(dir, 'symbolic-ref', '--short', 'HEAD')).toBe('develop')
        expect(await git(dir, 'rev-list', '--count', 'HEAD')).toBe('2')
        expect(await git(dir, 'show', '--name-only', '--format=', 'HEAD')).toBe('.gitignore\nCLAUDE.md')
        expect(await git(dir, 'rev-parse', 'rel')).toBe(await git(dir, 'rev-parse', 'develop'))
        expect(await git(dir, 'status', '--porcelain')).toBe('?? existing.txt')
        const after = await runPreflight(req, deps)
        expect(after.filter((i) => i.fix)).toEqual([])
        expect(after.filter((i) => i.level === 'error')).toEqual([])
        // 重复执行不产生多余提交
        expect(await applyFixes(req, ['initRepo'], { name: 'Demo' }, deps)).toEqual([])
        expect(await git(dir, 'rev-list', '--count', 'HEAD')).toBe('2')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '空仓库用 initialCommit 修复时同样一并补全',
      async () => {
        identity()
        await applyFixes(input(), ['initialCommit'], { name: 'X' }, deps)
        // 初始提交在仓库目录所在的分支上，补全提交在主工作分支 develop 上（本机看板 TK-50）
        expect(await git(repo, 'rev-list', '--count', 'HEAD')).toBe('1')
        expect(await git(repo, 'rev-list', '--count', 'develop')).toBe('2')
        expect(await git(repo, 'ls-tree', '--name-only', 'develop')).toBe('.gitignore\nCLAUDE.md')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    both(
      '已有仓库、工作区有其他改动与暂存：补全 .gitignore 只提交 .gitignore，其他改动原样保留',
      async () => {
        identity()
        await fs.writeFile(path.join(repo, 'a.txt'), 'a')
        await fs.writeFile(path.join(repo, 'CLAUDE.md'), 'mine')
        await git(repo, 'add', '.')
        await git(repo, 'commit', '-m', 'init')
        await git(repo, 'branch', 'develop')
        // 仓库目录检出主工作分支（两个目录相同的布局）：补全就在仓库目录里，行为不变（本机看板 TK-50）
        await git(repo, 'checkout', '-q', 'develop')
        await fs.writeFile(path.join(repo, 'a.txt'), 'changed') // 未暂存的修改
        await fs.writeFile(path.join(repo, 'staged.txt'), 's')
        await git(repo, 'add', 'staged.txt') // 已暂存的新文件
        await fs.writeFile(path.join(repo, 'untracked.txt'), 'u')
        const head = await git(repo, 'rev-parse', 'HEAD')
        await applyFixes(input(), ['gitignore'], { name: 'X' }, deps)
        expect(await git(repo, 'rev-list', '--count', `${head}..HEAD`)).toBe('1')
        expect(await git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('.gitignore')
        expect((await git(repo, 'status', '--porcelain')).split('\n').sort()).toEqual(['?? untracked.txt', 'A  staged.txt', 'M a.txt'])
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '只缺 CLAUDE.md：只提交 CLAUDE.md；重复执行不产生多余提交',
      async () => {
        identity()
        await fs.writeFile(path.join(repo, '.gitignore'), '.env.local\n.wt/\n')
        await git(repo, 'add', '.')
        await git(repo, 'commit', '-m', 'init')
        await git(repo, 'branch', 'develop')
        // 仓库目录检出主工作分支（两个目录相同的布局）：补全就在仓库目录里，行为不变（本机看板 TK-50）
        await git(repo, 'checkout', '-q', 'develop')
        const head = await git(repo, 'rev-parse', 'HEAD')
        const done = await applyFixes(input(), ['claudeMd'], { name: 'X' }, deps)
        expect(done).toHaveLength(1)
        expect(await git(repo, 'rev-list', '--count', `${head}..HEAD`)).toBe('1')
        expect(await git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('CLAUDE.md')
        expect(await applyFixes(input(), ['claudeMd'], { name: 'X' }, deps)).toEqual([])
        expect(await git(repo, 'rev-list', '--count', `${head}..HEAD`)).toBe('1')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '.gitignore 原本就有未提交的改动：照常追加条目，但不替用户提交它',
      async () => {
        identity()
        await fs.writeFile(path.join(repo, 'CLAUDE.md'), 'mine')
        await git(repo, 'add', '.')
        await git(repo, 'commit', '-m', 'init')
        await git(repo, 'branch', 'develop')
        // 仓库目录检出主工作分支（两个目录相同的布局）：补全就在仓库目录里，行为不变（本机看板 TK-50）
        await git(repo, 'checkout', '-q', 'develop')
        await fs.writeFile(path.join(repo, '.gitignore'), 'secret.txt\n') // 用户自己的未跟踪 .gitignore
        const head = await git(repo, 'rev-parse', 'HEAD')
        const done = await applyFixes(input(), ['gitignore'], { name: 'X' }, deps)
        expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
        expect(done.join('；')).toContain('未自动提交')
        expect(await fs.readFile(path.join(repo, '.gitignore'), 'utf8')).toBe('secret.txt\n.env.local\n.wt/\n')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '补全提交因 git 没有身份失败：报清楚的错误，文件保留在工作区',
      async () => {
        await fs.writeFile(path.join(repo, 'CLAUDE.md'), 'mine')
        await git(repo, 'add', '.')
        await git(repo, 'commit', '-m', 'init') // 仓库本地身份在 beforeEach 里配置，这里先提交完再去掉
        await git(repo, 'branch', 'develop')
        // 仓库目录检出主工作分支（两个目录相同的布局）：补全就在仓库目录里，行为不变（本机看板 TK-50）
        await git(repo, 'checkout', '-q', 'develop')
        await git(repo, 'config', '--unset', 'user.name')
        await git(repo, 'config', '--unset', 'user.email')
        const gitconfig = path.join(tmp, 'gitconfig')
        await fs.writeFile(gitconfig, '[user]\n\tuseConfigOnly = true\n')
        vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig)
        vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
        for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(k, '')
        await expect(applyFixes(input(), ['gitignore'], { name: 'X' }, deps)).rejects.toThrow(/提交 \.gitignore失败：git 没有配置提交身份.*文件已写入工作区/)
        expect(await fs.readFile(path.join(repo, '.gitignore'), 'utf8')).toBe('.env.local\n.wt/\n')
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      'git 没有提交身份：报清楚的错误并留下已 init 的仓库，配置身份后再修复能补上初始提交',
      async () => {
        const gitconfig = path.join(tmp, 'gitconfig')
        await fs.writeFile(gitconfig, '[user]\n\tuseConfigOnly = true\n')
        vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig)
        vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
        for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(k, '')
        const dir = await plainDir('plain')
        await expect(applyFixes(inputOf(dir), ['initRepo'], { name: 'X' }, deps)).rejects.toThrow(/git config --global user\.name/)
        // 半截状态：已是仓库、没有提交
        const half = await runPreflight(inputOf(dir), deps)
        expect(half.find((i) => i.id === 'repo')?.level).toBe('ok')
        expect(half.find((i) => i.id === 'commits')).toMatchObject({ level: 'error', fix: { id: 'initialCommit' } })
        identity()
        await applyFixes(inputOf(dir), ['initRepo'], { name: 'X' }, deps)
        expect(await git(dir, 'rev-list', '--count', 'HEAD')).toBe('2') // 初始空提交 + 补全提交
      },
      REAL_PROCESS_TIMEOUT_MS
    )
  })

  describe('补全落在主工作分支上（本机看板 TK-50）', () => {
    /** 仓库目录检出 main，主工作分支是 feature/x（已存在或待建），worktree 根目录在仓库外面。 */
    const split = async (feature: 'exists' | 'missing' = 'exists'): Promise<{ req: ReturnType<typeof input> & { mainBranch: string }; head: string; integration: string }> => {
      await git(repo, 'commit', '--allow-empty', '-m', 'init')
      if (feature === 'exists') await git(repo, 'branch', 'feature/x')
      return { req: { ...input(), mainBranch: 'feature/x', worktreeRoot: path.join(tmp, 'wts') }, head: await git(repo, 'rev-parse', 'HEAD'), integration: path.join(tmp, 'wts', 'integration') }
    }
    /** 仓库目录（main）没有被碰：还在 main 上、HEAD 没动、工作区干净、没有多出文件。 */
    const mainUntouched = async (head: string): Promise<void> => {
      expect(await git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
      expect(await git(repo, 'status', '--porcelain')).toBe('')
      expect(await fs.readdir(repo)).toEqual(['.git'])
    }
    const files: PreflightFixId[] = ['gitignore', 'claudeMd']

    it(
      '仓库目录检出 main、主工作分支 feature/x 已存在：补全的提交在 feature/x 上，主工作目录干净；main 的工作区与历史不变',
      async () => {
        const { req, head, integration } = await split()
        expect((await runPreflight(req, deps)).filter((i) => i.fix).map((i) => i.fix?.id)).toEqual(files)
        expect(await exists(integration)).toBe(false) // 主工作目录还没创建
        const done = await applyFixes(req, files, { name: 'Demo' }, deps)
        expect(done.join('；')).toMatch(/已更新 \.gitignore.*已提交 [0-9a-f]{7,}，在主工作分支 feature\/x 上.*已生成 CLAUDE\.md.*在主工作分支 feature\/x 上/)
        // 主工作目录由 app 从 feature/x 建出：检出主工作分支，补全的两个文件已提交，工作区干净
        expect(await git(integration, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/x')
        expect((await git(integration, 'show', '--name-only', '--format=%s', 'HEAD')).split('\n')).toEqual(['chore: 补全 .gitignore / CLAUDE.md（Flagship 新建项目）', '', '.gitignore', 'CLAUDE.md'])
        expect(await git(integration, 'status', '--porcelain')).toBe('')
        expect(await fs.readFile(path.join(integration, '.gitignore'), 'utf8')).toBe('.env.local\n')
        expect(await fs.readFile(path.join(integration, 'CLAUDE.md'), 'utf8')).toContain('# Demo 仓库约定')
        await mainUntouched(head)
        expect(await git(repo, 'rev-list', '--count', 'main..feature/x')).toBe('1')
        // 预检以主工作分支的检出为准：补全后全部通过；重复执行不改动
        expect((await runPreflight(req, deps)).filter((i) => i.level !== 'ok')).toEqual([])
        expect(await applyFixes(req, files, { name: 'Demo' }, deps)).toEqual([])
        expect(await git(repo, 'rev-list', '--count', 'main..feature/x')).toBe('1')
        await mainUntouched(head)
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '只建分支、不补文件时照旧：主工作分支与发布分支都从基线创建，不建主工作目录',
      async () => {
        const { req, head, integration } = await split('missing')
        const done = await applyFixes({ ...req, releaseBranch: 'rel' }, ['createMainBranch', 'createReleaseBranch'], { name: 'Demo' }, deps)
        expect(done).toEqual(['已从 main 创建分支 feature/x', '已从 main 创建分支 rel'])
        expect(await git(repo, 'rev-parse', 'rel')).toBe(head)
        expect(await exists(integration)).toBe(false)
        await mainUntouched(head)
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '补全提交落在主工作分支上时，发布分支从主工作分支切出、也包含这次提交',
      async () => {
        const { req, head, integration } = await split('missing')
        await applyFixes({ ...req, releaseBranch: 'rel' }, ['createMainBranch', 'createReleaseBranch', ...files], { name: 'Demo' }, deps)
        expect(await git(repo, 'rev-parse', 'rel')).toBe(await git(repo, 'rev-parse', 'feature/x'))
        expect(await git(repo, 'rev-list', '--count', 'main..rel')).toBe('1')
        expect(await git(integration, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/x')
        await mainUntouched(head)
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '主工作分支已经检出在别的 worktree：预检看那里的文件，补全也在那里提交，不再另建主工作目录',
      async () => {
        const { req, head, integration } = await split()
        const elsewhere = path.join(tmp, 'elsewhere', 'feature-x')
        await git(repo, 'worktree', 'add', '-q', elsewhere, 'feature/x')
        await fs.writeFile(path.join(elsewhere, 'CLAUDE.md'), 'mine')
        await git(elsewhere, 'add', 'CLAUDE.md')
        await git(elsewhere, 'commit', '-m', 'docs')
        // 仓库目录（main）里没有 CLAUDE.md，但主工作分支上有：预检以主工作分支为准
        expect(await exists(path.join(repo, 'CLAUDE.md'))).toBe(false)
        const items = await runPreflight(req, deps)
        expect(items.find((i) => i.id === 'claudeMd')?.level).toBe('ok')
        expect(items.find((i) => i.id === 'gitignore')?.fix?.id).toBe('gitignore')
        const done = await applyFixes(req, files, { name: 'Demo' }, deps)
        expect(done).toEqual([`已更新 .gitignore：.env.local（已提交 ${await git(elsewhere, 'rev-parse', '--short', 'HEAD')}，在主工作分支 feature/x 上）`])
        expect(await fs.readFile(path.join(elsewhere, '.gitignore'), 'utf8')).toBe('.env.local\n')
        expect(await fs.readFile(path.join(elsewhere, 'CLAUDE.md'), 'utf8')).toBe('mine')
        expect(await git(elsewhere, 'status', '--porcelain')).toBe('')
        expect(await exists(integration)).toBe(false)
        await mainUntouched(head)
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '主工作目录建不出来：补全失败并说明原因，不退回仓库目录；仓库目录没有被改动，移开占位目录后再补全成功',
      async () => {
        const { req, head, integration } = await split()
        // 主工作目录的位置已经被一个普通目录占着（不是本仓库的 worktree）
        await fs.mkdir(integration, { recursive: true })
        await fs.writeFile(path.join(integration, 'note.txt'), 'x')
        await expect(applyFixes(req, files, { name: 'Demo' }, deps)).rejects.toThrow(/无法准备主工作目录（主工作分支 feature\/x 的 worktree）.*仓库目录 .* 没有改动：.*不是仓库 .* 的 worktree/)
        expect(await fs.readFile(path.join(integration, 'note.txt'), 'utf8')).toBe('x')
        await mainUntouched(head)
        expect(await git(repo, 'rev-list', '--count', 'main..feature/x')).toBe('0')
        expect((await runPreflight(req, deps)).filter((i) => i.fix).map((i) => i.fix?.id)).toEqual(files)
        await fs.rm(integration, { recursive: true, force: true })
        await applyFixes(req, files, { name: 'Demo' }, deps)
        expect(await git(repo, 'rev-list', '--count', 'main..feature/x')).toBe('1')
        await mainUntouched(head)
      },
      REAL_PROCESS_TIMEOUT_MS
    )

    it(
      '仓库目录是游离 HEAD（没有检出任何分支）：同样到主工作目录补全，仓库目录不动',
      async () => {
        const { req, head, integration } = await split()
        await git(repo, 'checkout', '-q', '--detach')
        const done = await applyFixes(req, files, { name: 'Demo' }, deps)
        expect(done).toHaveLength(2)
        expect(await git(integration, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/x')
        expect(await git(integration, 'status', '--porcelain')).toBe('')
        expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
        expect(await git(repo, 'branch', '--show-current')).toBe('')
        expect(await git(repo, 'status', '--porcelain')).toBe('')
      },
      REAL_PROCESS_TIMEOUT_MS
    )
  })
})
