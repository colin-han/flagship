import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, vi } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { IntegrationDirtyOps } from '../../../src/main/controller/integrationDirtyOps'
import { projectFileRoot } from '../../../src/main/controller/integration'
import { SessionIoService, type SessionIoServiceHost } from '../../../src/main/controller/sessionIo'
import type { ProjectConfig } from '../../../src/shared/types'
import type { ProjectContext } from '../../../src/main/controller/types'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { makeSplitRepo } from './splitRepo'
import { both, it } from '../../helpers/realGit'

/**
 * 文件树 / 文件预览 / 文件引用 / 在 Finder 中显示（SessionIoService）与主工作目录脏检查（IntegrationDirtyOps）
 * 在「仓库目录与主工作目录不是同一个目录」的项目里（本机看板 TK-47）：全部针对主工作分支的 worktree，不碰仓库目录。
 * 真实 git 仓库上的用例，见 tests/helpers/timeouts.ts。
 */
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await fs.rm(r, { recursive: true, force: true })
})

const T = REAL_PROCESS_TIMEOUT_MS

/** 只带 cfg 的项目上下文（没有 integrationLocation：控制器就地解析，和真实上下文走同一条规则） */
const ctxOf = (cfg: Partial<ProjectConfig> & Pick<ProjectConfig, 'repoPath' | 'mainBranch'>): ProjectContext => ({ cfg }) as unknown as ProjectContext

function rigOf(cfg: Partial<ProjectConfig> & Pick<ProjectConfig, 'repoPath' | 'mainBranch'>) {
  const ctx = { ...ctxOf({ slug: 'demo', ...cfg }), board: { listDiscussions: async () => [] } } as unknown as ProjectContext
  const revealed: string[] = []
  const host = {
    requireBound: () => ctx,
    contexts: new Map([['demo', ctx]]),
    deps: { host: { revealPath: (p: string) => void revealed.push(p) } },
    bindings: new Map(),
    interventions: {},
    ptyHub: {},
    pushProject: () => undefined,
    requireSessionName: () => undefined,
    notifyDiscussionReplied: () => undefined
  } as unknown as SessionIoServiceHost
  return { ctx, revealed, io: new SessionIoService(host) }
}

describe('文件树 / 预览 / 文件引用针对主工作目录（本机看板 TK-47）', () => {
  both(
    '仓库目录检出 main、主工作分支 feature/x 在另一个 worktree：文件树、预览、文件链接、Finder 显示都是 feature/x 的文件',
    async () => {
      const r = await makeSplitRepo()
      roots.push(r.root)
      const { revealed, io } = rigOf({ repoPath: r.repo, mainBranch: 'feature/x', worktreeRoot: r.worktreeRoot })
      expect(await projectFileRoot(ctxOf({ repoPath: r.repo, mainBranch: 'feature/x', worktreeRoot: r.worktreeRoot }))).toBe(r.integration)

      const info = await io.integrationDirInfo(1)
      expect(info).toEqual({ slug: 'demo', dir: r.integration, branch: 'feature/x', exists: true, repoPath: r.repo })

      // 文件树：列出只在 feature/x 上的 v6/a.md，没有只在 main 上的 only-main.txt
      const tree = await io.repoTree(1)
      expect(tree.files).toEqual(['README.md', 'v6/a.md'])
      expect(tree.truncated).toBe(false)

      // 预览读到的是 feature/x 上的内容
      const readme = await io.filePreview(1, 'README.md')
      expect(readme?.kind).toBe('md')
      expect(readme?.text).toBe('# demo\n\n主工作分支 feature/x 上的版本\n')
      expect((await io.filePreview(1, 'v6/a.md'))?.text).toBe('# v6\n\n只在主工作分支上\n')
      // 只在 main 上的文件：对主工作分支来说不存在
      expect(await io.filePreview(1, 'only-main.txt')).toBeNull()

      // 文件链接的存在性校验
      expect(await io.fileRefsCheck(1, ['README.md', 'v6/a.md', 'only-main.txt'])).toEqual({ 'README.md': true, 'v6/a.md': true, 'only-main.txt': false })

      // 在 Finder 中显示、html 资源目录：都在主工作目录里
      await io.fileReveal(1, 'v6/a.md')
      expect(revealed).toEqual([join(r.integration, 'v6', 'a.md')])
      expect(await io.projectFileBaseDir('demo', 'file:v6/a.md')).toBe(join(r.integration, 'v6'))
      expect(await io.projectFileBaseDir('demo', 'file:only-main.txt')).toBeUndefined()
      await expect(io.fileReveal(1, 'only-main.txt')).rejects.toThrow('文件不存在')

      // 仓库目录（main）没有被碰
      expect(r.git(r.repo, 'status', '--porcelain')).toBe('')
    },
    T
  )

  it(
    '两者是同一个目录（Flagship 自己这种布局）：行为不变，目录就是仓库目录',
    async () => {
      const r = await makeSplitRepo()
      roots.push(r.root)
      const { io } = rigOf({ repoPath: r.repo, mainBranch: 'main', worktreeRoot: r.worktreeRoot })
      expect(await io.integrationDirInfo(1)).toMatchObject({ dir: r.repo, branch: 'main', exists: true })
      expect((await io.repoTree(1)).files).toEqual(['README.md', 'only-main.txt'])
      expect((await io.filePreview(1, 'README.md'))?.text).toBe('# demo\n\n仓库默认分支 main 上的版本\n')
      expect((await io.filePreview(1, 'v6/a.md'))).toBeNull()
    },
    T
  )

  it(
    '主工作目录尚未创建：文件树、预览报「主工作目录尚未创建」（不是路径错误）；文件链接一律不算存在',
    async () => {
      const r = await makeSplitRepo()
      roots.push(r.root)
      const cfg = { repoPath: r.repo, mainBranch: 'develop', worktreeRoot: join(r.root, 'wt-not-created') }
      const { io } = rigOf(cfg)
      expect(await io.integrationDirInfo(1)).toEqual({ slug: 'demo', dir: join(r.root, 'wt-not-created', 'integration'), branch: 'develop', exists: false, repoPath: r.repo })
      await expect(io.repoTree(1)).rejects.toThrow('主工作目录尚未创建')
      await expect(io.filePreview(1, 'README.md')).rejects.toThrow('主工作目录尚未创建')
      await expect(projectFileRoot(ctxOf(cfg))).rejects.toThrow('主工作目录尚未创建')
      expect(await io.fileRefsCheck(1, ['README.md', 'v6/a.md'])).toEqual({ 'README.md': false, 'v6/a.md': false })
      expect(await io.projectFileBaseDir('demo', 'file:README.md')).toBeUndefined()
    },
    T
  )

  it(
    '主工作目录换了位置：下一次调用跟到新的目录',
    async () => {
      const r = await makeSplitRepo()
      roots.push(r.root)
      const { io } = rigOf({ repoPath: r.repo, mainBranch: 'feature/x', worktreeRoot: r.worktreeRoot })
      expect((await io.repoTree(1)).files).toEqual(['README.md', 'v6/a.md'])
      const moved = join(r.worktreeRoot, 'integration-moved')
      r.git(r.repo, 'worktree', 'move', r.integration, moved)
      expect((await io.integrationDirInfo(1)).dir).toBe(moved)
      expect((await io.filePreview(1, 'README.md'))?.text).toBe('# demo\n\n主工作分支 feature/x 上的版本\n')
      expect((await io.repoTree(1)).files).toEqual(['README.md', 'v6/a.md'])
    },
    T
  )
})

