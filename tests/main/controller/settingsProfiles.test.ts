import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsService, type SettingsServiceHost } from '../../../src/main/controller/settingsOps'
import { configureProfiles } from '../../../src/main/session/modelProvider'
import { fakeCipher } from '../../helpers/fakeCipher'
import { loadSettings, type ModelProviderMigration } from '../../../src/main/settings'

const SECRET = 'sk-import-SECRET-abcdef123456'
const TOML = `[env]\nANTHROPIC_AUTH_TOKEN = "${SECRET}"\nANTHROPIC_BASE_URL = "https://open.bigmodel.cn/api/anthropic"\nANTHROPIC_DEFAULT_HAIKU_MODEL = "glm-4.7"\n`

let dir: string
let coser: string
let svc: SettingsService
let settings: Record<string, unknown>
let projects: { sessions: { model: string }[] }[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'settingsprof-'))
  coser = join(dir, 'coser')
  settings = {}
  projects = []
  configureProfiles({ custom: {} })
  const host = {
    deps: { paths: { dataDir: dir, mcpPort: 0 }, secretCipher: fakeCipher(), settings, host: { broadcast: () => undefined } },
    sleepGuard: { refresh: async () => undefined },
    store: { list: async () => projects },
    // 智能 Profile（TK-333）：这些用例不涉及网络确认
    smartNetwork: { defaults: () => ({}), gate: { confirmedMap: () => ({}) }, refresh: async () => undefined },
    coordinator: { settingsChanged: () => undefined },
    resources: { settingsChanged: () => undefined }
  } as unknown as SettingsServiceHost
  svc = new SettingsService(host, { coserDir: coser })
  const { mkdir } = await import('node:fs/promises')
  await mkdir(coser, { recursive: true })
  await writeFile(join(coser, 'glm.toml'), TOML)
})
afterEach(async () => {
  configureProfiles({ custom: {} })
  await rm(dir, { recursive: true, force: true })
})

