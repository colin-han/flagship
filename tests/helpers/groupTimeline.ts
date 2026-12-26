import type { TimelineEntry } from '../../src/shared/timeline'
import type { FlagshipEvent } from '../../src/shared/types'
import type { TimelineItem } from '../../src/renderer/timelineGroups'
import { layoutTimeline } from '../../src/renderer/timelineLayout'
import { EMPTY_FILTER } from '../../src/renderer/timelineView'

/** 按时间排的时间线：单独显示的各自成项，其余连续的折叠成组。 */
export function groupTimeline(events: readonly FlagshipEvent[], pinned: (e: TimelineEntry) => boolean = () => false): TimelineItem[] {
  const routing = { routes: new Map(), hidden: new Set<number>(), pending: new Set<number>(), undelivered: new Set<number>() }
  return layoutTimeline({ entries: events, counts: {}, grouped: false, filter: EMPTY_FILTER, routing, pinned, starts: new Map(), waiting: () => false }).items as TimelineItem[]
}
