import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { migrateSlotProviders, type ProjectSlotInfo } from '../../../src/main/migrations/slotProvider'
import { loadSettings } from '../../../src/main/settings'

const SLOTS = ['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low']
/** 全部槽位都没填 modelProvider 的旧 Profile。 */
const legacy = (): Record<string, unknown> => ({ modelProfiles: { 性能组: Object.fromEntries(SLOTS.map((s) => [s, { model: 'sonnet' }])) } })
const slotOf = (raw: Record<string, unknown>, slot: string): unknown => ((raw['modelProfiles'] as Record<string, Record<string, unknown>>)['性能组'] as Record<string, unknown>)[slot]
const project = (sessions: ProjectSlotInfo['sessions'], modelProfile = '性能组'): ProjectSlotInfo => ({ slug: 'alpha', modelProfile, sessions })

describe('migrateSlotProviders（TK-288）', () => {
  it('所有绑定该槽位的会话 provider 一致：填这个 provider，保证行为不变', () => {
    const r = migrateSlotProviders(legacy(), [project([{ role: 'worker-1', modelProvider: 'glm', profileSlot: 'worker-middle' }, { role: 'worker-2', modelProvider: 'glm', profileSlot: 'worker-middle' }])])
    expect(r.changed).toBe(true)
    expect(slotOf(r.raw, 'worker-middle')).toEqual({ model: 'sonnet', modelProvider: 'glm' })
    expect(r.notes).toEqual([])
  })

  it('不一致：填 claude-official，并在 notes 里列出受影响的会话', () => {
    const r = migrateSlotProviders(legacy(), [project([{ role: 'worker-1', modelProvider: 'glm', profileSlot: 'worker-middle' }, { role: 'worker-2', modelProvider: 'claude-official', profileSlot: 'worker-middle' }])])
    expect(slotOf(r.raw, 'worker-middle')).toEqual({ model: 'sonnet', modelProvider: 'claude-official' })
    expect(r.notes).toHaveLength(1)
    expect(r.notes[0]).toContain('alpha/worker-1=glm')
    expect(r.notes[0]).toContain('alpha/worker-2=claude-official')
  })

  it('没有会话绑定：填 claude-official；没引用该 Profile 的项目不参与推断', () => {
    const r = migrateSlotProviders(legacy(), [project([{ role: 'worker-1', modelProvider: 'glm', profileSlot: 'worker-middle' }], '别的组')])
    expect(slotOf(r.raw, 'worker-middle')).toEqual({ model: 'sonnet', modelProvider: 'claude-official' })
    expect(r.notes).toEqual([])
  })

  it('幂等：已填的槽位不动；再次迁移无变化', () => {
    const once = migrateSlotProviders(legacy(), [project([{ role: 'worker-1', modelProvider: 'glm', profileSlot: 'plan' }])])
    expect(slotOf(once.raw, 'plan')).toEqual({ model: 'sonnet', modelProvider: 'glm' })
    const twice = migrateSlotProviders(once.raw, [project([{ role: 'worker-1', modelProvider: 'other', profileSlot: 'plan' }])])
    expect(twice.changed).toBe(false)
    expect(twice.raw).toEqual(once.raw)
  })
})

describe('落盘：读取 settings.json 时先备份再改写', () => {
  it('结合 project.json 推断 provider，备份写出，再次加载不重复迁移', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mig-slot-'))
    const orig = JSON.stringify(legacy())
    await writeFile(join(dir, 'settings.json'), orig)
    await mkdir(join(dir, 'projects', 'alpha'), { recursive: true })
    // 项目配置还是旧键 envProfile：推断时先按改名规则读取
    await writeFile(join(dir, 'projects', 'alpha', 'project.json'), JSON.stringify({ slug: 'alpha', modelProfile: '性能组', sessions: [{ role: 'worker-1', model: 'sonnet', cwd: 'worktree', envProfile: 'glm', profileSlot: 'worker-middle' }] }))
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const s = loadSettings(dir)
    expect(s.modelProfiles?.['性能组']['worker-middle']).toEqual({ model: 'sonnet', modelProvider: 'glm' })
    expect(s.modelProfiles?.['性能组']['plan']).toEqual({ model: 'sonnet', modelProvider: 'claude-official' })
    const backup = (await readdir(dir)).find((f) => f.startsWith('settings.json.bak-'))
    expect(backup).toBeDefined()
    expect(await readFile(join(dir, backup as string), 'utf8')).toBe(orig)
    loadSettings(dir)
    expect((await readdir(dir)).filter((f) => f.includes('.bak-'))).toHaveLength(1)
    vi.restoreAllMocks()
  })
})
