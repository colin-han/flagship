import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveAppPaths } from '../../../src/main/paths'
import {
  defaultSessions,
  defaultWorktreeRoot,
  ProjectStore,
  validateSlug
} from '../../../src/main/store/projectStore'
import type { ProjectConfig } from '../../../src/shared/types'
import { fillMissingIdentities } from '../../../src/shared/workerIdentity'
import { readdir } from 'node:fs/promises'

async function setup(): Promise<{ store: ProjectStore; projectDir: (s: string) => string }> {
  const appDataDir = await mkdtemp(join(tmpdir(), 'flagship-proj-'))
  const paths = resolveAppPaths({ appDataDir, isPackaged: false })
  return { store: new ProjectStore(paths), projectDir: paths.projectDir }
}

/** 新式配置（已分配 worker 编号，与 createProject 写入的一致），读取时不触发迁移 */
function cfg(slug: string): ProjectConfig {
  const ids = fillMissingIdentities({ sessions: defaultSessions() })
  return {
    ...legacyCfg(slug),
    sessions: ids.sessions,
    nextWorkerId: ids.nextWorkerId
  }
}

function legacyCfg(slug: string): ProjectConfig {
  return {
    slug,
    name: slug.toUpperCase(),
    repoPath: `/Users/x/projects/${slug}`,
    mainBranch: 'main',
    goal: 'goal',
    worktreeRoot: defaultWorktreeRoot(slug, false, '/Users/x'),
    sessions: defaultSessions()
  }
}

describe('worktreeSetup 校验', () => {
  it('合法配置可保存；空命令、多行命令、非法超时被拒绝', async () => {
    const { store } = await setup()
    await store.save({ ...cfg('flagship'), worktreeSetup: { command: './scripts/bootstrap.sh', timeoutSec: 600 } })
    expect((await store.get('flagship'))?.worktreeSetup).toEqual({ command: './scripts/bootstrap.sh', timeoutSec: 600 })
    await expect(store.save({ ...cfg('a1'), worktreeSetup: { command: '  ' } })).rejects.toThrow('不能为空')
    await expect(store.save({ ...cfg('a1'), worktreeSetup: { command: 'a\nb' } })).rejects.toThrow('单行')
    await expect(store.save({ ...cfg('a1'), worktreeSetup: { command: 'a', timeoutSec: 0 } })).rejects.toThrow('超时')
    await expect(store.update('flagship', (c) => ({ ...c, worktreeSetup: { command: 'x', timeoutSec: 1.5 } }))).rejects.toThrow('超时')
  })
})

describe('mergeChecks 校验（TK-421）', () => {
  it('合法配置可保存并读回；不合法被拒绝', async () => {
    const { store } = await setup()
    const mergeChecks = { commands: ['yarn lint'], tiers: [{ name: 'docs-only', when: ['docs/**'], commands: [] }], notes: 'n' }
    await store.save({ ...cfg('flagship'), mergeChecks })
    expect((await store.get('flagship'))?.mergeChecks).toEqual(mergeChecks)
    await expect(store.save({ ...cfg('a1'), mergeChecks: { commands: [] } })).rejects.toThrow('至少要有一条')
    await expect(store.update('flagship', (c) => ({ ...c, mergeChecks: { commands: ['a\nb'] } }))).rejects.toThrow('单行')
  })
})

describe('extraPrompts 校验', () => {
  it('合法可保存；非法键 / 超长被拒绝', async () => {
    const { store } = await setup()
    await store.save({ ...cfg('flagship'), extraPrompts: { common: 'c', reviewer: 'r' } })
    expect((await store.get('flagship'))?.extraPrompts).toEqual({ common: 'c', reviewer: 'r' })
    await expect(store.save({ ...cfg('a1'), extraPrompts: { 'Bad Key': 'x' } })).rejects.toThrow('不合法')
    await expect(store.update('flagship', (c) => ({ ...c, extraPrompts: { common: 'x'.repeat(20_001) } }))).rejects.toThrow('超过')
  })
})

