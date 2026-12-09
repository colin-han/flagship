import { JEV_MODEL, JEV_PRICE_PER_MTOK } from '../experiments/jevRouter'
import type { CostProvider, CostTotals, Currency, ModelPrice, PriceTier, TokenCounts } from '../../shared/cost'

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

/**
 * 智谱 GLM 内置价目（人民币 / 百万 token，国内站按量计费）。
 * 来源：https://docs.bigmodel.cn/cn/guide/start/pricing （国际站 https://docs.z.ai/guides/overview/pricing 为美元价，型号 / 价格不同，需要的话在 settings.json 的 costPrices 里按模型覆盖并写 currency: "USD"）。
 * 录入日期 2026-11-19；该页面没有标注更新日期，价格以页面为准。缓存存储页面标"限时免费"（免费期后的价格未公布），所以缓存写入按 0；
 * 缓存命中按页面的"缓存命中"价。glm-4.7 按"输入长度 / 输出长度"分档（见 tiers），其余型号不分档。
 */
export const GLM_PRICES_UPDATED = '2026-11-19'

const cny = (input: number, output: number, cacheRead: number, tiers?: readonly PriceTier[]): ModelPrice => ({
  input,
  output,
  cacheWrite: 0,
  cacheRead,
  currency: 'CNY',
  ...(tiers ? { tiers } : {})
})
const tier = (c: Pick<PriceTier, 'inputLt' | 'inputGte' | 'outputLt' | 'outputGte'>, input: number, output: number, cacheRead: number): PriceTier => ({ ...c, input, output, cacheRead, cacheWrite: 0 })

const GLM_PRICES: Record<string, ModelPrice> = {
  // 输入 [0,32K)：输出 <0.2K 为 2/8/0.4，否则 3/14/0.6；输入 [32K,200K)：4/16/0.8（基础价取最高一档）
  'glm-4.7': cny(4, 16, 0.8, [tier({ inputLt: 32_000, outputLt: 200 }, 2, 8, 0.4), tier({ inputLt: 32_000 }, 3, 14, 0.6)]),
  'glm-4.7-flashx': cny(0.5, 3, 0.1),
  'glm-4.7-flash': cny(0, 0, 0),
  'glm-5.3': cny(8, 28, 2),
  'glm-5.3-flash': cny(0.8, 2.8, 0.23),
  'glm-5.3-flashx': cny(2, 7, 0.57)
}

export const DEFAULT_PRICES: Readonly<Record<string, ModelPrice>> = {
  ...GLM_PRICES,
  // Jev（TK-485）：只按输入计价，输出免费，没有缓存；可在 costPrices 里按 jev-latest 覆盖
  [JEV_MODEL]: { input: JEV_PRICE_PER_MTOK, output: 0, cacheWrite: 0, cacheRead: 0 },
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

/** 模型别名（未经 profile 映射时）按各系列最新的内置模型估价，仅用于派单比较单价（TK-263）。 */
const ALIAS_PRICE_MODEL: Readonly<Record<string, string>> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' }

/** 派单比较用的价格：先 priceOf；别名按 ALIAS_PRICE_MODEL 估；都查不到返回 undefined（排同档最后）。 */
export function modelPriceForDispatch(model: string, overrides?: Readonly<Record<string, ModelPrice>>): ModelPrice | undefined {
  return priceOf(model, overrides) ?? priceOf(ALIAS_PRICE_MODEL[normalizeModel(model)] ?? '', overrides)
}

/** 这条消息适用的价格：先按分档（输入 = input + 缓存读 + 缓存写，输出 = output）取第一个命中的，否则用基础价。 */
export function effectivePrice(tokens: TokenCounts, price: ModelPrice): Pick<ModelPrice, 'input' | 'output' | 'cacheWrite' | 'cacheRead'> {
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite
  const hit = price.tiers?.find(
    (t) => (t.inputLt === undefined || prompt < t.inputLt) && (t.inputGte === undefined || prompt >= t.inputGte) && (t.outputLt === undefined || tokens.output < t.outputLt) && (t.outputGte === undefined || tokens.output >= t.outputGte)
  )
  return hit ?? price
}

/** 一条消息的金额（按价格自己的币种，缺省美元）；未知模型返回 undefined。 */
export function costOf(tokens: TokenCounts, price: ModelPrice | undefined): number | undefined {
  if (!price) return undefined
  const p = effectivePrice(tokens, price)
  return (tokens.input * p.input + tokens.output * p.output + tokens.cacheWrite * p.cacheWrite + tokens.cacheRead * p.cacheRead) / 1e6
}

export const currencyOf = (price: ModelPrice | undefined): Currency => price?.currency ?? 'USD'

export const emptyTotals = (): CostTotals => ({
  messages: 0,
  tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
  costUsd: 0,
  costCny: 0,
  providers: {},
  unpricedMessages: 0
})

/** 把一条消息累加进合计（cost 为 undefined 表示未定价）；provider 缺省不记提供方拆分。 */
export function addTo(totals: CostTotals, tokens: TokenCounts, cost: number | undefined, currency: Currency = 'USD', provider?: CostProvider): void {
  totals.messages += 1
  if (provider) {
    const p = (totals.providers[provider] ??= { messages: 0, costUsd: 0, costCny: 0 })
    p.messages += 1
    if (cost !== undefined) {
      if (currency === 'CNY') p.costCny += cost
      else p.costUsd += cost
    }
  }
  totals.tokens.input += tokens.input
  totals.tokens.output += tokens.output
  totals.tokens.cacheWrite += tokens.cacheWrite
  totals.tokens.cacheRead += tokens.cacheRead
  if (cost === undefined) totals.unpricedMessages += 1
  else if (currency === 'CNY') totals.costCny += cost
  else totals.costUsd += cost
}

export const totalTokens = (t: TokenCounts): number => t.input + t.output + t.cacheWrite + t.cacheRead
