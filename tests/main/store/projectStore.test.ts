import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveAppPaths } from '../../../src/main/paths'
import {
  defaultSessions,
  defaultWorktreeRoot,
  ProjectStore,
  validateSlug
} from '../../../src/main/store/projectStore'
import type { ProjectConfig } from '../../../src/shared/types'

async function setup(): Promise<{ store: ProjectStore; projectDir: (s: string) => string }> {
  const appDataDir = await mkdtemp(join(tmpdir(), 'flagship-proj-'))
  const paths = resolveAppPaths({ appDataDir, isPackaged: false })
  return { store: new ProjectStore(paths), projectDir: paths.projectDir }
}

function cfg(slug: string): ProjectConfig {
  return {
    slug,
    name: slug.toUpperCase(),
    repoPath: `/Users/x/projects/${slug}`,
    mainBranch: 'main',
    goal: 'goal',
    worktreeRoot: defaultWorktreeRoot(`/Users/x/projects/${slug}`),
    sessions: defaultSessions()
  }
}

describe('projectStore', () => {
  it('update 在锁内读改写，并发修改互不覆盖', async () => {
    const { store } = await setup()
    await store.save(cfg('flagship'))
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        store.update('flagship', (c) => ({ ...c, sessions: [...c.sessions, { role: `worker-${n + 1}`, model: 'm', cwd: 'worktree', envProfile: 'claude-official' }] }))
      )
    )
    const roles = (await store.get('flagship'))?.sessions.map((s) => s.role) ?? []
    expect(roles).toHaveLength(defaultSessions().length + 5)
  })

  it('update 不允许改 slug；项目不存在时报错', async () => {
    const { store } = await setup()
    await store.save(cfg('flagship'))
    await expect(store.update('flagship', (c) => ({ ...c, slug: 'other' }))).rejects.toThrow('不能修改项目标识')
    await expect(store.update('missing', (c) => c)).rejects.toThrow('不存在')
    expect(await store.get('flagship')).toEqual(cfg('flagship'))
  })

  it('save 后 get 往返', async () => {
    const { store } = await setup()
    await store.save(cfg('flagship'))
    expect(await store.get('flagship')).toEqual(cfg('flagship'))
    expect(await store.get('missing')).toBeUndefined()
  })

  it('list 按 slug 排序并跳过无 project.json 的目录', async () => {
    const { store, projectDir } = await setup()
    await store.save(cfg('beta'))
    await store.save(cfg('alpha'))
    await mkdir(projectDir('empty'), { recursive: true })
    expect((await store.list()).map((c) => c.slug)).toEqual(['alpha', 'beta'])
  })

  it('空数据目录 list 返回空数组', async () => {
    const { store } = await setup()
    expect(await store.list()).toEqual([])
  })

  it('project.json 损坏时 list/get 抛出指明文件的中文错误', async () => {
    const { store, projectDir } = await setup()
    await mkdir(projectDir('bad'), { recursive: true })
    await writeFile(join(projectDir('bad'), 'project.json'), '{oops')
    await expect(store.list()).rejects.toThrow(/project\.json.*解析|解析.*project\.json/)
    await expect(store.get('bad')).rejects.toThrow(/project\.json/)
  })

  it('save 拒绝非法 slug', async () => {
    const { store } = await setup()
    await expect(store.save(cfg('Flag'))).rejects.toThrow()
  })

  it('validateSlug', () => {
    expect(() => validateSlug('Flag')).toThrow()
    expect(() => validateSlug('a')).toThrow()
    expect(() => validateSlug('../x')).toThrow()
    expect(() => validateSlug('flagship-2')).not.toThrow()
  })

  it('defaultSessions 与 defaultWorktreeRoot', () => {
    expect(defaultSessions().map((s) => [s.role, s.model, s.cwd, s.envProfile])).toEqual([
      ['triage', 'haiku', 'repo', 'claude-official'],
      ['architect', 'opus', 'worktree', 'claude-official'],
      ['worker-1', 'sonnet', 'worktree', 'claude-official'],
      ['reviewer', 'sonnet', 'integration', 'claude-official'],
      ['task-manager', 'haiku', 'repo', 'claude-official']
    ])
    expect(defaultWorktreeRoot('/Users/x/projects/flagship')).toBe('/Users/x/projects/flagship-worktrees')
  })
})