describe('从 coser 导入 profile（TK-189）', () => {
  it('密钥值只进加密密钥库：settings.json / 返回值 / 设置视图 / 磁盘文件里都没有明文', async () => {
    const r = await svc.importCoserProfile('glm')
    expect(r).toEqual({ name: 'glm', secretKeys: ['ANTHROPIC_AUTH_TOKEN'] })
    expect(svc.readSecrets()).toEqual({ ANTHROPIC_AUTH_TOKEN: SECRET })
    expect(await readFile(join(dir, 'secrets.json'), 'utf8')).not.toContain(SECRET)
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain(SECRET)
    const view = await svc.getSettings()
    expect(JSON.stringify(view)).not.toContain(SECRET)
    expect(view.secretKeys).toContain('ANTHROPIC_AUTH_TOKEN')
    expect(view.settings.modelProviders?.glm.secretKeys).toEqual(['ANTHROPIC_AUTH_TOKEN'])
    expect(view.settings.modelProviders?.glm.set.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-4.7')
    expect(view.settings.contextWindow?.models).toMatchObject({ 'glm-4.7': 200_000 })
  })

  it('密钥库已有不同的同名密钥时拒绝，确认覆盖后才写；同名 profile 不能重复导入', async () => {
    svc.secrets.set({ ANTHROPIC_AUTH_TOKEN: 'other-profile-token' })
    await expect(svc.importCoserProfile('glm')).rejects.toThrow('已有不同的 ANTHROPIC_AUTH_TOKEN')
    expect(svc.readSecrets().ANTHROPIC_AUTH_TOKEN).toBe('other-profile-token')
    await svc.importCoserProfile('glm', { overwriteSecrets: true })
    expect(svc.readSecrets().ANTHROPIC_AUTH_TOKEN).toBe(SECRET)
    await expect(svc.importCoserProfile('glm')).rejects.toThrow('已存在')
  })

  it('setEnvSecret 加密写入密钥库；空值被拒绝；列表不含密钥值', async () => {
    await svc.setEnvSecret('ANTHROPIC_AUTH_TOKEN', ` ${SECRET} `)
    expect(svc.readSecrets()).toEqual({ ANTHROPIC_AUTH_TOKEN: SECRET })
    await expect(svc.setEnvSecret('ANTHROPIC_AUTH_TOKEN', '  ')).rejects.toThrow('不能为空')
    expect(JSON.stringify(await svc.listCoserProfiles())).not.toContain(SECRET)
  })

  it('测试连接：profile 缺密钥时给出明确原因；内置 profile 不可测', async () => {
    await svc.importCoserProfile('glm')
    await rm(join(dir, 'secrets.json'))
    const r = await svc.testProfileConnection('glm')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('ANTHROPIC_AUTH_TOKEN')
    expect((await svc.testProfileConnection('claude-official')).ok).toBe(false)
  })
})

describe('历史遗留的“KEY=token”变量名迁移（TK-206）', () => {
  const TOKEN = 'sk-legacy-LEAKED-token-123456'
  const corrupt = { modelProviders: { p1: { set: { ANTHROPIC_BASE_URL: 'https://x.test' }, clear: [], secretKeys: [`ANTHROPIC_AUTH_TOKEN=${TOKEN}`] } } }

  async function boot(): Promise<ModelProviderMigration | undefined> {
    await writeFile(join(dir, 'settings.json'), JSON.stringify(corrupt))
    let m: ModelProviderMigration | undefined
    Object.assign(settings, loadSettings(dir, (x) => (m = x)))
    return m
  }

  it('值写入密钥库、settings.json 清理落盘，磁盘文件与设置视图里都没有值', async () => {
    const m = await boot()
    expect(m).toBeDefined()
    await svc.migrateModelProviders(m as ModelProviderMigration)
    expect(svc.readSecrets()).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN })
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain(TOKEN)
    expect(await readFile(join(dir, 'secrets.json'), 'utf8')).not.toContain(TOKEN)
    const view = await svc.getSettings()
    expect(JSON.stringify(view)).not.toContain(TOKEN)
    expect(view.settings.modelProviders?.p1.secretKeys).toEqual(['ANTHROPIC_AUTH_TOKEN'])
  })

  it('密钥库里已有同名密钥时不覆盖；日志不含值', async () => {
    svc.secrets.set({ ANTHROPIC_AUTH_TOKEN: 'existing-token' })
    const logs: string[] = []
    const orig = console.log
    console.log = (...a: unknown[]) => void logs.push(a.join(' '))
    try {
      await svc.migrateModelProviders((await boot()) as ModelProviderMigration)
    } finally {
      console.log = orig
    }
    expect(svc.readSecrets().ANTHROPIC_AUTH_TOKEN).toBe('existing-token')
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain(TOKEN)
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(logs.join('\n')).toContain('已清理')
  })
})

