import { afterEach, describe, expect, it } from 'vitest'
import { configureProfiles } from '../../../src/main/session/modelProvider'
import type { CustomModelProvider } from '../../../src/shared/types'
import { resolveSetupRuntime } from '../../../src/main/project/setupRuntime'
import type { ModelDefaults, ModelProfiles, ModelSlotSpec } from '../../../src/shared/modelProfiles'
import type { SmartProfiles } from '../../../src/shared/smartProfiles'

afterEach(() => {
  configureProfiles({ custom: {}, loadSecrets: () => ({}) })
})

const spec = (model: string, provider: string): ModelSlotSpec => ({ model, modelProvider: provider })
const profileWith = (s: ModelSlotSpec): ModelProfiles => ({
  team: { plan: s, triage: s, reviewer: s, 'worker-high': s, 'worker-middle': s, 'worker-low': s }
})

const ZHIPU: Record<string, CustomModelProvider> = {
  zhipu: { set: { ANTHROPIC_BASE_URL: 'https://demo.example' }, clear: ['ANTHROPIC_MODEL'], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] }
}

describe('resolveSetupRuntime（TK-20：建项目助手按系统默认 Model Profile 运行）', () => {
  it('默认 Profile 已设置：模型用 plan 槽位的模型，--settings 的 env 带该槽位 Model Provider 的变量（含密钥）', () => {
    configureProfiles({ custom: ZHIPU, loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: 'tok-123' }) })
    const r = resolveSetupRuntime({ profiles: profileWith(spec('glm-5.3', 'zhipu')), defaults: { profile: 'team' }, defaultModel: 'sonnet', sessionEnv: { PATH: '/bin' } })
    expect(r.model).toBe('glm-5.3')
    expect(r.fallback).toBeUndefined()
    expect(r.awaitingNetwork).toBeUndefined()
    const settings = JSON.parse(r.settings ?? 'null') as { env: Record<string, string>; crossSessionInbound: string; permissions: { deny: string[] } }
    expect(settings.env.ANTHROPIC_BASE_URL).toBe('https://demo.example')
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe('tok-123')
    expect(settings.env.PATH).toBe('/bin')
    expect(settings.crossSessionInbound).toBe('accept')
    expect(settings.permissions.deny).toContain('EnterWorktree')
  })

  it('槽位 provider 是 @default：解析成默认 Model Provider', () => {
    configureProfiles({ custom: ZHIPU, loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: 'tok-123' }) })
    const r = resolveSetupRuntime({ profiles: profileWith(spec('glm-5.3', '@default')), defaults: { profile: 'team', provider: 'zhipu' }, defaultModel: 'sonnet' })
    const settings = JSON.parse(r.settings ?? 'null') as { env: Record<string, string> }
    expect(settings.env.ANTHROPIC_BASE_URL).toBe('https://demo.example')
  })

  it('未设置默认 Profile：回退到默认模型 + claude-official，不带 --settings（行为与现状一致）', () => {
    const r = resolveSetupRuntime({ profiles: profileWith(spec('glm-5.3', 'zhipu')), defaultModel: 'sonnet' })
    expect(r.model).toBe('sonnet')
    expect(r.settings).toBeUndefined()
    expect(r.fallback).toContain('已回退到默认模型 sonnet')
  })

  it('默认 Profile 不存在 / 槽位引用的 provider 不存在：回退并给出原因', () => {
    configureProfiles({ custom: ZHIPU, loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: 'tok-123' }) })
    const missingProfile = resolveSetupRuntime({ profiles: profileWith(spec('glm-5.3', 'zhipu')), defaults: { profile: 'ghost' }, defaultModel: 'sonnet' })
    expect(missingProfile.model).toBe('sonnet')
    expect(missingProfile.fallback).toContain('ghost')
    expect(missingProfile.settings).toBeUndefined()
    const missingProvider = resolveSetupRuntime({ profiles: profileWith(spec('glm-5.3', 'ghost-provider')), defaults: { profile: 'team' }, defaultModel: 'sonnet' })
    expect(missingProvider.fallback).toContain('ghost-provider')
    expect(missingProvider.settings).toBeUndefined()
  })

  it('默认 Profile 是尚未确认网络的智能 Profile：返回 awaitingNetwork，不给模型与 --settings；确认后按当前网络取静态 Profile', () => {
    configureProfiles({ custom: ZHIPU, loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: 'tok-123' }) })
    const smartProfiles: SmartProfiles = { sm: { kind: 'smart', gateways: [{ ip: '192.0.2.1', profile: 'team' }] } }
    const defaults: ModelDefaults = { profile: 'sm', smart: { profiles: smartProfiles, confirmed: {} } }
    const r = resolveSetupRuntime({ profiles: profileWith(spec('glm-5.3', 'zhipu')), defaults, defaultModel: 'sonnet' })
    expect(r.awaitingNetwork).toBe('sm')
    expect(r.model).toBeUndefined()
    expect(r.settings).toBeUndefined()
    const ok = resolveSetupRuntime({
      profiles: profileWith(spec('glm-5.3', 'zhipu')),
      defaults: { profile: 'sm', smart: { profiles: smartProfiles, confirmed: { sm: 'team' } } },
      defaultModel: 'sonnet'
    })
    expect(ok.model, ok.fallback).toBe('glm-5.3')
    expect(ok.settings).toBeDefined()
    expect(ok.awaitingNetwork).toBeUndefined()
  })
})
