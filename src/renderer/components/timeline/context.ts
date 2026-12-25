import { createContext, useContext } from 'react'
import type { TimelineEntry } from '@shared/timeline'

/** 一份时间线（主时间线，或某个详情面板里的）给各行共用的状态与动作。 */
export interface TimelineView {
  /** 详情面板所属的对象；主时间线没有 */
  scope?: string
  /** 元素 id 的前缀：主时间线和详情会同时显示同一条 */
  idPrefix: string
  jumpTo(seq: number): void
  onReply(e: TimelineEntry): void
  /** 跳转后高亮的那条 */
  highlight: number | null
  /** 原消息 seq → 回复它的 user_input seq（按时间顺序） */
  replies: ReadonlyMap<number, readonly number[]>
  /** 搜索：命中的加标记，当前那条加强调 */
  query: string
  hits: ReadonlySet<number>
  currentHit: number | null
  /** 右键菜单打开期间不自动滚动（TK-35） */
  menuOpened(): void
  menuClosed(): void
  /** 用户自己展开、收起了一段：保持所在位置，不要因为在底部就滚走 */
  hold(): void
  /** 讨论详情里「更新了主题」那行的「查看改动」；before = 那次修改之前的版本 */
  onRevision?(before: number): void
}

const none = (): void => undefined

export const TimelineCtx = createContext<TimelineView>({ idPrefix: 'ev-', jumpTo: none, onReply: none, highlight: null, replies: new Map(), query: '', hits: new Set(), currentHit: null, menuOpened: none, menuClosed: none, hold: none })

export const useTimelineView = (): TimelineView => useContext(TimelineCtx)
