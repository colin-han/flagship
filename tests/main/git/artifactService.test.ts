import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { ArtifactService, nextLocalMidnight } from '../../../src/main/artifacts/artifactService'
import type { ArtifactDiscussionFile, ArtifactsChanged } from '../../../src/shared/artifacts'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'
import { makeRepo } from './artifactRepo'

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

/** 本地时间 2026-11-30 23:59:00 */
const LATE = new Date(2026, 10, 30, 23, 59, 0).getTime()

async function setup(start = LATE) {
  const r = await makeRepo()
  roots.push(r.root)
  let now = start
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  const changes: ArtifactsChanged[] = []
  const svc = new ArtifactService({
    cfg: () => ({ repoPath: r.repo, mainBranch: 'develop', artifactDir: 'docs/artifacts' }),
    dataDir: r.dataDir,
    git: { git: realGit(), sleep: async () => undefined, now: () => now },
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      ;(t as { cleared: boolean }).cleared = true
    },
    onChange: (c) => changes.push(c)
  })
  const advance = (ms: number): void => {
    now += ms
  }
  return { ...r, svc, timers, changes, advance, nowOf: () => now }
}

const readDisc = async (repo: string, rel: string): Promise<ArtifactDiscussionFile> => JSON.parse(await readFile(join(repo, 'docs/artifacts', rel), 'utf8')) as ArtifactDiscussionFile

