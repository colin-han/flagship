import { describe, expect, it } from 'vitest'
import { hasExtendedContext, isClaudeModel, matchesConfiguredModel, modelDisplayName, normalizeModelId } from '../../src/shared/modelName'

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
