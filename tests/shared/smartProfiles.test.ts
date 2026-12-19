import { describe, expect, it } from 'vitest'
import { MODEL_SLOTS, resolveSessionRuntime, smartProfileOf, USE_DEFAULT, type ModelProfiles, type ModelSlot } from '../../src/shared/modelProfiles'
import { findGatewayRule, gatewayText, normalizeMac, normalizeSmartProfiles, sameGateway, smartProfilesUsing, upsertGatewayRule, type SmartProfiles } from '../../src/shared/smartProfiles'

const slots = (model: string, provider: string): ModelProfiles[string] => Object.fromEntries(MODEL_SLOTS.map((s) => [s, { model, modelProvider: provider }])) as ModelProfiles[string]
const PROFILES: ModelProfiles = { 公司: slots('opus', 'claude-official'), 家里: slots('glm-5.3', 'proxy') }
const SMART: SmartProfiles = { 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', profile: '公司' }, { ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff', profile: '家里' }] } }
const exists = (n: string): boolean => n === 'claude-official' || n === 'proxy'
const session = (slot: ModelSlot = 'worker-high') => ({ profileSlot: slot, model: 'sonnet', modelProvider: 'claude-official' })

describe('网关识别（D-62：IP + MAC，拿不到 MAC 时只用 IP）', () => {
  it('MAC 规范化：补前导 0、小写；全 0 / 广播 / 不合法返回 undefined', () => {
    expect(normalizeMac('02:00:5E:10:00:F9')).toBe('02:00:5e:10:00:f9')
    expect(normalizeMac('0:1a:2b:3:4:5')).toBe('00:1a:2b:03:04:05')
    expect(normalizeMac('(incomplete)')).toBeUndefined()
    expect(normalizeMac('ff:ff:ff:ff:ff:ff')).toBeUndefined()
    expect(normalizeMac(undefined)).toBeUndefined()
  })

  it('同 IP 不同 MAC 视为不同网络；任一方没有 MAC 时只比 IP', () => {
    expect(sameGateway({ ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' }, { ip: '192.168.1.1', mac: '11:22:33:44:55:66' })).toBe(false)
    expect(sameGateway({ ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' }, { ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' })).toBe(true)
    expect(sameGateway({ ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' }, { ip: '192.168.1.1' })).toBe(true)
    expect(sameGateway({ ip: '192.168.1.1' }, { ip: '192.168.1.2' })).toBe(false)
  })

  it('查映射：IP + MAC 精确匹配；同 IP 不同 MAC 不匹配；拿不到 MAC 时退回按 IP 匹配', () => {
    const rules = SMART['自动']!.gateways
    expect(findGatewayRule(rules, { ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' })?.profile).toBe('家里')
    expect(findGatewayRule(rules, { ip: '192.168.1.1', mac: '11:22:33:44:55:66' })).toBeUndefined()
    expect(findGatewayRule(rules, { ip: '192.168.1.1' })?.profile).toBe('家里')
    // 规则只有 IP：当前有 MAC 也匹配
    expect(findGatewayRule(rules, { ip: '10.0.0.1', mac: '11:22:33:44:55:66' })?.profile).toBe('公司')
  })

  it('写入映射：取到 MAC 时把「只有 IP」的规则升级；没取到 MAC 时不动带 MAC 的规则', () => {
    const up = upsertGatewayRule(SMART['自动']!.gateways, { ip: '10.0.0.1', mac: '11:22:33:44:55:66' }, '家里')
    expect(up.filter((r) => r.ip === '10.0.0.1')).toEqual([{ ip: '10.0.0.1', mac: '11:22:33:44:55:66', profile: '家里' }])
    const noMac = upsertGatewayRule(SMART['自动']!.gateways, { ip: '192.168.1.1' }, '公司')
    expect(noMac.filter((r) => r.ip === '192.168.1.1')).toHaveLength(2)
    expect(findGatewayRule(noMac, { ip: '192.168.1.1' })?.profile).toBe('公司')
    expect(findGatewayRule(noMac, { ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' })?.profile).toBe('家里')
  })

  it('网关文字注明 MAC 与网卡；没有 MAC 时写「未取到 MAC」', () => {
    expect(gatewayText({ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', interface: 'en0' })).toBe('10.0.0.1（MAC aa:bb:cc:dd:ee:ff，en0）')
    expect(gatewayText({ ip: '10.0.0.1' })).toBe('10.0.0.1（未取到 MAC）')
  })
})

describe('normalizeSmartProfiles', () => {
  const names = new Set(Object.keys(PROFILES))
  it('合法定义原样规范化（MAC 统一格式）', () => {
    expect(normalizeSmartProfiles({ 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', mac: 'AA:BB:CC:DD:EE:F', profile: '公司' }] } }, names)).toEqual({
      自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:0f', profile: '公司' }] }
    })
  })
  it('映射目标只能是已有的静态 Profile；不能与静态 Profile 重名；不能 @ 开头；IP / 重复项校验', () => {
    expect(() => normalizeSmartProfiles({ 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', profile: '自动' }] } }, names)).toThrow(/静态 Profile/)
    expect(() => normalizeSmartProfiles({ 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', profile: USE_DEFAULT }] } }, names)).toThrow(/静态 Profile/)
    expect(() => normalizeSmartProfiles({ 公司: { kind: 'smart', gateways: [] } }, names)).toThrow(/重名/)
    expect(() => normalizeSmartProfiles({ '@x': { kind: 'smart', gateways: [] } }, names)).toThrow(/@/)
    expect(() => normalizeSmartProfiles({ 自动: { kind: 'smart', gateways: [{ ip: 'abc', profile: '公司' }] } }, names)).toThrow(/IP/)
    expect(() => normalizeSmartProfiles({ 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', profile: '公司' }, { ip: '10.0.0.1', profile: '家里' }] } }, names)).toThrow(/重复/)
  })
  it('smartProfilesUsing 列出引用某静态 Profile 的智能 Profile', () => {
    expect(smartProfilesUsing(SMART, '家里')).toEqual(['自动'])
    expect(smartProfilesUsing(SMART, '其他')).toEqual([])
  })
})

describe('解析链：项目 → @default → 智能 Profile → 已确认的静态 Profile → 槽位', () => {
  const opts = (projectProfile: string | undefined, confirmed: Record<string, string>, defaultProfile?: string) => ({
    profiles: PROFILES,
    projectProfile,
    modelProviderExists: exists,
    defaultModel: 'sonnet',
    defaults: { profile: defaultProfile, smart: { profiles: SMART, confirmed } }
  })

  it('项目直接引用智能 Profile：按已确认的网络解析到静态 Profile', () => {
    expect(resolveSessionRuntime(session(), opts('自动', { 自动: '家里' }))).toEqual({ model: 'glm-5.3', modelProvider: 'proxy', viaSmart: '自动', contextLimit: 400_000 })
    expect(resolveSessionRuntime(session(), opts('自动', { 自动: '公司' }))).toEqual({ model: 'opus', modelProvider: 'claude-official', viaSmart: '自动', contextLimit: 400_000 })
  })

  it('@default 指向智能 Profile：同样解析', () => {
    expect(resolveSessionRuntime(session(), opts(USE_DEFAULT, { 自动: '家里' }, '自动'))).toMatchObject({ model: 'glm-5.3', modelProvider: 'proxy', viaSmart: '自动' })
    expect(smartProfileOf(USE_DEFAULT, { profile: '自动', smart: { profiles: SMART, confirmed: {} } })).toBe('自动')
    expect(smartProfileOf('公司', { smart: { profiles: SMART, confirmed: {} } })).toBeUndefined()
  })

  it('未确认：返回 awaitingNetwork（会话不得启动）', () => {
    expect(resolveSessionRuntime(session(), opts('自动', {}))).toMatchObject({ awaitingNetwork: '自动' })
    expect(resolveSessionRuntime(session(), opts(USE_DEFAULT, {}, '自动'))).toMatchObject({ awaitingNetwork: '自动' })
  })

  it('写死模型的会话不受智能 Profile 影响；已确认的静态 Profile 被删时回退并注明', () => {
    expect(resolveSessionRuntime({ model: 'haiku', modelProvider: 'claude-official' }, opts('自动', {}))).toEqual({ model: 'haiku', modelProvider: 'claude-official' })
    const r = resolveSessionRuntime(session(), opts('自动', { 自动: '已删除' }))
    expect(r.fallback).toContain('智能 Profile 自动 按当前网络选用')
    expect(r.model).toBe('sonnet')
  })
})