describe('用过的自定义模型（TK-217）', () => {
  it('recordCustomModel：非预设进列表、最近使用的在前、去重；预设不记；落盘 settings.json', async () => {
    await svc.recordCustomModel('glm-4.7')
    await svc.recordCustomModel('claude-opus-4-5')
    await svc.recordCustomModel('glm-4.7') // 已在列表：提到最前而不是重复
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual(['glm-4.7', 'claude-opus-4-5'])
    await svc.recordCustomModel('sonnet') // 预设别名不记
    await svc.recordCustomModel('-x') // 非法名不记
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual(['glm-4.7', 'claude-opus-4-5'])
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).recentCustomModels).toEqual(['glm-4.7', 'claude-opus-4-5'])
  })

  it('recordCustomModel：超过 10 个时截断保留最近的', async () => {
    for (let i = 9; i >= 1; i--) await svc.recordCustomModel(`m-${i}`) // 落盘后顺序 m-1..m-9
    await svc.recordCustomModel('m-10')
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual(['m-10', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8', 'm-9'])
    await svc.recordCustomModel('m-11')
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual(['m-11', 'm-10', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8'])
  })

  it('backfillRecentCustomModels：settings 未初始化时从全部项目收集非预设模型；已初始化（含空数组）则不动', async () => {
    projects = [
      { sessions: [{ model: 'sonnet' }, { model: 'glm-4.7' }] },
      { sessions: [{ model: 'glm-5.3-flash[1m]' }, { model: 'opus' }] }
    ]
    await svc.backfillRecentCustomModels()
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual(['glm-4.7', 'glm-5.3-flash[1m]'])
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).recentCustomModels).toEqual(['glm-4.7', 'glm-5.3-flash[1m]'])
    // 已初始化后不再覆盖
    await svc.updateSettings({ recentCustomModels: ['glm-4.7'] })
    await svc.backfillRecentCustomModels()
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual(['glm-4.7'])
  })

  it('backfillRecentCustomModels：没有非预设模型时也落盘空数组（标记已初始化，避免每次启动都扫描）', async () => {
    projects = [{ sessions: [{ model: 'sonnet' }] }]
    await svc.backfillRecentCustomModels()
    expect((await svc.getSettings()).settings.recentCustomModels).toEqual([])
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).recentCustomModels).toEqual([])
  })
})

describe('保存 Profile 时校验槽位 context 上限（TK-59）', () => {
  const slots = (patch: Record<string, { model: string; modelProvider: string; contextLimit?: number }> = {}): Record<string, { model: string; modelProvider: string; contextLimit?: number }> =>
    Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, patch[s] ?? { model: 'sonnet', modelProvider: 'claude-official' }]))
  /** updateSettings 保存 Profile 会通知运行中的项目；这些用例没有运行中的项目 */
  const svcWithProfiles = (): SettingsService => {
    const host = {
      deps: { paths: { dataDir: dir, mcpPort: 0 }, secretCipher: fakeCipher(), settings, host: { broadcast: () => undefined } },
      sleepGuard: { refresh: async () => undefined },
      store: { list: async () => projects },
      smartNetwork: { defaults: () => ({}), gate: { confirmedMap: () => ({}) }, refresh: async () => undefined },
      applyModelProfilesChange: async () => undefined,
      contexts: new Map(),
      coordinator: { settingsChanged: () => undefined },
    resources: { settingsChanged: () => undefined }
    } as unknown as SettingsServiceHost
    return new SettingsService(host)
  }

  it('槽位上限超过该槽位模型的窗口被拒绝（带槽位路径）；窗口内的值与 0 通过', async () => {
    const s = svcWithProfiles()
    // glm-4.7 非官方模型：默认窗口 200k，400k 超过
    await expect(s.updateSettings({ modelProfiles: { 组: slots({ plan: { model: 'glm-4.7', modelProvider: 'claude-official', contextLimit: 400_000 } }) } })).rejects.toThrow(/槽位 plan 的 context 上限超过模型窗口/)
    await expect(s.updateSettings({ modelProfiles: { 组: slots({ plan: { model: 'glm-4.7', modelProvider: 'claude-official', contextLimit: 200_000 } }) } })).resolves.toBeDefined()
    // 官方模型 sonnet 窗口 1M：400k 与 0（不限）都可以
    await s.updateSettings({ modelProfiles: { 组: slots({ plan: { model: 'sonnet', modelProvider: 'claude-official', contextLimit: 400_000 }, 'worker-low': { model: 'sonnet', modelProvider: 'claude-official', contextLimit: 0 } }) } })
    const saved = (await s.getSettings()).settings.modelProfiles?.['组']
    expect(saved?.plan).toEqual({ model: 'sonnet', modelProvider: 'claude-official', contextLimit: 400_000 })
    expect(saved?.['worker-low']).toEqual({ model: 'sonnet', modelProvider: 'claude-official', contextLimit: 0 })
  })
})
