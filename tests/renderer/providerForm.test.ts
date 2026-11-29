import { describe, expect, it } from 'vitest'
import { addChips, draftOf, newRow, profilesUsingProvider, providerHealth, providerOfDraft, rowsOfText, rowsToText, splitSecretPaste, usageText } from '../../src/renderer/providerForm'
import type { ModelProfiles } from '../../src/shared/modelProfiles'

const TOKEN = 'sk-very-secret-value'

describe('providerForm（TK-327）', () => {
  it('草稿与 provider 往返；空行忽略', () => {
    const p = { set: { ANTHROPIC_BASE_URL: 'https://x', API_TIMEOUT_MS: '3000' }, clear: ['ANTHROPIC_API_KEY'], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] }
    const d = draftOf(p)
    expect(providerOfDraft({ ...d, rows: [...d.rows, newRow()] })).toEqual({ profile: p })
  })
  it('校验：变量名不合法、重复、同时出现在设置值与密钥；错误不带值', () => {
    const bad = providerOfDraft({ rows: [newRow('1BAD', TOKEN)], clear: [], secrets: [] })
    expect('error' in bad && bad.error).toContain('第 1 行')
    expect(JSON.stringify(bad)).not.toContain(TOKEN)
    expect(providerOfDraft({ rows: [newRow('A', '1'), newRow('A', '2')], clear: [], secrets: [] })).toEqual({ error: '变量 A 重复' })
    expect(providerOfDraft({ rows: [newRow('TOKEN', TOKEN)], clear: [], secrets: ['TOKEN'] })).toEqual({ error: 'TOKEN 已列为密钥变量，不要再写进设置值' })
    expect(providerOfDraft({ rows: [], clear: ['a b'], secrets: [] })).toEqual({ error: '置空变量里有不合法的变量名' })
  })
  it('表格 ↔ 文本', () => {
    const rows = [newRow('A', '1'), newRow('', ''), newRow('B', 'x=y')]
    const text = rowsToText(rows)
    expect(text).toBe('A=1\nB=x=y')
    const back = rowsOfText(text)
    expect('rows' in back && back.rows.map((r) => [r.key, r.value])).toEqual([
      ['A', '1'],
      ['B', 'x=y']
    ])
    expect('error' in rowsOfText('没有等号')).toBe(true)
  })
  it('置空变量标签：拆分、去重、不合法的只计数不回显', () => {
    expect(addChips(['A'], 'B, A  C')).toEqual({ list: ['A', 'B', 'C'], invalid: [] })
    const r = addChips([], `X ${TOKEN}`)
    expect(r.list).toEqual(['X'])
    expect(JSON.stringify(r)).not.toContain(TOKEN)
  })
  it('密钥变量名框误粘 KEY=value：拆出名字与值', () => {
    expect(splitSecretPaste(`ANTHROPIC_AUTH_TOKEN=${TOKEN}`)).toEqual({ name: 'ANTHROPIC_AUTH_TOKEN', value: TOKEN })
    expect(splitSecretPaste('ANTHROPIC_AUTH_TOKEN')).toBeNull()
    expect(splitSecretPaste('ANTHROPIC_AUTH_TOKEN=')).toBeNull()
  })
  it('状态：缺少密钥优先，其次看测试连接', () => {
    const p = { set: {}, clear: [], secretKeys: ['T'] }
    expect(providerHealth(p, [], true)).toBe('missing-secret')
    expect(providerHealth(p, ['T'], undefined)).toBe('untested')
    expect(providerHealth(p, ['T'], true)).toBe('ok')
    expect(providerHealth(p, ['T'], false)).toBe('failed')
  })
  it('引用方：用到该 provider 的 Profile 与会话', () => {
    const slot = (prov: string) => ({ model: 'sonnet', modelProvider: prov })
    const profiles = {
      B: { plan: slot('glm'), triage: slot('claude-official'), reviewer: slot('claude-official'), 'worker-high': slot('claude-official'), 'worker-middle': slot('claude-official'), 'worker-low': slot('claude-official') },
      A: { plan: slot('claude-official'), triage: slot('claude-official'), reviewer: slot('claude-official'), 'worker-high': slot('claude-official'), 'worker-middle': slot('claude-official'), 'worker-low': slot('glm') }
    } as ModelProfiles
    expect(profilesUsingProvider(profiles, 'glm')).toEqual(['A', 'B'])
    expect(profilesUsingProvider(undefined, 'glm')).toEqual([])
    // 槽位选「默认 provider」（@default，TK-332）时按当前默认 provider 计入
    const viaDefault = { C: { ...profiles.A, 'worker-low': slot('@default') } } as ModelProfiles
    expect(profilesUsingProvider(viaDefault, 'glm', 'glm')).toEqual(['C'])
    expect(profilesUsingProvider(viaDefault, 'glm', 'claude-official')).toEqual([])
    expect(profilesUsingProvider(viaDefault, 'glm')).toEqual([])
    expect(usageText(['A'], ['p/worker-1'])).toBe('被 Profile A，会话 p/worker-1 使用')
    expect(usageText([], ['a', 'b', 'c', 'd'])).toBe('被 4 个会话 使用')
    expect(usageText([], [])).toBe('未被使用')
  })
})
