import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsService, type SettingsServiceHost } from '../../../src/main/controller/settingsOps'
import { configureProfiles } from '../../../src/main/session/envProfile'
import { fakeCipher } from '../../helpers/fakeCipher'
import { loadSettings, type EnvProfileMigration } from '../../../src/main/settings'

const SECRET = 'sk-import-SECRET-abcdef123456'
const TOML = `[env]\nANTHROPIC_AUTH_TOKEN = "${SECRET}"\nANTHROPIC_BASE_URL = "https://open.bigmodel.cn/api/anthropic"\nANTHROPIC_DEFAULT_HAIKU_MODEL = "glm-4.7"\n`

let dir: string
let coser: string
let svc: SettingsService
let settings: Record<string, unknown>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'settingsprof-'))
  coser = join(dir, 'coser')
  settings = {}
  configureProfiles({ custom: {} })
  const host = {
    deps: { paths: { dataDir: dir, mcpPort: 0 }, secretCipher: fakeCipher(), settings, host: { broadcast: () => undefined } },
    sleepGuard: { refresh: async () => undefined },
    store: { list: async () => [] }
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
    expect(view.settings.envProfiles?.glm.secretKeys).toEqual(['ANTHROPIC_AUTH_TOKEN'])
    expect(view.settings.envProfiles?.glm.set.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-4.7')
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
  const corrupt = { envProfiles: { p1: { set: { ANTHROPIC_BASE_URL: 'https://x.test' }, clear: [], secretKeys: [`ANTHROPIC_AUTH_TOKEN=${TOKEN}`] } } }

  async function boot(): Promise<EnvProfileMigration | undefined> {
    await writeFile(join(dir, 'settings.json'), JSON.stringify(corrupt))
    let m: EnvProfileMigration | undefined
    Object.assign(settings, loadSettings(dir, (x) => (m = x)))
    return m
  }

  it('值写入密钥库、settings.json 清理落盘，磁盘文件与设置视图里都没有值', async () => {
    const m = await boot()
    expect(m).toBeDefined()
    await svc.migrateEnvProfiles(m as EnvProfileMigration)
    expect(svc.readSecrets()).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN })
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain(TOKEN)
    expect(await readFile(join(dir, 'secrets.json'), 'utf8')).not.toContain(TOKEN)
    const view = await svc.getSettings()
    expect(JSON.stringify(view)).not.toContain(TOKEN)
    expect(view.settings.envProfiles?.p1.secretKeys).toEqual(['ANTHROPIC_AUTH_TOKEN'])
  })

  it('密钥库里已有同名密钥时不覆盖；日志不含值', async () => {
    svc.secrets.set({ ANTHROPIC_AUTH_TOKEN: 'existing-token' })
    const logs: string[] = []
    const orig = console.log
    console.log = (...a: unknown[]) => void logs.push(a.join(' '))
    try {
      await svc.migrateEnvProfiles((await boot()) as EnvProfileMigration)
    } finally {
      console.log = orig
    }
    expect(svc.readSecrets().ANTHROPIC_AUTH_TOKEN).toBe('existing-token')
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain(TOKEN)
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(logs.join('\n')).toContain('已清理')
  })
})