describe('主工作目录脏检查针对主工作目录（本机看板 TK-47）', () => {
  const opsOf = (ctx: ProjectContext): IntegrationDirtyOps =>
    new IntegrationDirtyOps(
      {
        requireBound: () => ctx,
        deps: { artifactGit: { git: realGit(), sleep: async () => undefined, now: () => Date.now() }, paths: {} },
        baseEnv: process.env
      } as unknown as ConstructorParameters<typeof IntegrationDirtyOps>[0],
      realGit()
    )

  it(
    '主工作分支在另一个 worktree：看的是那个 worktree 干不干净，仓库目录里的改动不算',
    async () => {
      const r = await makeSplitRepo()
      roots.push(r.root)
      const ops = opsOf(ctxOf({ repoPath: r.repo, mainBranch: 'feature/x', worktreeRoot: r.worktreeRoot }))
      expect(await ops.view(1)).toEqual({ batches: [] })
      // 仓库目录（main）里的改动（未跟踪文件、已跟踪文件的修改）不是主工作目录的事
      await r.put(r.repo, 'stray-in-repo.txt', 'x')
      await r.put(r.repo, 'README.md', '# demo\n\n仓库目录里改了\n')
      expect(await ops.view(1)).toEqual({ batches: [] })
      // 主工作目录里的未跟踪文件才算；看的就是主工作分支的 worktree
      await r.put(r.integration, 'stray-in-integration.txt', 'x')
      const view = await ops.view(1)
      expect(view.detail).toMatchObject({ dir: r.integration, branch: 'feature/x', mainBranch: 'feature/x', total: 1, untrackedCount: 1, trackedCount: 0, untracked: ['stray-in-integration.txt'] })
      expect(view.batches).toEqual([])
    },
    T
  )

  it(
    '主工作目录尚未创建：报「主工作目录尚未创建」',
    async () => {
      const r = await makeSplitRepo()
      roots.push(r.root)
      const ops = opsOf(ctxOf({ repoPath: r.repo, mainBranch: 'develop', worktreeRoot: join(r.root, 'wt-not-created') }))
      await expect(ops.view(1)).rejects.toThrow('主工作目录尚未创建')
      await expect(ops.batches(1)).rejects.toThrow('主工作目录尚未创建')
    },
    T
  )
})
