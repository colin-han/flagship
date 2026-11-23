import { describe, expect, it } from 'vitest'
import type { CustomModelProvider } from '@shared/types'
import { glmProfileTemplate } from '@shared/glmProfile'
import { groupProfiles, mappingText, profileDescription, profileInfoOf } from '../../src/renderer/profileView'
import { modelView } from '../../src/renderer/modelView'

const custom: Record<string, CustomModelProvider> = {
  glm: glmProfileTemplate('cn'),
  'glm-intl': glmProfileTemplate('intl'),
  other: { set: { ANTHROPIC_BASE_URL: 'https://proxy.example.com/v1' }, clear: [], secretKeys: [] },
  'official-proxy': { set: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, clear: [], secretKeys: [] },
  plain: { set: {}, clear: [], secretKeys: [] }
}

describe('profileInfoOf（TK-192）', () => {
  it('内置 profile / 没有自定义端点 / 端点在 anthropic.com：官方 Claude', () => {
    for (const n of ['claude-official', 'plain', 'official-proxy', 'not-exist']) expect(profileInfoOf(n, custom)).toMatchObject({ kind: 'official', label: '官方 Claude' })
    expect(profileInfoOf('claude-official', undefined).kind).toBe('official')
  })
  it('智谱端点：GLM 标识、国内 / 国际、域名、模型映射', () => {
    const cn = profileInfoOf('glm', custom)
    expect(cn).toMatchObject({ kind: 'third', badge: 'GLM', host: 'open.bigmodel.cn', label: '智谱 GLM（国内）' })
    expect(profileInfoOf('glm-intl', custom)).toMatchObject({ badge: 'GLM', host: 'api.z.ai', label: '智谱 GLM（国际）' })
    expect(mappingText(cn)).toBe('haiku / sonnet → glm-4.7；opus → glm-5.3-flash；fable → glm-5.3')
    expect(profileDescription(cn)).toBe('智谱 GLM（国内） · open.bigmodel.cn')
  })
  it('其他第三方端点：通用"第三方"标识，没有映射时映射文本为空', () => {
    const o = profileInfoOf('other', custom)
    expect(o).toMatchObject({ kind: 'third', badge: '第三方', host: 'proxy.example.com' })
    expect(mappingText(o)).toBe('')
  })
})

describe('groupProfiles', () => {
  it('分成官方 / 第三方两组，组内保持顺序', () => {
    const g = groupProfiles(['claude-official', 'glm', 'plain', 'other'], custom)
    expect(g.official.map((i) => i.name)).toEqual(['claude-official', 'plain'])
    expect(g.third.map((i) => i.name)).toEqual(['glm', 'other'])
  })
})

describe('modelView 与第三方 profile（TK-192）', () => {
  const glm = profileInfoOf('glm', custom)
  it('第三方：带 GLM 标识，悬停含 profile 名、端点与映射', () => {
    const v = modelView({ model: 'opus', actualModel: 'glm-5.3-flash' }, glm)
    expect(v.badge).toBe('GLM')
    expect(v.title).toContain('第三方 profile：glm')
    expect(v.title).toContain('open.bigmodel.cn')
    expect(v.title).toContain('opus → glm-5.3-flash')
    expect(v.title).toContain('真实模型：glm-5.3-flash')
  })
  it('别名经映射换成第三方型号：不算与配置不一致；不在映射里才报', () => {
    expect(modelView({ model: 'opus', actualModel: 'glm-5.3-flash' }, glm).mismatch).toBe(false)
    expect(modelView({ model: 'sonnet', actualModel: 'glm-4.7' }, glm).mismatch).toBe(false)
    expect(modelView({ model: 'sonnet', actualModel: 'glm-9' }, glm).mismatch).toBe(true)
  })
  it('官方 profile：没有标识，一致性判定不变', () => {
    const off = profileInfoOf('claude-official', custom)
    expect(modelView({ model: 'opus', actualModel: 'claude-opus-5-5' }, off).badge).toBeUndefined()
    expect(modelView({ model: 'opus', actualModel: 'glm-5.3' }, off).mismatch).toBe(true)
    expect(modelView({ model: 'opus' }).badge).toBeUndefined()
  })
  it('切回官方后标识消失（同一会话换 profile）', () => {
    const s = { model: 'opus', actualModel: 'claude-opus-5-5' }
    expect(modelView(s, glm).badge).toBe('GLM')
    expect(modelView(s, profileInfoOf('claude-official', custom)).badge).toBeUndefined()
  })
})
