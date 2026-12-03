/**
 * html 主题的主文件与布局（D-73，TK-382 / TK-384）：topic/ 顶层有且只有一个主文件，扩展名决定布局。
 * - `index.slide.html`：固定 16:9（钉在详情面板顶部，宽度撑满、高度 = 宽 × 9/16）；
 * - `index.html`：流式（高度自动等于内容高度，由 app 在提供时注入上报高度的脚本）。
 * md 主题一律是流式，没有主文件。
 */
export const TOPIC_MAIN_FLOW = 'index.html'
export const TOPIC_MAIN_SLIDE = 'index.slide.html'
export const TOPIC_MAIN_FILES: readonly string[] = [TOPIC_MAIN_FLOW, TOPIC_MAIN_SLIDE]

export type TopicLayout = 'fixed-16:9' | 'flow'

/** 主文件名对应的布局：`*.slide.html` 固定 16:9，其余流式。 */
export const topicLayoutOf = (main: string): TopicLayout => (main.toLowerCase().endsWith('.slide.html') ? 'fixed-16:9' : 'flow')

/** 下发给界面的 html 主题信息。 */
export interface DiscussionTopicInfo {
  /** 预览地址（flagship-artifact://…/<主文件>）：放进沙箱 iframe（sandbox="allow-scripts"，不给 same-origin） */
  url: string
  /** 主文件名（topic/ 顶层）：index.html 或 index.slide.html */
  main: string
  layout: TopicLayout
  /** 版本号（当前版本为 questionVersion；历史版本为被替换的那一版） */
  version: number
}

/** 流式 html 通过 postMessage 上报高度的消息类型（app 注入的脚本发出）。 */
export const TOPIC_HEIGHT_MESSAGE = 'flagship-topic-height'
/** 外层接受的高度范围（px）。 */
export const TOPIC_HEIGHT_MIN = 120
export const TOPIC_HEIGHT_MAX = 20000
/** 超过这么久（毫秒）没收到高度报告，回退为占面板高度 60%、内部可滚动。 */
export const TOPIC_HEIGHT_TIMEOUT_MS = 5000

/** 把上报的高度限制到 [120, 20000]；不是有限数返回 undefined。 */
export function clampTopicHeight(h: unknown): number | undefined {
  if (typeof h !== 'number' || !Number.isFinite(h)) return undefined
  return Math.min(TOPIC_HEIGHT_MAX, Math.max(TOPIC_HEIGHT_MIN, Math.ceil(h)))
}