describe('Artifact 讨论暂存与入库（TK-339）', () => {
  it(
    'artifact_write：文档与暂存讨论在同一个提交入库，并与仓库里已有的 .discussion.json 合并',
    async () => {
      const t = await setup()
      await t.put('docs/artifacts/plan.md', '# 计划\n旧内容')
      await t.put('docs/artifacts/plan.discussion.json', JSON.stringify({ version: 1, doc: 'plan.md', messages: [{ at: '2026-11-01T00:00:00.000Z', actor: 'user', body: '历史问题' }] }))
      t.git('add', '.')
      t.git('commit', '-q', '-m', 'seed')
      await t.svc.addMessage('plan.md', 'user', '请补充风险一节')
      t.advance(1000)
      await t.svc.addMessage('plan.md', 'p-architect', '好的')
      expect((await t.svc.list())[0]).toMatchObject({ id: 'plan.md', pending: 2 })
      // 暂存不进仓库
      expect((await readDisc(t.repo, 'plan.discussion.json')).messages).toHaveLength(1)
      const hist = (await t.svc.get('plan.md')).history
      expect(hist.map((m) => [m.body, m.pending ?? false])).toEqual([
        ['历史问题', false],
        ['请补充风险一节', true],
        ['好的', true]
      ])

      const r = await t.svc.write('plan.md', [{ path: 'plan.md', content: '# 计划\n## 风险\n…' }], '补充风险一节')
      expect(r.commit).toMatch(/^[0-9a-f]{40}$/)
      const files = t.git('show', '--name-only', '--format=%s', 'HEAD').trim().split('\n')
      expect(files).toEqual(['docs(artifact): 补充风险一节', '', 'docs/artifacts/plan.discussion.json', 'docs/artifacts/plan.md'])
      expect((await readDisc(t.repo, 'plan.discussion.json')).messages.map((m) => m.body)).toEqual(['历史问题', '请补充风险一节', '好的'])
      expect((await t.svc.list())[0].pending).toBe(0)
      expect(t.git('status', '--porcelain')).toBe('')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '新建文件夹文档；写入路径穿越 / 直接写讨论文件被拒绝',
    async () => {
      const t = await setup()
      const r = await t.svc.write('report', [
        { path: 'report/index.html', content: '<title>周报</title>' },
        { path: 'report/app.js', content: 'console.log(1)' }
      ], '新建周报')
      expect(r.doc).toMatchObject({ id: 'report', folder: true, title: '周报' })
      expect(t.git('ls-files', 'docs').trim().split('\n')).toEqual(['docs/artifacts/report/app.js', 'docs/artifacts/report/index.html'])
      await expect(t.svc.write('x.md', [{ path: '../../evil.md', content: 'x' }], 'x')).rejects.toThrow('不合法的写入路径')
      await expect(t.svc.write('x.md', [{ path: '/etc/x.md', content: 'x' }], 'x')).rejects.toThrow('不合法的写入路径')
      await expect(t.svc.write('report', [{ path: 'report/index.discussion.json', content: '{}' }], 'x')).rejects.toThrow('不能直接写讨论文件')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '每天本地 00:00 统一入库：一个提交包含所有有暂存讨论的文档',
    async () => {
      const t = await setup()
      await t.put('docs/artifacts/a.md', '# A')
      await t.put('docs/artifacts/b.md', '# B')
      await t.put('docs/artifacts/c.md', '# C')
      t.git('add', '.')
      t.git('commit', '-q', '-m', 'seed')
      await t.svc.addMessage('a.md', 'user', '问 A')
      await t.svc.addMessage('b.md', 'user', '问 B')
      t.svc.start()
      const midnight = t.timers.find((x) => x.ms === nextLocalMidnight(LATE) - LATE)
      expect(midnight?.ms).toBe(60_000)
      t.advance(60_000)
      midnight?.fn()
      await waitFor(() => expect(t.git('log', '-1', '--format=%s').trim()).toBe('docs(artifact): 每日入库：2 个文档的讨论'))
      expect(t.git('show', '--name-only', '--format=', 'HEAD').trim().split('\n')).toEqual(['docs/artifacts/a.discussion.json', 'docs/artifacts/b.discussion.json'])
      await waitFor(async () => expect((await t.svc.list()).every((d) => d.pending === 0)).toBe(true))
      // 入库后安排了下一次 00:00
      await waitFor(() => expect(t.timers.filter((x) => x.ms > 3_600_000 && !x.cleared)).toHaveLength(1))
      t.svc.stop()
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '启动时发现昨天的暂存讨论（错过了 00:00）：立即补做入库',
    async () => {
      const t = await setup()
      await t.put('docs/artifacts/a.md', '# A')
      t.git('add', '.')
      t.git('commit', '-q', '-m', 'seed')
      await t.svc.addMessage('a.md', 'user', '昨晚的问题')
      t.advance(2 * 3_600_000) // 第二天 01:59
      t.svc.start()
      await waitFor(() => expect(t.git('log', '-1', '--format=%s').trim()).toBe('docs(artifact): 补做每日入库：1 个文档的讨论'))
      t.svc.stop()
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '改名：git mv 同时移动文档与讨论文件，暂存讨论与 Pin 随之改键',
    async () => {
      const t = await setup()
      await t.put('docs/artifacts/old.md', '# 旧名')
      await t.put('docs/artifacts/old.discussion.json', JSON.stringify({ version: 1, doc: 'old.md', messages: [] }))
      t.git('add', '.')
      t.git('commit', '-q', '-m', 'seed')
      await t.svc.addMessage('old.md', 'user', '改名前的问题')
      await t.svc.setPinned('old.md', true)
      // 移进新文件夹：文件夹里只有这一个 md（加讨论文件），按识别规则成为文件夹文档 sub
      const r = await t.svc.rename('old.md', 'sub/new.md')
      expect(r.doc).toMatchObject({ id: 'sub', main: 'sub/new.md', pinned: true, pending: 1 })
      const status = t.git('show', '--name-status', '--format=%s', '-M', 'HEAD').trim().split('\n')
      expect(status[0]).toBe('docs(artifact): 改名 old.md → sub')
      // 文档本身是 git 认得出的改名；讨论文件同一提交里移走（内容里的 doc 字段同步更新，小文件可能显示为删除 + 新增）
      expect(status).toContain('R100\tdocs/artifacts/old.md\tdocs/artifacts/sub/new.md')
      expect(t.git('ls-files', 'docs').trim().split('\n')).toEqual(['docs/artifacts/sub/new.discussion.json', 'docs/artifacts/sub/new.md'])
      expect(t.git('status', '--porcelain')).toBe('')
      expect((await readDisc(t.repo, 'sub/new.discussion.json')).doc).toBe('sub')
      expect((await t.svc.get('sub')).history.map((m) => m.body)).toEqual(['改名前的问题'])
      // 文件夹文档改名：整个文件夹移动，讨论文件随之
      const r2 = await t.svc.rename('sub', 'renamed')
      expect(r2.doc).toMatchObject({ id: 'renamed', main: 'renamed/new.md', pinned: true, pending: 1 })
      expect(t.git('ls-files', 'docs').trim().split('\n')).toEqual(['docs/artifacts/renamed/new.discussion.json', 'docs/artifacts/renamed/new.md'])
      await t.put('docs/artifacts/single.md', '# S')
      await expect(t.svc.rename('single.md', 'x.txt')).rejects.toThrow('.md / .html')
      await expect(t.svc.rename('renamed', '../out')).rejects.toThrow('不合法的新路径')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '目录变化检测：外部修改后推送',
    async () => {
      const t = await setup()
      await t.put('docs/artifacts/a.md', '# A')
      expect(await t.svc.checkChanges()).toBe(false)
      await t.put('docs/artifacts/b.md', '# B')
      expect(await t.svc.checkChanges()).toBe(true)
      expect(t.changes.at(-1)).toEqual({})
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
