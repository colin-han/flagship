import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { planLowWorker, readMarker, runLowWorkerMigration, type LowWorkerMigrationDeps } from '../../../src/main/migrations/addLowWorker'
import type { ProjectConfig, SessionConfig } from '../../../src/shared/types'

const worker = (role: string, id: number, displayName: string, over: Partial<SessionConfig> = {}): SessionConfig => ({ role, model: 'haiku', cwd: 'worktree', modelProvider: 'claude-official', kind: 'worker', workerId: id, displayName, ...over })
const project = (slug: string, sessions: SessionConfig[], over: Partial<ProjectConfig> = {}): ProjectConfig => ({ slug, name: slug, repoPath: '/r', sessions, nextWorkerId: 5, ...over }) as ProjectConfig
const withL1 = (slug: string, over: Partial<ProjectConfig> = {}): ProjectConfig =>
  project(slug, [worker('worker-4', 4, 'W-L-1', { model: 'glm-4', modelProvider: 'glm', profileSlot: 'worker-low', contextLimit: 200000 })], over)

describe('planLowWorker（TK-369）', () => {
  it('有 W-L-1：配置与它一致，绑定 worker-low，编号自动分配', () => {
    const s = planLowWorker(withL1('a'))
    expect(s).toMatchObject({ role: 'w-5', workerId: 5, displayName: 'W-L-2', model: 'glm-4', modelProvider: 'glm', profileSlot: 'worker-low', contextLimit: 200000, kind: 'worker', cwd: 'worktree' })
  })

  it('没有 W-L-1：用 L 档默认值并绑定 worker-low 槽位', () => {
    expect(planLowWorker(project('a', []))).toMatchObject({ model: 'haiku', modelProvider: 'claude-official', profileSlot: 'worker-low', displayName: 'W-L-2' })
  })

  it('已有 W-L-2（不分大小写）跳过；归档项目跳过', () => {
    expect(planLowWorker(project('a', [worker('w-9', 9, 'w-l-2')]))).toBeUndefined()
    expect(planLowWorker(withL1('a', { archived: true }))).toBeUndefined()
  })

  it('内部角色名被手工占用时编号往后找', () => {
    const s = planLowWorker(project('a', [worker('w-5', 1, 'W-H-1')], { nextWorkerId: 5 }))
    expect(s?.role).toBe('w-6')
    expect(s?.workerId).toBe(6)
  })
})

async function setup(projects: ProjectConfig[], failing: string[] = []): Promise<{ deps: LowWorkerMigrationDeps; calls: string[]; logs: string[]; file: string }> {
  const file = join(await mkdtemp(join(tmpdir(), 'flagship-mig-')), 'migrations', 'add-w-l-2.json')
  const calls: string[] = []
  const logs: string[] = []
  const deps: LowWorkerMigrationDeps = {
    markerFile: file,
    listProjects: async () => projects,
    log: (t) => logs.push(t),
    addTo: async (slug) => {
      calls.push(slug)
      if (failing.includes(slug)) throw new Error('磁盘已满')
      const p = projects.find((x) => x.slug === slug)
      return p ? planLowWorker(p) : undefined
    }
  }
  return { deps, calls, logs, file }
}

describe('runLowWorkerMigration（TK-369）', () => {
  it('有 W-L-1 的补上；已有 W-L-2 与归档项目跳过', async () => {
    const { deps, calls } = await setup([withL1('a'), project('b', [worker('w-9', 9, 'W-L-2')]), withL1('c', { archived: true })])
    const r = await runLowWorkerMigration(deps)
    expect(r.added).toEqual(['a'])
    expect(r.skipped).toEqual(['b', 'c'])
    expect(calls).toEqual(['a'])
  })

  it('只执行一次：第二次启动什么都不做', async () => {
    const { deps, calls, file } = await setup([withL1('a')])
    await runLowWorkerMigration(deps)
    expect(readMarker(file)).toEqual({ done: true })
    const again = await runLowWorkerMigration(deps)
    expect(again.ran).toBe(false)
    expect(calls).toEqual(['a'])
  })

  it('单个项目失败：其他项目照常完成，失败项目记入 pending，下次只重试它', async () => {
    const failing = ['b']
    const { deps, calls, logs, file } = await setup([withL1('a'), withL1('b'), withL1('c')], failing)
    const r = await runLowWorkerMigration(deps)
    expect(r.added).toEqual(['a', 'c'])
    expect(r.failed).toEqual([{ slug: 'b', error: '磁盘已满' }])
    expect(readMarker(file)).toEqual({ done: false, pending: ['b'] })
    expect(logs.some((l) => l.includes('b') && l.includes('磁盘已满'))).toBe(true)

    failing.length = 0
    calls.length = 0
    const retry = await runLowWorkerMigration(deps)
    expect(calls).toEqual(['b'])
    expect(retry.added).toEqual(['b'])
    expect(readMarker(file)).toEqual({ done: true })
  })
})
