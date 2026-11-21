import { describe, expect, it } from 'vitest'
import { addTo, costOf, DEFAULT_PRICES, emptyTotals, modelPriceForDispatch, normalizeModel, priceOf } from '../../../src/main/cost/pricing'

describe('pricing', () => {
  it('规范化模型名：去掉 [1m] 与日期后缀', () => {
    expect(normalizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5')
    expect(normalizeModel('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
    expect(normalizeModel('claude-haiku-4-5@20251001')).toBe('claude-haiku-4-5')
  })

  it('计价：输入 / 输出 / 缓存写 / 缓存读各按各自单价', () => {
    const price = priceOf('claude-sonnet-5-5')
    // 2$/MTok 输入、10$ 输出、缓存写 2.5$、缓存读 0.1$
    const cost = costOf({ input: 1_000_000, output: 1_000_000, cacheWrite: 1_000_000, cacheRead: 1_000_000 }, price)
    expect(cost).toBeCloseTo(2 + 10 + 2.5 + 0.1, 6)
  })

  it('缓存读取按官方列出的价格（新一代 0.05× 输入），缓存写入 1.25× 输入', () => {
    expect(DEFAULT_PRICES['claude-opus-5-5']).toEqual({ input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 })
    expect(DEFAULT_PRICES['claude-haiku-4-5']).toEqual({ input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 })
  })

  it('未知模型没有价格：金额为 undefined，只统计 tokens 并标注未定价', () => {
    expect(priceOf('some-future-model')).toBeUndefined()
    expect(costOf({ input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, undefined)).toBeUndefined()
    const t = emptyTotals()
    addTo(t, { input: 10, output: 5, cacheWrite: 0, cacheRead: 0 }, undefined)
    expect(t).toMatchObject({ messages: 1, costUsd: 0, unpricedMessages: 1, tokens: { input: 10, output: 5 } })
  })

  it('设置中的覆盖优先于内置价目', () => {
    const override = { 'claude-sonnet-5-5': { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 } }
    expect(priceOf('claude-sonnet-5-5', override)).toEqual(override['claude-sonnet-5-5'])
    expect(priceOf('claude-sonnet-5-5[1m]', override)).toEqual(override['claude-sonnet-5-5'])
    expect(priceOf('claude-opus-5-5', override)).toEqual(DEFAULT_PRICES['claude-opus-5-5'])
  })

  it('派单比较用的价格（TK-263）：精确模型 → 内置表；未映射的别名按各系列最新内置模型估价；设置里的覆盖优先；认不出为 undefined', () => {
    expect(modelPriceForDispatch('glm-4.7')).toEqual(DEFAULT_PRICES['glm-4.7'])
    expect(modelPriceForDispatch('sonnet')).toEqual(DEFAULT_PRICES['claude-sonnet-5-5'])
    expect(modelPriceForDispatch('opus[1m]')).toEqual(DEFAULT_PRICES['claude-opus-5-5'])
    expect(modelPriceForDispatch('totally-unknown')).toBeUndefined()
    const custom = { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 }
    expect(modelPriceForDispatch('sonnet', { 'claude-sonnet-5-5': custom })).toEqual(custom)
  })
})
