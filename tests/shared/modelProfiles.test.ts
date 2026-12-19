import { describe, expect, it } from 'vitest'
import { effectiveProfileName, effectiveSlotProvider, normalizeModelProfiles, preflightProviders, resolveSessionRuntime, SLOT_TIER, slotTierLabel, USE_DEFAULT } from '../../src/shared/modelProfiles'
import { workerTier } from '../../src/shared/dispatchRules'

const PROFILES = {
  性能组: {
    plan: { model: 'opus', modelProvider: 'claude-official' },
    triage: { model: 'sonnet', modelProvider: 'glm' },
    reviewer: { model: 'opus', modelProvider: 'claude-official' },
    'worker-high': { model: 'opus', modelProvider: 'glm' },
    'worker-middle': { model: 'sonnet', modelProvider: 'claude-official' },
    'worker-low': { model: 'haiku', modelProvider: 'claude-official' }
  }
}

const exists = (n: string): boolean => n === 'glm' || n === 'claude-official'

const resolve = (s: { profileSlot?: never; model: string; modelProvider: string }, projectProfile?: string): ReturnType<typeof resolveSessionRuntime> =>
  resolveSessionRuntime(s, { profiles: PROFILES as never, projectProfile, modelProviderExists: exists, defaultModel: 'sonnet' })

describe('resolveSessionRuntime（TK-278 / TK-288）', () => {
  it('未绑定槽位（写死模型）：按配置原样，无回退说明', () => {
    expect(resolve({ model: 'haiku', modelProvider: 'glm' }, '性能组')).toEqual({ model: 'haiku', modelProvider: 'glm' })
    expect(resolve({ model: 'haiku', modelProvider: 'glm' }, undefined)).toEqual({ model: 'haiku', modelProvider: 'glm' })
  })

  it('绑定槽位：模型与 modelProvider 都取槽位，不再看会话自身的 model / modelProvider；槽位没设 contextLimit 时带出缺省 400k（TK-59）', () => {
    expect(resolve({ profileSlot: 'worker-high' as never, model: 'haiku', modelProvider: 'claude-official' }, '性能组')).toEqual({ model: 'opus', modelProvider: 'glm', contextLimit: 400_000 })
    expect(resolve({ profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }, '性能组')).toEqual({ model: 'opus', modelProvider: 'claude-official', contextLimit: 400_000 })
  })

  it('槽位的 contextLimit（TK-59）：按槽位带出（0 = 不限，配置值原样）；回退时不带（回退的会话按不限处理）', () => {
    const withLimits = {
      性能组: {
        ...PROFILES.性能组,
        'worker-middle': { model: 'sonnet', modelProvider: 'claude-official', contextLimit: 600_000 },
        'worker-low': { model: 'haiku', modelProvider: 'claude-official', contextLimit: 0 }
      }
    } as never
    const run = (slot: string): ReturnType<typeof resolveSessionRuntime> =>
      resolveSessionRuntime({ profileSlot: slot as never, model: 'x', modelProvider: 'x' }, { profiles: withLimits, projectProfile: '性能组', modelProviderExists: exists, defaultModel: 'sonnet' })
    expect(run('worker-middle').contextLimit).toBe(600_000)
    expect(run('worker-low').contextLimit).toBe(0)
    expect(run('worker-high').contextLimit).toBe(400_000) // 槽位没写：缺省 400k
    expect(resolve({ profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }, undefined).contextLimit).toBeUndefined() // 回退：不带
  })

  it('回退：项目未引用 / 引用不存在 / 槽位缺模型 → 默认模型 + claude-official，带说明', () => {
    const s = { profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }
    expect(resolve(s, undefined)).toMatchObject({ model: 'sonnet', modelProvider: 'claude-official' })
    expect(resolve(s, undefined).fallback).toContain('未引用模型 Profile')
    expect(resolve(s, undefined).fallback).toContain('默认模型 sonnet + claude-official')
    expect(resolve(s, '不存在组')).toMatchObject({ model: 'sonnet', modelProvider: 'claude-official' })
    expect(resolve(s, '不存在组').fallback).toContain('不存在')
    const empty = { 性能组: { ...PROFILES.性能组, plan: { model: '', modelProvider: 'glm' } } } as never
    const r = resolveSessionRuntime(s, { profiles: empty, projectProfile: '性能组', modelProviderExists: exists, defaultModel: 'opus' })
    expect(r).toMatchObject({ model: 'opus', modelProvider: 'claude-official' })
    expect(r.fallback).toContain('缺模型')
  })

  it('槽位引用的 modelProvider 不存在：整体回退到默认模型 + claude-official，带说明', () => {
    const bad = { 性能组: { ...PROFILES.性能组, plan: { model: 'opus', modelProvider: 'gone' } } } as never
    const r = resolveSessionRuntime({ profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }, { profiles: bad, projectProfile: '性能组', modelProviderExists: exists, defaultModel: 'sonnet' })
    expect(r.model).toBe('sonnet')
    expect(r.modelProvider).toBe('claude-official')
    expect(r.fallback).toContain('Model Provider gone 不存在')
  })
})

