import { describe, expect, it } from 'vitest'
import { MODEL_SLOTS, USE_DEFAULT, type ModelProfiles, type ModelSlot } from '../../src/shared/modelProfiles'
import type { SmartProfiles } from '../../src/shared/smartProfiles'
import type { SessionConfig } from '../../src/shared/types'
import { effectiveProviderOf, modelDefaultsOf, type ProviderContext } from '../../src/renderer/sessionProvider'

const slots = (model: string, provider: string): ModelProfiles[string] => Object.fromEntries(MODEL_SLOTS.map((s) => [s, { model, modelProvider: provider }])) as ModelProfiles[string]
const PROFILES: ModelProfiles = { 公司: slots('opus', 'claude-official'), 家里: slots('glm-5.3', 'proxy') }
const SMART: SmartProfiles = { 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', profile: '公司' }] } }
const BUILTIN = ['claude-official']
const CUSTOM = { proxy: {} } as unknown as Readonly<Record<string, unknown>>

/** 旧会话配置：modelProvider 留着迁移前的 glm 值（TK-376 的复现形态）。 */
const bound = (slot: ModelSlot = 'worker-high'): SessionConfig => ({ role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'glm', profileSlot: slot })
const fixed = (): SessionConfig => ({ role: 'worker-1', model: 'opus', cwd: 'worktree', modelProvider: 'proxy' })

function ctx(overrides: Partial<ProviderContext> = {}): ProviderContext {
  return {
    projectProfile: USE_DEFAULT,
    profiles: PROFILES,
    builtinProviders: BUILTIN,
    customProviders: CUSTOM,
    defaultModel: 'sonnet',
    defaults: { profile: '公司', smart: { profiles: {}, confirmed: {} } },
    ...overrides
  }
}

describe('effectiveProviderOf（TK-376：会话列表的 provider 标签按实际生效的 provider）', () => {
  it('绑定槽位：不用会话自身的旧 modelProvider（glm），取项目引用 Profile 的槽位 provider（claude-official）', () => {
    expect(effectiveProviderOf(bound(), ctx())).toBe('claude-official')
  })

  it('绑定槽位且项目显式引用 Profile：按该 Profile 解析', () => {
    expect(effectiveProviderOf(bound(), ctx({ projectProfile: '家里' }))).toBe('proxy')
  })

  it('未绑定槽位（写死模型）：显示会话自身的 modelProvider', () => {
    expect(effectiveProviderOf(fixed(), ctx())).toBe('proxy')
  })

  it('智能 Profile 还没确认网络：不显示占位 provider', () => {
    const c = ctx({ projectProfile: '自动', profiles: PROFILES, defaults: { smart: { profiles: SMART, confirmed: {} } } })
    expect(effectiveProviderOf(bound(), c)).toBeUndefined()
  })

  it('智能 Profile 已确认：按确认的静态 Profile 解析', () => {
    const c = ctx({ projectProfile: '自动', profiles: PROFILES, defaults: { smart: { profiles: SMART, confirmed: { 自动: '家里' } } } })
    expect(effectiveProviderOf(bound(), c)).toBe('proxy')
  })
})

describe('modelDefaultsOf', () => {
  it('把设置与网络确认状态拼成解析用的默认值', () => {
    expect(modelDefaultsOf({ defaultProfile: '公司', defaultProvider: 'claude-official', smartProfiles: SMART, net: null })).toEqual({
      profile: '公司',
      provider: 'claude-official',
      smart: { profiles: SMART, confirmed: {} }
    })
  })
})
