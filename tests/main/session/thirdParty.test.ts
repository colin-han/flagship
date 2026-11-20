import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OFFICIAL_CLEAR, parseEnvLocal } from '../../../src/main/session/envProfile'
import { parseCoserToml, listCoserProfiles, readCoserProfile, splitCoserEnv } from '../../../src/main/session/coserImport'
import { applyEnvLocal, writeEnvLocal } from '../../../src/main/session/envLocalFile'
import { buildProbeRequest, scrub, testConnection, type FetchFn } from '../../../src/main/session/connectionTest'
import { resolveContextLimit } from '../../../src/main/session/contextUsage'
import { GLM_CONTEXT_WINDOWS, usesGlmModels, withGlmContextWindows } from '../../../src/shared/glmProfile'

const SECRET = 'sk-test-SECRET-1234567890'
const GLM_TOML = `# coser glm
[env]
ANTHROPIC_AUTH_TOKEN = "${SECRET}"
ANTHROPIC_BASE_URL = "https://open.bigmodel.cn/api/anthropic"
API_TIMEOUT_MS = "3000000"
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
ANTHROPIC_DEFAULT_HAIKU_MODEL = "glm-4.7"
ANTHROPIC_DEFAULT_FABLE_MODEL = 'glm-5.3'

[balance]
provider = "zhipu"
api_key_ref = "keychain:zhipu"
exhausted_below = 0.01
`

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'thirdparty-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('claude-official 清理列表（TK-189）', () => {
  it('包含第三方 profile 会设置的变量，切回官方不残留', () => {
    for (const k of ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'API_TIMEOUT_MS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_AUTH_TOKEN']) {
      expect(OFFICIAL_CLEAR).toContain(k)
    }
  })
})

describe('parseCoserToml / 导入拆分', () => {
  it('解析 [env] 与其他段，引号 / 注释 / 数字', () => {
    const t = parseCoserToml(GLM_TOML)
    expect(t.env.ANTHROPIC_BASE_URL).toBe('https://open.bigmodel.cn/api/anthropic')
    expect(t.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('glm-5.3')
    expect(t.balance.exhausted_below).toBe('0.01')
  })

  it('敏感值只进 secrets，profile 里只有键名；非敏感项进 set', () => {
    const { profile, secrets } = splitCoserEnv(parseCoserToml(GLM_TOML).env)
    expect(secrets).toEqual({ ANTHROPIC_AUTH_TOKEN: SECRET })
    expect(profile.secretKeys).toEqual(['ANTHROPIC_AUTH_TOKEN'])
    expect(JSON.stringify(profile)).not.toContain(SECRET)
    expect(profile.set.ANTHROPIC_BASE_URL).toBe('https://open.bigmodel.cn/api/anthropic')
    expect(profile.set.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  })

  it('列出 profile：只有文件名 / 端点 / 键名，不含值；读不了的跳过；路径穿越被拒绝', async () => {
    await writeFile(join(dir, 'glm.toml'), GLM_TOML)
    await writeFile(join(dir, 'notes.txt'), 'x')
    const list = await listCoserProfiles(dir)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ file: 'glm', baseUrl: 'https://open.bigmodel.cn/api/anthropic', secretKeys: ['ANTHROPIC_AUTH_TOKEN'] })
    expect(JSON.stringify(list)).not.toContain(SECRET)
    expect(await listCoserProfiles(join(dir, 'nope'))).toEqual([])
    await expect(readCoserProfile('../etc/passwd', dir)).rejects.toThrow('不合法')
    await expect(readCoserProfile('missing', dir)).rejects.toThrow('找不到')
  })
})

describe('.env.local 写入', () => {
  it('更新同名行、追加新行、保留注释与其他行；值含空白时加引号且可被 parseEnvLocal 读回', () => {
    const next = applyEnvLocal('# 注释\nA=1\nexport B=2\n', { B: '3', C: 'x y' })
    expect(next).toBe('# 注释\nA=1\nexport B=3\nC="x y"\n')
    expect(parseEnvLocal(next)).toEqual({ A: '1', B: '3', C: 'x y' })
  })

  it('拒绝非法键名与含换行的值', () => {
    expect(() => applyEnvLocal('', { 'a b': '1' })).toThrow('不合法')
    expect(() => applyEnvLocal('', { A: 'x\ny' })).toThrow('换行')
  })

  it('新建文件权限为 0600，内容含密钥', async () => {
    const p = join(dir, '.env.local')
    await writeEnvLocal(p, { ANTHROPIC_AUTH_TOKEN: SECRET })
    expect(await readFile(p, 'utf8')).toBe(`ANTHROPIC_AUTH_TOKEN=${SECRET}\n`)
    expect((await stat(p)).mode & 0o777).toBe(0o600)
  })
})

