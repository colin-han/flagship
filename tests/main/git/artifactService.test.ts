import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { ArtifactService } from '../../../src/main/artifacts/artifactService'
import type { ArtifactDiscussionFile, ArtifactsChanged } from '../../../src/shared/artifacts'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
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

describe('Artifact 改名与变化检测（TK-339；讨论入库已由 D-74 取消）', () => {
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
