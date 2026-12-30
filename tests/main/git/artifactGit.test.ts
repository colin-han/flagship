import { rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect } from 'vitest'
import { ARTIFACT_LOCK, commitPaths, realGit, RELEASE_LOCK, withArtifactLock, type ArtifactGitDeps } from '../../../src/main/artifacts/artifactGit'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeRepo } from './artifactRepo'
import { both, it } from '../../helpers/realGit'

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

/** 注入时钟：sleep 推进时间并回调（用例在回调里解除阻塞） */
function fakeDeps(onSleep: (n: number) => Promise<void> | void = () => undefined): ArtifactGitDeps & { waits: string[] } {
  let now = 0
  let n = 0
  const waits: string[] = []
  return {
    git: realGit(),
    now: () => now,
    sleep: async (ms) => {
      now += ms
      await onSleep(++n)
    },
    onWait: (reason) => waits.push(reason),
    waits
  }
}

describe('Artifact 提交到主工作目录（TK-339）', () => {
  both(
    '只提交给定路径；没有变化时不提交；删除的路径一并提交',
    async () => {
      const r = await makeRepo()
      roots.push(r.root)
      await r.put('docs/a.md', '# A')
      await r.put('other.txt', '不该被提交')
      const deps = fakeDeps()
      const sha = await commitPaths(r.repo, ['docs/a.md'], 'docs(artifact): a', deps)
      expect(sha).toMatch(/^[0-9a-f]{40}$/)
      expect(r.git('show', '--name-only', '--format=%s', 'HEAD').trim().split('\n')).toEqual(['docs(artifact): a', '', 'docs/a.md'])
      expect(r.git('status', '--porcelain')).toContain('?? other.txt')
      expect(await commitPaths(r.repo, ['docs/a.md'], 'again', deps)).toBeUndefined()
      await unlink(join(r.repo, 'docs/a.md'))
      expect(await commitPaths(r.repo, ['docs/a.md', 'docs/never.md'], 'rm', deps)).toMatch(/^[0-9a-f]{40}$/)
      expect(r.git('ls-files', 'docs')).toBe('')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '主工作目录正在合并（MERGE_HEAD）/ 发布同步中：等待重试，解除后提交',
    async () => {
      const r = await makeRepo()
      roots.push(r.root)
      const gitDir = join(r.repo, '.git')
      await writeFile(join(gitDir, 'MERGE_HEAD'), r.git('rev-parse', 'HEAD'))
      await writeFile(join(gitDir, RELEASE_LOCK), '1')
      const deps = fakeDeps(async (n) => {
        if (n === 1) await unlink(join(gitDir, RELEASE_LOCK))
        if (n === 2) await unlink(join(gitDir, 'MERGE_HEAD'))
      })
      let ran = false
      await withArtifactLock(r.repo, 'develop', async () => {
        ran = true
        // 持锁期间锁文件存在
        expect(r.git('rev-parse', '--git-common-dir').trim()).toBe('.git')
        await expect(import('node:fs/promises').then((m) => m.stat(join(gitDir, ARTIFACT_LOCK)))).resolves.toBeTruthy()
      }, deps)
      expect(ran).toBe(true)
      expect(deps.waits).toHaveLength(2)
      expect(deps.waits[0]).toContain('发布脚本')
      expect(deps.waits[1]).toContain('MERGE_HEAD')
      await expect(import('node:fs/promises').then((m) => m.stat(join(gitDir, ARTIFACT_LOCK)))).rejects.toThrow()
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '主工作目录检出的不是主工作分支：立即报错（不等待、不退避），原因写明下一步',
    async () => {
      const r = await makeRepo()
      roots.push(r.root)
      r.git('switch', '-q', '-c', 'other')
      const deps = fakeDeps()
      await expect(withArtifactLock(r.repo, 'develop', async () => 'never', deps, 10_000)).rejects.toThrow(/不能提交 artifact.*不在主工作分支 develop.*切回 develop/)
      expect(deps.waits).toHaveLength(0)
      await expect(import('node:fs/promises').then((m) => m.stat(join(r.repo, '.git', ARTIFACT_LOCK)))).rejects.toThrow()
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '另一个进程持有 artifact 锁时等待',
    async () => {
      const r = await makeRepo()
      roots.push(r.root)
      const lock = join(r.repo, '.git', ARTIFACT_LOCK)
      await writeFile(lock, 'other')
      const deps = fakeDeps(async () => unlink(lock))
      expect(await withArtifactLock(r.repo, 'develop', async () => 'ok', deps)).toBe('ok')
      expect(deps.waits[0]).toContain('另一个 artifact 写入')
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
