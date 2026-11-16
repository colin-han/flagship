import type { CostTotals, ModelPrice, TokenCounts } from '../../shared/cost'

/**
 * 内置价目（美元 / 百万 token）。录入日期：2026-11-03（取自 Anthropic 官方价目的缓存副本）；
 * 价格以官方文档为准，可在 settings.json 的 `costPrices` 中按模型覆盖。
 * 缓存写入按"输入 × 1.25"（5 分钟 TTL），缓存读取按官方列出的价格，未列出的按"输入 × 0.1"。
 * 订阅用户的实际支出不等于按此估算的 API 等价金额。
 */
export const PRICES_UPDATED = '2026-11-03'

const p = (input: number, output: number, cacheRead: number = input * 0.1): ModelPrice => ({
  input,
  output,
  cacheWrite: input * 1.25,
  cacheRead
})

export const DEFAULT_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': p(8, 40, 0.2),
  'claude-mythos-5-2': p(8, 40, 0.2),
  'claude-fable-5-1': p(10, 50),
  'claude-mythos-5-1': p(10, 50),
  'claude-fable-5': p(10, 50),
  'claude-mythos-5': p(10, 50),
  'claude-opus-5-5': p(4, 20, 0.2),
  'claude-opus-5': p(5, 25),
  'claude-opus-4-8': p(5, 25),
  'claude-opus-4-7': p(5, 25),
  'claude-opus-4-6': p(5, 25),
  'claude-opus-4-5': p(5, 25),
  'claude-opus-4-1': p(15, 75),
  'claude-opus-4': p(15, 75),
  'claude-sonnet-5-5': p(2, 10, 0.1),
  'claude-sonnet-5': p(2, 10),
  'claude-sonnet-4-6': p(3, 15),
  'claude-sonnet-4-5': p(3, 15),
  'claude-sonnet-4': p(3, 15),
  'claude-haiku-5-5': p(0.1, 0.5),
  'claude-haiku-4-5': p(1, 5),
  'claude-haiku-3-5': p(0.8, 4)
}

/** 规范化模型名：去掉 `[1m]` 之类的后缀和日期后缀（`-20251101`、`@20251101`）。 */
export function normalizeModel(model: string): string {
  return model
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/[@-]\d{8}$/, '')
}

/** 查价：先查覆盖表，再查内置表（都先按规范化名精确匹配）；未知模型返回 undefined。 */
export function priceOf(model: string, overrides?: Readonly<Record<string, ModelPrice>>): ModelPrice | undefined {
  const key = normalizeModel(model)
  return overrides?.[key] ?? overrides?.[model] ?? DEFAULT_PRICES[key]
}

/** 一条消息的金额（美元）；未知模型返回 undefined。 */
export function costOf(tokens: TokenCounts, price: ModelPrice | undefined): number | undefined {
  if (!price) return undefined
  return (tokens.input * price.input + tokens.output * price.output + tokens.cacheWrite * price.cacheWrite + tokens.cacheRead * price.cacheRead) / 1e6
}

export const emptyTotals = (): CostTotals => ({
  messages: 0,
  tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
  costUsd: 0,
  unpricedMessages: 0
})

/** 把一条消息累加进合计（cost 为 undefined 表示未定价）。 */
export function addTo(totals: CostTotals, tokens: TokenCounts, cost: number | undefined): void {
  totals.messages += 1
  totals.tokens.input += tokens.input
  totals.tokens.output += tokens.output
  totals.tokens.cacheWrite += tokens.cacheWrite
  totals.tokens.cacheRead += tokens.cacheRead
  if (cost === undefined) totals.unpricedMessages += 1
  else totals.costUsd += cost
}

export const totalTokens = (t: TokenCounts): number => t.input + t.output + t.cacheWrite + t.cacheRead
