// 主文件与布局的规则在看板核心包（D-108 M0）
export { TOPIC_MAIN_FILES, TOPIC_MAIN_FLOW, TOPIC_MAIN_SLIDE, topicLayoutOf, type TopicLayout } from '@flagship/board-core'
import type { TopicLayout } from '@flagship/board-core'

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
