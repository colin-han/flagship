import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { migrateProjectRaw, migrateSettingsRaw } from '../../../src/main/migrations/modelProviderRename'
import { resolveAppPaths } from '../../../src/main/paths'
import { loadSettings } from '../../../src/main/settings'
import { ProjectStore } from '../../../src/main/store/projectStore'

const spec = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ model: 'opus', ...extra })
const slots = (extra: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, spec(extra)]))

describe('migrateSettingsRaw（TK-285）', () => {
  it('envProfiles → modelProviders，槽位 envProfile → modelProvider', () => {
    const r = migrateSettingsRaw({ envProfiles: { glm: { set: {} } }, modelProfiles: { 组: slots({ envProfile: 'glm' }) } })
    expect(r.changed).toBe(true)
    expect(r.raw['envProfiles']).toBeUndefined()
    expect(r.raw['modelProviders']).toEqual({ glm: { set: {} } })
    expect((r.raw['modelProfiles'] as Record<string, Record<string, unknown>>)['组']['plan']).toEqual({ model: 'opus', modelProvider: 'glm' })
  })

  it('幂等：已迁移的数据不再改动', () => {
    const once = migrateSettingsRaw({ envProfiles: { glm: {} }, modelProfiles: { 组: slots({ envProfile: 'glm' }) } }).raw
    const twice = migrateSettingsRaw(once)
    expect(twice.changed).toBe(false)
    expect(twice.raw).toEqual(once)
  })

  it('新旧键同时存在：以新键为准，旧键丢弃', () => {
    const r = migrateSettingsRaw({ envProfiles: { old: {} }, modelProviders: { fresh: {} }, modelProfiles: { 组: slots({ envProfile: 'old', modelProvider: 'fresh' }) } })
    expect(r.changed).toBe(true)
    expect(r.raw['modelProviders']).toEqual({ fresh: {} })
    expect((r.raw['modelProfiles'] as Record<string, Record<string, unknown>>)['组']['plan']).toEqual({ model: 'opus', modelProvider: 'fresh' })
  })
})

describe('migrateProjectRaw', () => {
  it('sessions[].envProfile → modelProvider，幂等', () => {
    const r = migrateProjectRaw({ slug: 'a', sessions: [{ role: 'triage', envProfile: 'claude-official' }, { role: 'x', envProfile: 'old', modelProvider: 'new' }] })
    expect(r.changed).toBe(true)
    expect(r.raw).toEqual({ slug: 'a', sessions: [{ role: 'triage', modelProvider: 'claude-official' }, { role: 'x', modelProvider: 'new' }] })
    expect(migrateProjectRaw(r.raw).changed).toBe(false)
  })
})

describe('落盘迁移：备份 + 幂等', () => {
  it('settings.json：先备份原文件再改写，再次加载不重复迁移', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mig-settings-'))
    const orig = JSON.stringify({ envProfiles: { glm: { set: { ANTHROPIC_BASE_URL: 'https://x.example' }, clear: [], secretKeys: [] } } })
    await writeFile(join(dir, 'settings.json'), orig)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    expect(loadSettings(dir).modelProviders?.['glm']).toBeDefined()
    const files = await readdir(dir)
    const backup = files.find((f) => f.startsWith('settings.json.bak-'))
    expect(backup).toBeDefined()
    expect(await readFile(join(dir, backup as string), 'utf8')).toBe(orig)
    const migrated = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>
    expect(migrated['envProfiles']).toBeUndefined()
    expect(migrated['modelProviders']).toBeDefined()
    loadSettings(dir)
    expect((await readdir(dir)).filter((f) => f.includes('.bak-'))).toHaveLength(1)
    vi.restoreAllMocks()
  })

  it('project.json：读取时迁移并备份，会话的模型与 provider 不变', async () => {
    const appDataDir = await mkdtemp(join(tmpdir(), 'mig-proj-'))
    const paths = resolveAppPaths({ appDataDir, isPackaged: false })
    const store = new ProjectStore(paths)
    const dir = paths.projectDir('alpha')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dir, { recursive: true })
    const legacy = { slug: 'alpha', name: 'A', repoPath: '/x', mainBranch: 'main', goal: 'g', worktreeRoot: '/w', sessions: [{ role: 'triage', model: 'haiku', cwd: 'repo', envProfile: 'my-proxy' }] }
    await writeFile(join(dir, 'project.json'), JSON.stringify(legacy))
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const cfg = await store.get('alpha')
    expect(cfg?.sessions[0]).toMatchObject({ role: 'triage', model: 'haiku', modelProvider: 'my-proxy' })
    expect((await readdir(dir)).filter((f) => f.startsWith('project.json.bak-'))).toHaveLength(1)
    expect(await readFile(join(dir, 'project.json'), 'utf8')).not.toContain('envProfile')
    await store.get('alpha')
    expect((await readdir(dir)).filter((f) => f.includes('.bak-'))).toHaveLength(1)
    vi.restoreAllMocks()
  })
})