describe('projectStore', () => {
  it('update 在锁内读改写，并发修改互不覆盖', async () => {
    const { store } = await setup()
    await store.save(cfg('flagship'))
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        store.update('flagship', (c) => ({ ...c, sessions: [...c.sessions, { role: `worker-${n + 1}`, model: 'm', cwd: 'worktree', modelProvider: 'claude-official' }] }))
      )
    )
    const roles = (await store.get('flagship'))?.sessions.map((s) => s.role) ?? []
    expect(roles).toHaveLength(defaultSessions().length + 5)
  })

  it('旧 project.json 里残留的 keywords（已下线的匹配词，TK-392）读取时被忽略，不报错', async () => {
    const { store, projectDir } = await setup()
    await mkdir(projectDir('old'), { recursive: true })
    await writeFile(join(projectDir('old'), 'project.json'), JSON.stringify({ ...cfg('old'), keywords: ['卡片', '停靠'] }), 'utf8')
    const loaded = await store.get('old')
    expect(loaded?.slug).toBe('old')
    expect(loaded?.name).toBe('OLD')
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
    expect(defaultSessions().map((s) => [s.role, s.model, s.cwd, s.modelProvider])).toEqual([
      ['triage', 'haiku', 'integration', 'claude-official'],
      ['architect', 'opus', 'worktree', 'claude-official'],
      ['worker-1', 'opus', 'worktree', 'claude-official'],
      ['worker-2', 'sonnet', 'worktree', 'claude-official'],
      ['worker-3', 'sonnet', 'worktree', 'claude-official'],
      ['worker-4', 'haiku', 'worktree', 'claude-official'],
      ['worker-5', 'haiku', 'worktree', 'claude-official'],
      ['reviewer', 'sonnet', 'worktree', 'claude-official'],
      ['task-manager', 'haiku', 'integration', 'claude-official']
    ])
    // TK-359：默认落在 ~/.flagship 下，按项目标识分目录，不再放在仓库旁边
    expect(defaultWorktreeRoot('flagship', false, '/Users/x')).toBe('/Users/x/.flagship/worktrees/flagship')
    expect(defaultWorktreeRoot('flagship', true, '/Users/x')).toBe('/Users/x/.flagship/worktrees-dev/flagship')
    expect(defaultWorktreeRoot('flagship')).toBe(join(homedir(), '.flagship', 'worktrees', 'flagship'))
  })
})

