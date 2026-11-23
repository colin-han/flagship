import { describe, expect, it } from 'vitest'
import { normalizeModelProfiles, resolveSessionRuntime, SLOT_TIER, slotTierLabel } from '../../src/shared/modelProfiles'
import { workerTier } from '../../src/shared/dispatchRules'

const PROFILES = {
  性能组: {
    plan: { model: 'opus' },
    triage: { model: 'sonnet', modelProvider: 'glm' },
    reviewer: { model: 'opus' },
    'worker-high': { model: 'opus', modelProvider: 'glm' },
    'worker-middle': { model: 'sonnet' },
    'worker-low': { model: 'haiku' }
  }
}

const exists = (n: string): boolean => n === 'glm' || n === 'claude-official'

const resolve = (s: { profileSlot?: never; model: string; modelProvider: string }, projectProfile?: string): ReturnType<typeof resolveSessionRuntime> =>
  resolveSessionRuntime(s, { profiles: PROFILES as never, projectProfile, modelProviderExists: exists })

describe('resolveSessionRuntime（TK-278）', () => {
  it('未绑定槽位：按配置原样，无回退说明', () => {
    expect(resolve({ model: 'haiku', modelProvider: 'glm' }, '性能组')).toEqual({ model: 'haiku', modelProvider: 'glm' })
    expect(resolve({ model: 'haiku', modelProvider: 'glm' }, undefined)).toEqual({ model: 'haiku', modelProvider: 'glm' })
  })

  it('绑定槽位：模型与 modelProvider 都按槽位解析', () => {
    expect(resolve({ profileSlot: 'worker-high' as never, model: 'haiku', modelProvider: 'claude-official' }, '性能组')).toEqual({ model: 'opus', modelProvider: 'glm' })
    // 槽位未指定 modelProvider：沿用会话自身配置
    expect(resolve({ profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }, '性能组')).toEqual({ model: 'opus', modelProvider: 'glm' })
  })

  it('回退：项目未引用 / 引用不存在 / 槽位缺模型 → 回退 cfg.model 与自身 modelProvider，带说明', () => {
    const s = { profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }
    expect(resolve(s, undefined).model).toBe('haiku')
    expect(resolve(s, undefined).fallback).toContain('未引用模型 Profile')
    expect(resolve(s, '不存在组').model).toBe('haiku')
    expect(resolve(s, '不存在组').fallback).toContain('不存在')
    const empty = { 性能组: { ...PROFILES.性能组, plan: { model: '' } } } as never
    const r = resolveSessionRuntime(s, { profiles: empty, projectProfile: '性能组', modelProviderExists: exists })
    expect(r.model).toBe('haiku')
    expect(r.fallback).toContain('缺模型')
  })

  it('槽位引用的 modelProvider 不存在：模型生效，modelProvider 沿用自身，带说明', () => {
    const bad = { 性能组: { ...PROFILES.性能组, plan: { model: 'opus', modelProvider: 'gone' } } } as never
    const r = resolveSessionRuntime({ profileSlot: 'plan' as never, model: 'haiku', modelProvider: 'glm' }, { profiles: bad, projectProfile: '性能组', modelProviderExists: exists })
    expect(r).toEqual({ model: 'opus', modelProvider: 'glm', fallback: '槽位引用的 Model Provider gone 不存在，沿用会话自身 modelProvider' })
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
  const full = (): Record<string, { model: string; modelProvider?: string }> => Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model: 'sonnet' }]))

  it('合法输入规范化：trim 名字、去掉空 modelProvider', () => {
    const raw = { ' 性能组 ': Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model: ' sonnet ', modelProvider: s === 'plan' ? ' glm ' : '' }])) }
    const out = normalizeModelProfiles(raw)
    expect(Object.keys(out)).toEqual(['性能组'])
    expect(out['性能组'].plan).toEqual({ model: 'sonnet', modelProvider: 'glm' })
    expect(out['性能组'].triage).toEqual({ model: 'sonnet' })
  })

  it('不合法输入抛错：缺槽位、空名、坏模型名、未知槽位、坏 modelProvider', () => {
    const missing = full()
    delete (missing as Record<string, unknown>)['reviewer']
    expect(() => normalizeModelProfiles({ 组: missing })).toThrow(/reviewer/)
    expect(() => normalizeModelProfiles({ ' ': full() })).toThrow(/profile 名/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), plan: { model: '-bad' } } })).toThrow(/plan.model/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), extra: { model: 'x' } } as never })).toThrow(/未知槽位/)
    expect(() => normalizeModelProfiles({ 组: { ...full(), plan: { model: 'opus', modelProvider: 3 } } })).toThrow(/modelProvider/)
    // 空串 / 纯空白 = 留空（沿用会话自身配置）
    expect(normalizeModelProfiles({ 组: { ...full(), plan: { model: 'opus', modelProvider: ' ' } } })['组'].plan).toEqual({ model: 'opus' })
  })
})
