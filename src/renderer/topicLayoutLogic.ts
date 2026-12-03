import { clampTopicHeight, TOPIC_HEIGHT_MESSAGE } from '@shared/discussionTopic'

/**
 * html 主题布局的纯逻辑（D-73，TK-383）：高度上报消息的解析、固定 16:9 的尺寸计算、分隔条比例的记忆。
 */

/** 固定布局默认最多占详情面板高度的比例；分隔条可拖到 [MIN, MAX]。 */
export const FIXED_RATIO_DEFAULT = 0.6
export const FIXED_RATIO_MIN = 0.2
export const FIXED_RATIO_MAX = 0.85
/** 流式 html 5 秒没有上报高度时，回退为面板高度的这个比例（iframe 内部可滚动）。 */
export const FLOW_FALLBACK_RATIO = 0.6

export const clampFixedRatio = (r: number): number => (Number.isFinite(r) ? Math.min(FIXED_RATIO_MAX, Math.max(FIXED_RATIO_MIN, r)) : FIXED_RATIO_DEFAULT)

/**
 * 解析 iframe 发来的消息：只认来自指定 iframe（source 相同）、类型为 flagship-topic-height 的消息，
 * 返回限制在 120–20000px 的高度；其他一律 undefined。
 */
export function parseTopicHeightMessage(data: unknown, source: unknown, frameWindow: unknown): number | undefined {
  if (source === null || source === undefined || source !== frameWindow) return undefined
  if (typeof data !== 'object' || data === null) return undefined
  const m = data as { type?: unknown; height?: unknown }
  return m.type === TOPIC_HEIGHT_MESSAGE ? clampTopicHeight(m.height) : undefined
}

/** 流式 iframe 的高度（px）：已有上报用上报值；超时无上报回退为面板高度 60%；都没有（等待上报中）返回 undefined。 */
export function flowFrameHeight(reported: number | undefined, timedOut: boolean, panelHeight: number): number | undefined {
  if (reported !== undefined) return reported
  return timedOut ? Math.max(120, Math.round(panelHeight * FLOW_FALLBACK_RATIO)) : undefined
}

/**
 * 固定 16:9 的显示尺寸：先按宽度撑满得到 w×9/16，高度超过 面板高度×maxRatio 时等比缩小（左右留白）。
 * 面板尺寸未知（0）时按宽度算。
 */
export function fixedFrameSize(panelWidth: number, panelHeight: number, maxRatio: number): { width: number; height: number } {
  if (panelWidth <= 0) return { width: 0, height: 0 }
  let width = panelWidth
  let height = (width * 9) / 16
  const cap = panelHeight > 0 ? panelHeight * clampFixedRatio(maxRatio) : Infinity
  if (height > cap) {
    height = cap
    width = (height * 16) / 9
  }
  return { width: Math.floor(width), height: Math.floor(height) }
}

/** 分隔条拖动：起点比例 + 鼠标位移 / 面板高度 → 新比例（受上下限约束）。 */
export const dragRatio = (startRatio: number, deltaY: number, panelHeight: number): number => (panelHeight > 0 ? clampFixedRatio(startRatio + deltaY / panelHeight) : startRatio)

/** 分隔条比例按讨论记住（界面本地，不写进讨论文件）：内存 + localStorage（不可用时只用内存）。 */
const memory = new Map<string, number>()
const storageKey = (slug: string, id: string): string => `flagship:topicRatio:${slug}:${id}`

export function loadFixedRatio(slug: string, id: string, storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): number {
  const k = storageKey(slug, id)
  const m = memory.get(k)
  if (m !== undefined) return m
  const raw = storage?.getItem(k)
  const n = raw === null || raw === undefined ? NaN : Number(raw)
  return Number.isFinite(n) ? clampFixedRatio(n) : FIXED_RATIO_DEFAULT
}

export function saveFixedRatio(slug: string, id: string, ratio: number, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
  const k = storageKey(slug, id)
  const r = clampFixedRatio(ratio)
  memory.set(k, r)
  try {
    storage?.setItem(k, String(r))
  } catch {
    // 存储不可用 / 已满：只保留内存里的
  }
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}
