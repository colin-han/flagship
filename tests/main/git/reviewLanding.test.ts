import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect } from 'vitest'
import { ARTIFACT_LOCK, realGit, RELEASE_LOCK } from '../../../src/main/artifacts/artifactGit'
import { cleanupReviewBranches, landReviewedCommit, reviewBranchName, taskOfReviewBranch, type LandingDeps } from '../../../src/main/git/reviewLanding'
import { MergeDeferTracker, STALE_LANDING_HINT, type PendingLanding } from '../../../src/main/project/mergeNotice'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeRepo } from './artifactRepo'
import { both, it } from '../../helpers/realGit'

/**
 * reviewer 在自己的 worktree 合并、app 快进主工作分支（TK-514）：真实 git 临时仓库。
 * 主工作目录 = 仓库根（检出 develop）；reviewer worktree 在旁边，空闲时 detached。
 */

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

const deps: LandingDeps = { git: realGit(), exists: async (p) => existsSync(p), now: () => Date.now() }

async function setup(): Promise<{
  repo: string
  reviewer: string
  git: (...args: string[]) => string
  rgit: (...args: string[]) => string
  put: (rel: string, content: string) => Promise<void>
  commonDir: string
  /** 建一个任务分支（从 develop，改一个文件并提交），不动主工作目录的检出 */
  taskBranch: (branch: string, file: string, content: string) => void
  /** reviewer 在合并临时分支上合并任务分支并提交，返回合并临时分支名与 HEAD */
  review: (taskId: string, branch: string) => { temp: string; head: string }
}> {
  const r = await makeRepo()
  roots.push(r.root)
  const reviewer = join(r.root, 'wts', 'reviewer')
  r.git('worktree', 'add', '-q', '--detach', reviewer, 'develop')
  const rgit = (...args: string[]): string => execFileSync('git', args, { cwd: reviewer, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  const scratch = join(r.root, 'wts', 'scratch')
  r.git('worktree', 'add', '-q', '--detach', scratch, 'develop')
  const sgit = (...args: string[]): string => execFileSync('git', args, { cwd: scratch, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  let n = 0
  return {
    repo: r.repo,
    reviewer,
    git: r.git,
    rgit,
    put: r.put,
    commonDir: r.git('rev-parse', '--path-format=absolute', '--git-common-dir').trim(),
    taskBranch: (branch, file, content) => {
      sgit('switch', '-q', '--detach', 'develop')
      sgit('switch', '-q', '-c', branch)
      mkdirSync(dirname(join(scratch, file)), { recursive: true })
      writeFileSync(join(scratch, file), content)
      sgit('add', file)
      sgit('commit', '-q', '-m', `feat: ${branch}`)
      sgit('switch', '-q', '--detach', 'develop')
    },
    review: (taskId, branch) => {
      const temp = reviewBranchName(taskId, new Date(2026, 0, 2, 3, 4, 5 + n++))
      rgit('switch', '-q', '-c', temp, 'develop')
      rgit('merge', '-q', '--no-ff', '--no-commit', branch)
      rgit('commit', '-q', '--no-edit')
      return { temp, head: rgit('rev-parse', 'HEAD').trim() }
    }
  }
}

const branches = (git: (...a: string[]) => string): string[] => git('for-each-ref', '--format=%(refname:short)', 'refs/heads/review/').split('\n').filter((b) => b !== '')

describe('reviewer 合并临时分支 + app 快进主工作分支（TK-514）', () => {
  it('合并临时分支名与任务号互相对应', () => {
    expect(reviewBranchName('TK-12', new Date(2026, 11, 16, 9, 5, 7))).toBe('review/TK-12-20261216090507')
    expect(taskOfReviewBranch('review/TK-12-20261216090507')).toBe('TK-12')
    expect(taskOfReviewBranch('task/TK-12-x')).toBeUndefined()
  })

  both(
    '正常合并：验证期间主工作目录不动（无半合并状态）；快进到合并临时分支 HEAD，删除合并临时分支，reviewer worktree 回到 detached',
    async () => {
      const s = await setup()
      s.taskBranch('task/TK-1-a', 'src/a.ts', 'export const a = 1\n')
      const before = s.git('rev-parse', 'HEAD').trim()
      const { temp, head } = s.review('TK-1', 'task/TK-1-a')
      // 合并与检查都在 reviewer 的 worktree：主工作目录 HEAD、文件、MERGE_HEAD 都没变
      expect(s.git('rev-parse', 'HEAD').trim()).toBe(before)
      expect(s.git('status', '--porcelain')).toBe('')
      expect(existsSync(join(s.repo, '.git', 'MERGE_HEAD'))).toBe(false)
      expect(existsSync(join(s.repo, 'src/a.ts'))).toBe(false)

      const r = await landReviewedCommit(s.repo, 'develop', head, deps)
      expect(r).toEqual({ kind: 'landed', commit: head, removed: [temp] })
      expect(s.git('rev-parse', 'develop').trim()).toBe(head)
      expect(s.git('rev-parse', 'HEAD').trim()).toBe(head)
      expect(s.git('status', '--porcelain')).toBe('')
      expect(await readFile(join(s.repo, 'src/a.ts'), 'utf8')).toBe('export const a = 1\n')
      expect(s.git('log', '-1', '--format=%s', 'develop').trim()).toBe(`Merge branch 'task/TK-1-a' into ${temp}`)
      expect(branches(s.git)).toEqual([])
      expect(s.rgit('branch', '--show-current').trim()).toBe('')
      expect(s.rgit('rev-parse', 'HEAD').trim()).toBe(head)
      // 文档锁在快进后释放
      expect(existsSync(join(s.commonDir, ARTIFACT_LOCK))).toBe(false)
      // 重复调用（主工作分支已是该提交）照样视为已合并
      expect((await landReviewedCommit(s.repo, 'develop', head, deps)).kind).toBe('landed')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  both(
    '冲突 / 检查失败：reviewer 丢弃合并临时分支，主工作目录的 HEAD 与文件始终不变',
    async () => {
      const s = await setup()
      await s.put('README.md', '# 主工作目录上的改动\n')
      s.git('commit', '-q', '-am', 'docs: readme')
      const before = s.git('rev-parse', 'HEAD').trim()
      // 任务分支从旧提交切出，改了同一个文件 → 与 develop 冲突
      s.rgit('switch', '-q', '-c', 'task/TK-3-c', 'develop~1')
      await writeFile(join(s.reviewer, 'README.md'), '# 冲突的改动\n')
      s.rgit('commit', '-q', '-am', 'feat: c')
      s.rgit('switch', '-q', '--detach', 'develop')
      const temp = reviewBranchName('TK-3', new Date(2026, 0, 1))
      s.rgit('switch', '-q', '-c', temp, 'develop')
      expect(() => s.rgit('merge', '-q', '--no-ff', '--no-commit', 'task/TK-3-c')).toThrow()
      expect(s.rgit('diff', '--name-only', '--diff-filter=U').trim()).toBe('README.md')
      // 冲突期间主工作目录不受影响
      expect(s.git('rev-parse', 'HEAD').trim()).toBe(before)
      expect(s.git('status', '--porcelain')).toBe('')
      // 丢弃合并临时分支
      s.rgit('merge', '--abort')
      s.rgit('switch', '-q', '--detach', 'develop')
      s.rgit('branch', '-q', '-D', temp)
      expect(branches(s.git)).toEqual([])
      expect(s.git('rev-parse', 'develop').trim()).toBe(before)
      expect(await readFile(join(s.repo, 'README.md'), 'utf8')).toBe('# 主工作目录上的改动\n')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  both(
    '验证期间主工作分支前进：拒绝快进并列出主工作分支新增的改动；合入最新主工作分支后重新快进成功',
    async () => {
      const s = await setup()
      s.taskBranch('task/TK-4-d', 'src/d.ts', 'export const d = 1\n')
      const { temp, head } = s.review('TK-4', 'task/TK-4-d')
      // 文档入库让 develop 前进
      await s.put('docs/note.md', '# 说明\n')
      s.git('add', 'docs/note.md')
      s.git('commit', '-q', '-m', 'docs(discussion): D-1 说明')
      const advanced = s.git('rev-parse', 'HEAD').trim()
      const r = await landReviewedCommit(s.repo, 'develop', head, deps)
      expect(r).toEqual({ kind: 'stale', main: advanced, files: ['docs/note.md'] })
      expect(s.git('rev-parse', 'develop').trim()).toBe(advanced)
      expect(branches(s.git)).toEqual([temp])
      expect(existsSync(join(s.commonDir, ARTIFACT_LOCK))).toBe(false)
      // reviewer 在同一合并临时分支合入最新 develop 后重新验证
      s.rgit('merge', '-q', '--no-edit', 'develop')
      const head2 = s.rgit('rev-parse', 'HEAD').trim()
      expect((await landReviewedCommit(s.repo, 'develop', head2, deps)).kind).toBe('landed')
      expect(s.git('rev-parse', 'develop').trim()).toBe(head2)
      expect(existsSync(join(s.repo, 'src/d.ts'))).toBe(true)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  both(
    '发布锁 / 文档锁存在：快进暂缓，主工作分支不动；主工作目录未提交改动挡住 ff-only 时按 dirty 暂缓',
    async () => {
      const s = await setup()
      s.taskBranch('task/TK-5-e', 'README.md', '# 任务改了 README\n')
      const { head } = s.review('TK-5', 'task/TK-5-e')
      const before = s.git('rev-parse', 'develop').trim()

      await writeFile(join(s.commonDir, RELEASE_LOCK), '1')
      expect(await landReviewedCommit(s.repo, 'develop', head, deps)).toMatchObject({ kind: 'blocked', block: 'release_lock' })
      await unlink(join(s.commonDir, RELEASE_LOCK))

      await writeFile(join(s.commonDir, ARTIFACT_LOCK), 'other')
      expect(await landReviewedCommit(s.repo, 'develop', head, deps)).toMatchObject({ kind: 'blocked', block: 'artifact_lock' })
      // 别人的锁不能被释放
      expect(existsSync(join(s.commonDir, ARTIFACT_LOCK))).toBe(true)
      await unlink(join(s.commonDir, ARTIFACT_LOCK))

      await s.put('README.md', '# 主工作目录里没提交的改动\n')
      const dirty = await landReviewedCommit(s.repo, 'develop', head, deps)
      expect(dirty).toMatchObject({ kind: 'blocked', block: 'dirty' })
      expect(s.git('rev-parse', 'develop').trim()).toBe(before)
      expect(await readFile(join(s.repo, 'README.md'), 'utf8')).toBe('# 主工作目录里没提交的改动\n')
      expect(existsSync(join(s.commonDir, ARTIFACT_LOCK))).toBe(false)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '暂缓的快进：MergeDeferTracker 记下，锁解除后自动快进并记录合并结果；期间主工作分支前进则通知 reviewer 重新验证',
    async () => {
      const s = await setup()
      s.taskBranch('task/TK-6-f', 'src/f.ts', 'export const f = 1\n')
      s.taskBranch('task/TK-7-g', 'src/g.ts', 'export const g = 1\n')
      const f = s.review('TK-6', 'task/TK-6-f')
      s.rgit('switch', '-q', '--detach', 'develop')
      const g = s.review('TK-7', 'task/TK-7-g')
      const landed: Array<[string, string, string]> = []
      const reviewerMsgs: string[] = []
      const tracker = new MergeDeferTracker({
        git: realGit(),
        now: () => 0,
        setTimer: () => 0,
        clearTimer: () => undefined,
        repo: () => ({ path: s.repo, mainBranch: 'develop' }),
        exists: deps.exists,
        taskStatus: async () => 'review',
        notifyReviewer: (_k, text) => reviewerMsgs.push(text),
        notifyArchitect: () => undefined,
        land: (commit) => landReviewedCommit(s.repo, 'develop', commit, deps),
        onLanded: async (id, l: PendingLanding, commit) => {
          landed.push([id, l.actor, commit])
        }
      })
      await writeFile(join(s.commonDir, RELEASE_LOCK), '1')
      expect((await tracker.landOrDefer('TK-6', { commit: f.head, actor: 'demo-reviewer', note: '意见' })).kind).toBe('blocked')
      expect((await tracker.landOrDefer('TK-7', { commit: g.head, actor: 'demo-reviewer' })).kind).toBe('blocked')
      expect(tracker.pending).toEqual(['TK-6', 'TK-7'])
      // reviewer 重复 merge_defer 不会覆盖待快进的提交
      tracker.defer('TK-6', 'dirty')
      await tracker.tick()
      expect(landed).toEqual([])
      await unlink(join(s.commonDir, RELEASE_LOCK))
      await tracker.tick()
      // TK-6 先快进；TK-7 的提交不再以新的 develop 为祖先 → 通知 reviewer 重新验证
      expect(landed).toEqual([['TK-6', 'demo-reviewer', f.head]])
      expect(s.git('rev-parse', 'develop').trim()).toBe(f.head)
      expect(reviewerMsgs).toHaveLength(1)
      expect(reviewerMsgs[0]).toContain('TK-7')
      expect(reviewerMsgs[0]).toContain(STALE_LANDING_HINT)
      expect(reviewerMsgs[0]).toContain('src/f.ts')
      expect(tracker.pending).toEqual([])
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '主工作分支没有检出在任何目录：带旧值保护直接移动引用',
    async () => {
      const s = await setup()
      s.taskBranch('task/TK-8-h', 'src/h.ts', 'export const h = 1\n')
      const { head } = s.review('TK-8', 'task/TK-8-h')
      s.git('switch', '-q', '--detach')
      expect((await landReviewedCommit(s.repo, 'develop', head, deps)).kind).toBe('landed')
      expect(s.git('rev-parse', 'develop').trim()).toBe(head)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '提交不存在：invalid，不动任何东西',
    async () => {
      const s = await setup()
      const before = s.git('rev-parse', 'develop').trim()
      expect(await landReviewedCommit(s.repo, 'develop', 'deadbeef', deps)).toMatchObject({ kind: 'invalid' })
      expect(s.git('rev-parse', 'develop').trim()).toBe(before)
      expect(existsSync(join(s.commonDir, ARTIFACT_LOCK))).toBe(false)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '遗留合并临时分支清理：已合入的删除；未合入但任务已不在 review 的删除；仍在 review 的保留；检出它的 worktree 回到 detached',
    async () => {
      const s = await setup()
      s.taskBranch('task/TK-9-i', 'src/i.ts', 'i\n')
      s.taskBranch('task/TK-10-j', 'src/j.ts', 'j\n')
      s.taskBranch('task/TK-11-k', 'src/k.ts', 'k\n')
      const i = s.review('TK-9', 'task/TK-9-i')
      s.rgit('switch', '-q', '--detach', 'develop')
      // 已合入（别处快进过，合并临时分支没删）
      s.git('merge', '-q', '--ff-only', i.head)
      const j = s.review('TK-10', 'task/TK-10-j')
      s.rgit('switch', '-q', '--detach', 'develop')
      const k = s.review('TK-11', 'task/TK-11-k')
      // reviewer worktree 停在 TK-11 的合并临时分支上（任务已打回）
      const status: Record<string, string> = { 'TK-9': 'merged', 'TK-10': 'review', 'TK-11': 'rejected' }
      const removed = await cleanupReviewBranches(s.repo, 'develop', deps, { taskStatus: async (id) => status[id] })
      expect(removed.sort()).toEqual([i.temp, k.temp].sort())
      expect(branches(s.git)).toEqual([j.temp])
      expect(s.rgit('branch', '--show-current').trim()).toBe('')
      // mergedOnly：不删未合入的
      expect(await cleanupReviewBranches(s.repo, 'develop', deps, { mergedOnly: true })).toEqual([])
      expect(branches(s.git)).toEqual([j.temp])
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