describe('项目图标校验（TK-84）', () => {
  it('合法 icon 原样保存与读取', async () => {
    const { store } = await setup()
    const icon = { name: 'Rocket', color: '#3b6fd8' }
    await store.save({ ...cfg('ico'), icon })
    expect((await store.get('ico'))?.icon).toEqual(icon)
  })

  it('读取时遇到未知图标名 / 颜色：回退到默认（去掉 icon）并记 warn，不影响项目其余内容', async () => {
    const { store, projectDir } = await setup()
    await mkdir(projectDir('bad'), { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await writeFile(join(projectDir('bad'), 'project.json'), JSON.stringify({ ...cfg('bad'), icon: { name: 'Nope', color: '#3b6fd8' } }))
    const got = await store.get('bad')
    expect(got?.icon).toBeUndefined()
    expect(got?.name).toBe('BAD')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Nope'))
    await writeFile(join(projectDir('bad'), 'project.json'), JSON.stringify({ ...cfg('bad'), icon: { name: 'Rocket', color: '#000000' } }))
    expect((await store.get('bad'))?.icon).toBeUndefined()
    warn.mockRestore()
  })

  it('写入时拒绝不合法的 icon', async () => {
    const { store } = await setup()
    await expect(store.save({ ...cfg('wr'), icon: { name: 'Nope', color: '#3b6fd8' } })).rejects.toThrow('项目图标不合法')
  })

  it('仓库文件图标（TK-99）：原样保存读取；旧数据（无 kind）仍可读；不合法路径读取时回退并 warn、写入时拒绝', async () => {
    const { store, projectDir } = await setup()
    await store.save({ ...cfg('fic'), icon: { kind: 'file', path: 'resources/icon.png' } })
    expect((await store.get('fic'))?.icon).toEqual({ kind: 'file', path: 'resources/icon.png' })
    await mkdir(projectDir('old'), { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await writeFile(join(projectDir('old'), 'project.json'), JSON.stringify({ ...cfg('old'), icon: { name: 'Rocket', color: '#3b6fd8' } }))
    expect((await store.get('old'))?.icon).toEqual({ name: 'Rocket', color: '#3b6fd8' })
    await writeFile(join(projectDir('old'), 'project.json'), JSON.stringify({ ...cfg('old'), icon: { kind: 'file', path: '../../etc/passwd.png' } }))
    expect((await store.get('old'))?.icon).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('图标文件路径不合法'))
    warn.mockRestore()
    await expect(store.save({ ...cfg('bad'), icon: { kind: 'file', path: '/abs/x.png' } })).rejects.toThrow('项目图标不合法')
  })
})

describe('worker 档位迁移（D-40）', () => {
  it('读取时旧档位 economy / standard / strong 迁为 L / M / H，认不出的去掉；下次保存写回', async () => {
    const { store, projectDir } = await setup()
    const base = cfg('flagship')
    const legacy = {
      ...base,
      sessions: [
        { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'x', kind: 'worker', tier: 'economy' },
        { role: 'worker-2', model: 'sonnet', cwd: 'worktree', modelProvider: 'x', kind: 'worker', tier: 'strong' },
        { role: 'worker-3', model: 'sonnet', cwd: 'worktree', modelProvider: 'x', kind: 'worker', tier: 'standard' },
        { role: 'worker-4', model: 'sonnet', cwd: 'worktree', modelProvider: 'x', kind: 'worker', tier: 'bogus' },
        { role: 'worker-5', model: 'sonnet', cwd: 'worktree', modelProvider: 'x', kind: 'worker', tier: 'H' }
      ]
    }
    await mkdir(projectDir('flagship'), { recursive: true })
    await writeFile(join(projectDir('flagship'), 'project.json'), JSON.stringify(legacy))
    const got = await store.get('flagship')
    expect(got?.sessions.map((s) => s.tier)).toEqual(['L', 'H', 'M', undefined, 'H'])
    expect(got?.sessions[3]).not.toHaveProperty('tier')
    await store.update('flagship', (c) => c)
    expect(await readFile(join(projectDir('flagship'), 'project.json'), 'utf8')).not.toMatch(/economy|strong|standard|bogus/)
  })
})

describe('worker 编号迁移（D-56）', () => {
  it('旧项目首次读取：按映射表编号、备份原文件；再次读取不再迁移', async () => {
    const { store, projectDir } = await setup()
    await mkdir(projectDir('flagship'), { recursive: true })
    const file = join(projectDir('flagship'), 'project.json')
    await writeFile(file, JSON.stringify(legacyCfg('flagship')))
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const got = await store.get('flagship')
      expect(got?.sessions.filter((s) => s.workerId !== undefined).map((s) => [s.role, s.workerId, s.displayName])).toEqual([
        ['architect', 0, 'Architect'],
        ['worker-1', 1, 'W-H-1'],
        ['worker-2', 2, 'W-M-1'],
        ['worker-3', 3, 'W-M-2'],
        ['worker-4', 4, 'W-L-1'],
        ['worker-5', 5, 'W-L-2']
      ])
      expect(got?.nextWorkerId).toBe(6)
      const backups = (await readdir(projectDir('flagship'))).filter((f) => f.startsWith('project.json.bak-'))
      expect(backups).toHaveLength(1)
      expect(JSON.parse(await readFile(join(projectDir('flagship'), backups[0]), 'utf8'))).not.toHaveProperty('nextWorkerId')
      expect(log.mock.calls.some(([m]) => String(m).includes('worker 编号'))).toBe(true)

      const written = await readFile(file, 'utf8')
      expect(await store.get('flagship')).toEqual(got)
      expect(await readFile(file, 'utf8')).toBe(written)
      expect((await readdir(projectDir('flagship'))).filter((f) => f.startsWith('project.json.bak-'))).toHaveLength(1)
    } finally {
      log.mockRestore()
    }
  })
})

it('旧的压力段设置改成全量测试：命令原样带过来，每晚运行关闭，写回文件并备份；只做一次', async () => {
  const { store, projectDir } = await setup()
  await store.save(cfg('demo'))
  const file = join(projectDir('demo'), 'project.json')
  const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
  await writeFile(file, JSON.stringify({ ...raw, mergeChecks: { commands: ['yarn lint'], stress: { commands: ['yarn slow', 'yarn e2e'] } } }))
  const want = { commands: ['yarn lint'], full: { commands: [{ run: 'yarn slow' }, { run: 'yarn e2e' }] } }
  expect((await store.get('demo'))?.mergeChecks).toEqual(want)
  expect((JSON.parse(await readFile(file, 'utf8')) as ProjectConfig).mergeChecks).toEqual(want)
  const files = await readdir(projectDir('demo'))
  expect(files).toContain('full-test-notice.json')
  await store.get('demo')
  expect(await readdir(projectDir('demo'))).toEqual(files)
})
