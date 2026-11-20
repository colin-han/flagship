import { describe, expect, it } from 'vitest'
import { MODEL_PRESETS, hasExtendedContext, isClaudeModel, matchesConfiguredModel, modelDisplayName, normalizeModelId, normalizeRecentCustomModels, pushRecentCustomModel } from '../../src/shared/modelName'

describe('modelDisplayName（TK-89）', () => {
  it('claude-* id → 易读名', () => {
    expect(modelDisplayName('claude-opus-5-5')).toBe('Opus 5.5')
    expect(modelDisplayName('claude-sonnet-5-5')).toBe('Sonnet 5.5')
    expect(modelDisplayName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
    expect(modelDisplayName('claude-fable-5-2')).toBe('Fable 5.2')
    expect(modelDisplayName('claude-opus-5')).toBe('Opus 5')
    expect(modelDisplayName('claude-3-5-sonnet-20241022')).toBe('Sonnet 3.5')
  })

  it('配置带 [1m] → 加 · 1M；未知 id 原样显示', () => {
    expect(modelDisplayName('claude-opus-5-5', 'opus[1m]')).toBe('Opus 5.5 · 1M')
    expect(modelDisplayName('claude-opus-5-5', 'opus')).toBe('Opus 5.5')
    expect(modelDisplayName('glm-5.3')).toBe('glm-5.3')
    expect(modelDisplayName('glm-5.3', 'glm-5.3[1m]')).toBe('glm-5.3 · 1M')
  })

  it('辅助函数', () => {
    expect(normalizeModelId(' Claude-Opus-5-5[1m] ')).toBe('claude-opus-5-5')
    expect(hasExtendedContext('opus[1m]')).toBe(true)
    expect(hasExtendedContext('opus')).toBe(false)
    expect(isClaudeModel('claude-haiku-5-5')).toBe(true)
    expect(isClaudeModel('glm-5.3')).toBe(false)
  })
})

describe('matchesConfiguredModel（TK-89）', () => {
  it('别名：实际必须是同系列的 claude 模型', () => {
    expect(matchesConfiguredModel('opus', 'claude-opus-5-5')).toBe(true)
    expect(matchesConfiguredModel('sonnet', 'claude-sonnet-5-5')).toBe(true)
    expect(matchesConfiguredModel('haiku[1m]', 'claude-haiku-5-5')).toBe(true)
    expect(matchesConfiguredModel('opus', 'claude-haiku-5-5')).toBe(false)
    expect(matchesConfiguredModel('sonnet', 'glm-5.3')).toBe(false)
    // TK-219：fable 别名对应 claude-fable-5-*，不误报
    expect(matchesConfiguredModel('fable', 'claude-fable-5-2')).toBe(true)
    expect(matchesConfiguredModel('fable[1m]', 'claude-fable-5-2')).toBe(true)
    expect(matchesConfiguredModel('fable', 'claude-opus-5-5')).toBe(false)
  })

  it('预设列表（TK-219）：haiku / sonnet / opus / fable', () => {
    expect([...MODEL_PRESETS]).toEqual(['haiku', 'sonnet', 'opus', 'fable'])
  })

  it('完整 id：规范化后相等或带日期后缀', () => {
    expect(matchesConfiguredModel('claude-sonnet-5-5', 'claude-sonnet-5-5')).toBe(true)
    expect(matchesConfiguredModel('claude-sonnet-4-5', 'claude-sonnet-4-5-20250929')).toBe(true)
    expect(matchesConfiguredModel('claude-sonnet-5-5', 'claude-opus-5-5')).toBe(false)
  })

  it('第三方模型名：相等或互为前缀；缺信息不报警', () => {
    expect(matchesConfiguredModel('glm-5.3', 'glm-5.3')).toBe(true)
    expect(matchesConfiguredModel('glm-5', 'glm-5.3')).toBe(true)
    expect(matchesConfiguredModel('glm-5.3', 'deepseek-flash')).toBe(false)
    expect(matchesConfiguredModel('', 'claude-opus-5-5')).toBe(true)
  })
})

describe('pushRecentCustomModel / normalizeRecentCustomModels（TK-217）', () => {
  it('新模型提到最前（最近使用的在前），去重', () => {
    expect(pushRecentCustomModel(['glm-4.7', 'claude-opus-4-5'], 'glm-5.3-flash[1m]')).toEqual(['glm-5.3-flash[1m]', 'glm-4.7', 'claude-opus-4-5'])
    expect(pushRecentCustomModel(['glm-4.7', 'claude-opus-4-5'], 'glm-4.7')).toEqual(['glm-4.7', 'claude-opus-4-5'])
    expect(pushRecentCustomModel(undefined, 'glm-4.7')).toEqual(['glm-4.7'])
  })

  it('预设别名与非法模型名不记录', () => {
    expect(pushRecentCustomModel(['glm-4.7'], 'sonnet')).toEqual(['glm-4.7'])
    expect(pushRecentCustomModel(['glm-4.7'], '-x')).toEqual(['glm-4.7'])
    expect(pushRecentCustomModel(['glm-4.7'], '  ')).toEqual(['glm-4.7'])
    expect(pushRecentCustomModel(undefined, 'opus')).toEqual([])
    expect(pushRecentCustomModel(['glm-4.7'], 'fable')).toEqual(['glm-4.7']) // TK-219
    expect(normalizeRecentCustomModels(['fable', 'glm-4.7'])).toEqual(['glm-4.7']) // 已存的 fable 读取时过滤
  })

  it('超过上限时保留最近的，旧的后移出', () => {
    const existing = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8', 'm-9']
    expect(pushRecentCustomModel(existing, 'm-10')).toEqual(['m-10', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8', 'm-9'])
    expect(pushRecentCustomModel(pushRecentCustomModel(existing, 'm-10'), 'm-11')).toEqual(['m-11', 'm-10', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8'])
  })

  it('normalize：过滤预设 / 非法项与重复，截断上限（parseSettings 与补齐复用）', () => {
    expect(normalizeRecentCustomModels(['haiku', 'glm-4.7', 'bad name', '-x', 'glm-4.7', 'claude-opus-4-5'])).toEqual(['glm-4.7', 'claude-opus-4-5'])
    expect(normalizeRecentCustomModels(Array.from({ length: 15 }, (_, i) => `m-${i + 1}`))).toHaveLength(10)
    expect(normalizeRecentCustomModels([])).toEqual([])
  })
})