describe('preflightProviders 与全局默认（TK-332）', () => {
  it('项目选「使用默认」+ 默认 Profile 的槽位 provider 为 glm → 只探测 glm', () => {
    const spec = { model: 'm', modelProvider: USE_DEFAULT }
    const profiles = { 性能组: { plan: spec, triage: spec, reviewer: spec, 'worker-high': spec, 'worker-middle': spec, 'worker-low': spec } }
    expect(preflightProviders({ profiles, projectProfile: USE_DEFAULT, modelProviderExists: () => true, defaults: { profile: '性能组', provider: 'glm' } })).toEqual(['glm'])
  })
})

describe('preflightProviders（新建项目预检要探测的 modelProvider）', () => {
  const providers = (projectProfile?: string, exists = (n: string): boolean => n === 'glm' || n === 'claude-official'): string[] =>
    preflightProviders({ profiles: PROFILES, projectProfile, modelProviderExists: exists })

  it('未选 Profile：六个槽位都回退，只探测 claude-official', () => {
    expect(providers(undefined)).toEqual(['claude-official'])
    expect(providers('不存在组')).toEqual(['claude-official'])
  })

  it('所选 Profile 的槽位混用两个 provider：去重，按槽位顺序', () => {
    expect(providers('性能组')).toEqual(['claude-official', 'glm'])
  })

  it('所选 Profile 全部用第三方 provider：只探测它，不再要求 claude-official 可用', () => {
    const allGlm = { 性能组: Object.fromEntries(Object.keys(PROFILES.性能组).map((s) => [s, { model: 'glm-5.3', modelProvider: 'glm' }])) } as never
    expect(preflightProviders({ profiles: allGlm, projectProfile: '性能组', modelProviderExists: (n) => n === 'glm' })).toEqual(['glm'])
  })

  it('槽位引用的 provider 不存在：该槽位回退到 claude-official，也要探测', () => {
    expect(providers('性能组', (n) => n === 'claude-official')).toEqual(['claude-official'])
  })
})

describe('档位由槽位直接决定（TK-278）', () => {
  it('worker-* 槽位覆盖手动档位与模型推断', () => {
    expect(workerTier({ model: 'haiku', profileSlot: 'worker-high' })).toBe('H')
    expect(workerTier({ model: 'opus', tier: 'L', profileSlot: 'worker-low' })).toBe('L')
    expect(workerTier({ model: 'haiku', profileSlot: 'plan' })).toBe('L') // 非 worker 槽位不决定档位
    expect(workerTier({ model: 'haiku' })).toBe('L')
    expect(SLOT_TIER['worker-middle']).toBe('M')
    expect(slotTierLabel('worker-high')).toBe('H 档')
    expect(slotTierLabel('plan')).toBeUndefined()
  })
})

describe('normalizeModelProfiles（写入校验）', () => {
  const full = (): Record<string, { model: string; modelProvider: string }> => Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model: 'sonnet', modelProvider: 'claude-official' }]))

  it('合法输入规范化：trim 名字、模型名与 modelProvider', () => {
    const raw = { ' 性能组 ': Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model: ' sonnet ', modelProvider: s === 'plan' ? ' glm ' : 'claude-official' }])) }
    const out = normalizeModelProfiles(raw)
    expect(Object.keys(out)).toEqual(['性能组'])
    expect(out['性能组'].plan).toEqual({ model: 'sonnet', modelProvider: 'glm' })
    expect(out['性能组'].triage).toEqual({ model: 'sonnet', modelProvider: 'claude-official' })
  })

  it('不合法输入抛错：缺槽位、空名、坏模型名、未知槽位、modelProvider 缺失 / 为空 / 类型不对', () => {
    const missing = full()
    delete (missing as Record<string, unknown>)['reviewer']
    expect(() => normalizeModelProfiles({ 组: missing })).toThrow(/reviewer/)
    expect(() => normalizeModelProfiles({ ' ': full() })).toThrow(/profile 名/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), plan: { model: '-bad', modelProvider: 'glm' } } })).toThrow(/plan.model/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), extra: { model: 'x', modelProvider: 'glm' } } as never })).toThrow(/未知槽位/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), plan: { model: 'opus', modelProvider: 3 } } as never })).toThrow(/modelProvider/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), plan: { model: 'opus' } } as never })).toThrow(/plan.modelProvider 必填/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), plan: { model: 'opus', modelProvider: ' ' } } })).toThrow(/必填/)
  })

  it('槽位 contextLimit（TK-59）：0 / 400000 / 省略通过；50000 / 1500000 / 1.5 / "400k" 报带路径的错误', () => {
    const withLimit = (limit: unknown): ReturnType<typeof normalizeModelProfiles> =>
      normalizeModelProfiles({ 组: { ...full(), plan: { model: 'opus', modelProvider: 'glm', ...(limit !== undefined ? { contextLimit: limit } : {}) } } })
    expect(withLimit(undefined)['组']!.plan).toEqual({ model: 'opus', modelProvider: 'glm' }) // 省略：不写进结果（= 缺省 400k）
    expect(withLimit(0)['组']!.plan).toEqual({ model: 'opus', modelProvider: 'glm', contextLimit: 0 })
    expect(withLimit(400_000)['组']!.plan).toEqual({ model: 'opus', modelProvider: 'glm', contextLimit: 400_000 })
    for (const bad of [50_000, 1_500_000, 1.5, '400k']) {
      try {
        withLimit(bad)
        expect.unreachable(`contextLimit ${String(bad)} 应该报错`)
      } catch (e) {
        expect((e as Error).message).toContain('组.plan.contextLimit')
      }
    }
  })
})