describe('测试连接（网络 mock）', () => {
  const profile = { name: 'glm', set: { ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic/', ANTHROPIC_AUTH_TOKEN: SECRET, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7' }, clear: [] }

  it('请求构造：<BASE_URL>/v1/messages、Bearer 鉴权、max_tokens 很小、用 haiku 映射的模型', () => {
    const r = buildProbeRequest(profile)
    expect(r.url).toBe('https://open.bigmodel.cn/api/anthropic/v1/messages')
    expect(r.headers.authorization).toBe(`Bearer ${SECRET}`)
    expect(r.headers['anthropic-version']).toBe('2023-06-01')
    expect(JSON.parse(r.body)).toMatchObject({ model: 'glm-4.7', max_tokens: 1 })
    expect(buildProbeRequest({ set: { ANTHROPIC_BASE_URL: 'https://x', ANTHROPIC_API_KEY: 'k-123456' } }).headers['x-api-key']).toBe('k-123456')
  })

  it('缺端点 / 缺密钥 / 非法 URL 报错', () => {
    expect(() => buildProbeRequest({ set: { ANTHROPIC_AUTH_TOKEN: 'x' } })).toThrow('ANTHROPIC_BASE_URL')
    expect(() => buildProbeRequest({ set: { ANTHROPIC_BASE_URL: 'https://x' } })).toThrow('密钥')
    expect(() => buildProbeRequest({ set: { ANTHROPIC_BASE_URL: 'ftp://x', ANTHROPIC_AUTH_TOKEN: 'x' } })).toThrow('http')
  })

  it('成功：返回状态与延迟（注入时钟）', async () => {
    let t = 1000
    const fetchFn: FetchFn = async () => {
      t += 321
      return { status: 200, ok: true, text: async () => '{}' }
    }
    expect(await testConnection(profile, [SECRET], fetchFn, () => t)).toEqual({ ok: true, status: 200, latencyMs: 321, model: 'glm-4.7' })
  })

  it('失败：HTTP 错误 / 网络异常的原因里没有密钥值', async () => {
    const http: FetchFn = async () => ({ status: 401, ok: false, text: async () => `invalid key ${SECRET}` })
    const r1 = await testConnection(profile, [SECRET], http)
    expect(r1.ok).toBe(false)
    expect(r1.status).toBe(401)
    expect(r1.error).toContain('HTTP 401')
    expect(r1.error).not.toContain(SECRET)
    const net: FetchFn = async () => {
      throw new Error(`connect failed with ${SECRET}`)
    }
    const r2 = await testConnection(profile, [SECRET], net)
    expect(r2.ok).toBe(false)
    expect(r2.error).not.toContain(SECRET)
    expect(scrub(`a ${SECRET} b`, [SECRET])).toBe('a *** b')
  })
})

describe('glm context 上限预填', () => {
  it('只补缺失的前缀，已有值不动；都有时返回 undefined', () => {
    const r = withGlmContextWindows({ models: { 'glm-4.7': 128_000 }, extended: 900_000 })
    expect(r).toEqual({ extended: 900_000, models: { 'glm-4.7': 128_000, 'glm-5.3': GLM_CONTEXT_WINDOWS['glm-5.3'] } })
    expect(withGlmContextWindows(r)).toBeUndefined()
    expect(withGlmContextWindows(undefined)?.models).toEqual(GLM_CONTEXT_WINDOWS)
  })

  it('预填后 glm 型号按前缀命中（第三方 profile）', () => {
    const windows = { default: 200_000, extended: 1_000_000, models: { ...GLM_CONTEXT_WINDOWS } }
    expect(resolveContextLimit({ configured: 'glm-4.7', officialProfile: false }, windows)).toEqual({ limit: 200_000, source: 'override' })
  })

  it('只有映射到 glm 型号的 profile 才预填', () => {
    expect(usesGlmModels({ ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3' })).toBe(true)
    expect(usesGlmModels({ ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus' })).toBe(false)
  })
})
