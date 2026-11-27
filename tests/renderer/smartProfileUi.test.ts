import { describe, expect, it } from 'vitest'
import { MODEL_SLOTS, USE_DEFAULT, type ModelProfiles } from '../../src/shared/modelProfiles'
import type { NetworkPrompt, NetworkStateView } from '../../src/shared/ipc'
import { confirmTitle, initialChoice, modeOf, slotPreview } from '../../src/renderer/networkConfirmLogic'
import { currentNetworkLine, newRuleRow, rowsOfRules, rulesOfRows, smartNameError } from '../../src/renderer/smartProfileForm'

const slots = (provider: string): ModelProfiles[string] => Object.fromEntries(MODEL_SLOTS.map((s) => [s, { model: `m-${s}`, modelProvider: provider }])) as ModelProfiles[string]
const profiles: ModelProfiles = { 公司: slots('corp'), 家里: slots(USE_DEFAULT) }
const prompt = (p: Partial<NetworkPrompt> = {}): NetworkPrompt => ({ smart: '通勤', gateway: { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' }, paused: [], ...p })

describe('网络确认框逻辑（TK-333）', () => {
  it('槽位预览：6 个槽位，@default provider 解析成默认 provider 并标注', () => {
    const rows = slotPreview(profiles, '家里', { provider: 'my-default' })
    expect(rows).toHaveLength(6)
    expect(rows[0]).toMatchObject({ slot: 'plan', model: 'm-plan', provider: 'my-default', viaDefault: true })
    expect(slotPreview(profiles, '公司', {})[0]).toMatchObject({ provider: 'corp', viaDefault: false })
    expect(slotPreview(profiles, '不存在', {})).toEqual([])
    expect(slotPreview(profiles, undefined, {})).toEqual([])
  })

  it('有映射 → mapped 形态，点「改选」或没有映射 → choose 形态', () => {
    expect(modeOf(prompt({ mapped: '公司' }), false)).toBe('mapped')
    expect(modeOf(prompt({ mapped: '公司' }), true)).toBe('choose')
    expect(modeOf(prompt(), false)).toBe('choose')
    expect(confirmTitle(prompt({ mapped: '公司' }))).toContain('将使用 公司')
    expect(confirmTitle(prompt())).toContain('选择静态 Profile')
  })

  it('下拉初始值：映射 > 之前用的 > 第一个静态 Profile（不存在的跳过）', () => {
    const names = ['公司', '家里']
    expect(initialChoice(prompt({ mapped: '家里', previous: '公司' }), names)).toBe('家里')
    expect(initialChoice(prompt({ previous: '家里' }), names)).toBe('家里')
    expect(initialChoice(prompt({ previous: '已删除' }), names)).toBe('公司')
    expect(initialChoice(prompt(), [])).toBe('')
  })
})

describe('智能 Profile 卡片编辑（TK-333）', () => {
  const statics = ['公司', '家里']

  it('草稿 ↔ 规则：空行忽略，MAC 规范化，留空只按 IP', () => {
    const rows = [newRuleRow({ ip: ' 10.0.0.1 ', mac: 'AA:BB:CC:DD:EE:FF', profile: '公司' }), newRuleRow(), newRuleRow({ ip: '192.168.1.1', profile: '家里' })]
    expect(rulesOfRows(rows, statics)).toEqual({
      rules: [
        { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', profile: '公司' },
        { ip: '192.168.1.1', profile: '家里' }
      ]
    })
    const back = rowsOfRules([{ ip: '192.168.1.1', profile: '家里' }])
    expect(back[0]).toMatchObject({ ip: '192.168.1.1', mac: '', profile: '家里' })
  })

  it('同一 IP 不同 MAC 是两条映射；完全重复、非法 IP / MAC、未选 Profile 报错', () => {
    const ok = rulesOfRows([newRuleRow({ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:01', profile: '公司' }), newRuleRow({ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:02', profile: '家里' })], statics)
    expect('rules' in ok && ok.rules).toHaveLength(2)
    expect(rulesOfRows([newRuleRow({ ip: '10.0.0.1', profile: '公司' }), newRuleRow({ ip: '10.0.0.1', profile: '家里' })], statics)).toEqual({ error: expect.stringContaining('第 2 行与前面的映射重复') })
    expect(rulesOfRows([newRuleRow({ ip: '10.0.0.300', profile: '公司' })], statics)).toEqual({ error: '第 1 行的网关 IP 不合法' })
    expect(rulesOfRows([newRuleRow({ ip: '10.0.0.1', mac: 'zz', profile: '公司' })], statics)).toEqual({ error: expect.stringContaining('MAC 不合法') })
    expect(rulesOfRows([newRuleRow({ ip: '10.0.0.1' })], statics)).toEqual({ error: '第 1 行没有选择静态 Profile' })
  })

  it('名字校验', () => {
    expect(smartNameError(' ', [], null)).toBeDefined()
    expect(smartNameError('@x', [], null)).toContain('@')
    expect(smartNameError('公司', statics, null)).toContain('已有')
    expect(smartNameError('通勤', ['通勤'], '通勤')).toBeUndefined()
  })

  it('当前网络一行：未引用不检测；等待确认 / 已确认 / 未映射', () => {
    const def = { kind: 'smart' as const, gateways: [{ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', profile: '公司' }] }
    const base: NetworkStateView = { watching: true, gateway: { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' }, confirmed: {}, pending: [] }
    expect(currentNetworkLine('通勤', def, base, false)).toContain('不检测网络')
    expect(currentNetworkLine('通勤', def, { ...base, gateway: undefined }, true)).toContain('正在识别')
    expect(currentNetworkLine('通勤', def, { ...base, pending: [prompt({ mapped: '公司' })] }, true)).toContain('等待确认（映射：公司）')
    expect(currentNetworkLine('通勤', def, { ...base, confirmed: { 通勤: { gateway: base.gateway!, staticProfile: '公司', confirmedAt: 'x' } } }, true)).toContain('已确认使用 公司')
    // 同 IP 不同 MAC：不是同一个网络
    expect(currentNetworkLine('通勤', def, { ...base, gateway: { ip: '10.0.0.1', mac: '11:22:33:44:55:66' } }, true)).toContain('还没有映射')
  })
})