describe('默认 Model Provider / 默认 Profile（TK-332）', () => {
  const profiles = {
    甲组: { ...PROFILES.性能组, 'worker-middle': { model: 'sonnet', modelProvider: USE_DEFAULT } },
    乙组: { ...PROFILES.性能组, 'worker-middle': { model: 'haiku', modelProvider: 'glm' } }
  } as never
  const run = (projectProfile: string | undefined, defaults: { profile?: string; provider?: string } | undefined, exists = exists_): ReturnType<typeof resolveSessionRuntime> =>
    resolveSessionRuntime({ profileSlot: 'worker-middle' as never, model: 'x', modelProvider: 'x' }, { profiles, projectProfile, modelProviderExists: exists, defaultModel: 'sonnet', ...(defaults ? { defaults } : {}) })
  const exists_ = exists

  it('槽位 provider 为 @default：解析为默认 provider；缺省默认 claude-official', () => {
    expect(run('甲组', { provider: 'glm' })).toEqual({ model: 'sonnet', modelProvider: 'glm', contextLimit: 400_000 })
    expect(run('甲组', undefined)).toEqual({ model: 'sonnet', modelProvider: 'claude-official', contextLimit: 400_000 })
    expect(run('乙组', { provider: 'claude-official' })).toEqual({ model: 'haiku', modelProvider: 'glm', contextLimit: 400_000 }) // 显式 provider 不受默认影响
  })

  it('项目引用 @default：解析为默认 Profile；与槽位 @default 可叠加', () => {
    expect(run(USE_DEFAULT, { profile: '乙组' })).toEqual({ model: 'haiku', modelProvider: 'glm', contextLimit: 400_000 })
    expect(run(USE_DEFAULT, { profile: '甲组', provider: 'glm' })).toEqual({ model: 'sonnet', modelProvider: 'glm', contextLimit: 400_000 })
  })

  it('默认值缺失 / 不存在：回退到默认模型 + claude-official，并说明原因', () => {
    const r = run(USE_DEFAULT, {})
    expect(r).toMatchObject({ model: 'sonnet', modelProvider: 'claude-official' })
    expect(r.fallback).toContain('项目使用默认 Profile，但未设置默认 Profile')
    expect(run(USE_DEFAULT, { profile: '没有的组' }).fallback).toContain('默认模型 Profile 没有的组 不存在')
    const p = run('甲组', { provider: 'ghost' })
    expect(p.modelProvider).toBe('claude-official')
    expect(p.fallback).toContain('使用默认 Model Provider，但默认 Model Provider ghost 不存在')
  })

  it('effectiveProfileName / effectiveSlotProvider', () => {
    expect(effectiveProfileName(USE_DEFAULT, { profile: '甲组' })).toBe('甲组')
    expect(effectiveProfileName(USE_DEFAULT, {})).toBeUndefined()
    expect(effectiveProfileName('乙组', { profile: '甲组' })).toBe('乙组')
    expect(effectiveSlotProvider(USE_DEFAULT, { provider: 'glm' })).toBe('glm')
    expect(effectiveSlotProvider(USE_DEFAULT, undefined)).toBe('claude-official')
    expect(effectiveSlotProvider('glm', { provider: 'x' })).toBe('glm')
  })

  it('normalizeModelProfiles：槽位 provider 可取 @default；profile 名不能以 @ 开头', () => {
    expect(normalizeModelProfiles({ 甲组: PROFILES.性能组 })).toBeDefined()
    const withDefault = { ...PROFILES.性能组, plan: { model: 'opus', modelProvider: USE_DEFAULT } }
    expect(normalizeModelProfiles({ 甲组: withDefault }).甲组.plan.modelProvider).toBe(USE_DEFAULT)
    expect(() => normalizeModelProfiles({ '@default': PROFILES.性能组 })).toThrow('不能以 @ 开头')
  })
})
