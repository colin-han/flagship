import type { TimelineEntry } from '@shared/timeline'
import { formatEventTime } from '../../eventStyle'
import { useStore } from '../../store'
import type { ObjectGroup } from '../../timelineLayout'
import { mergeNoticeRepeats, type TimelineItem } from '../../timelineGroups'
import { EventRow, type RowState } from './EventRow'

/** 连续的状态事件折叠成一行，点开看每一条。 */
export function EventGroup({ group, expanded, now, onToggle }: { group: Extract<TimelineItem, { type: 'group' }>; expanded: boolean; now: number; onToggle(): void }): React.JSX.Element {
  const { summary, events } = group
  const from = formatEventTime(summary.from, now)
  const to = formatEventTime(summary.to, now)
  const { leadBy, repeatsOf } = expanded ? mergeNoticeRepeats(events) : { leadBy: new Map(), repeatsOf: new Map() }
  return (
    <div className={`event-group${summary.severity ? ` ${summary.severity}` : ''}`} data-testid="event-group" data-row={`g${group.key}`}>
      <button type="button" className="event-group-head" aria-expanded={expanded} onClick={onToggle}>
        <span className="caret">{expanded ? '▾' : '▸'}</span>
        <span className="event-group-summary">{[`${summary.count} 条事件`, from === to ? from : `${from}–${to}`, ...summary.segments].join(' · ')}</span>
      </button>
      {expanded ? (
        <div className="event-group-body">
          {/* 同一 issueKey 的重复提示合并成一行（本机看板 TK-28）：只有 lead 成行，其余进它的「第 n 次」 */}
          {events
            .filter((e) => !leadBy.has(e.seq))
            .map((e) => (
              <EventRow key={e.seq} event={e as TimelineEntry} state={{ now }} level={group.levels.get(e.seq)?.level} repeats={repeatsOf.get(e.seq)} />
            ))}
        </div>
      ) : null}
    </div>
  )
}

function useObjectTitle(object: string): string {
  return useStore((s) => {
    if (object.startsWith('M-')) return s.monitors.find((m) => `M-${m.config.monitorId}` === object)?.config.displayName ?? s.monitors.find((m) => `M-${m.config.monitorId}` === object)?.name ?? ''
    const all: readonly { id: string; title: string }[] = object.startsWith('D-') ? s.discussions : object.startsWith('TK-') ? s.tasks : object.startsWith('S-') ? s.schedulers : object.startsWith('P-') ? s.phases : []
    return all.find((x) => x.id === object)?.title ?? ''
  })
}

/** 同一个对象里说的话：标题点击打开详情，更早的折叠成「前面还有 n 条」。 */
export function ObjectGroupBlock({ group, stateOf, onEarlier }: { group: ObjectGroup; stateOf(e: TimelineEntry): RowState; onEarlier(g: ObjectGroup): void }): React.JSX.Element {
  const openObject = useStore((s) => s.openObject)
  const title = useObjectTitle(group.object)
  return (
    <section className="object-group" data-testid="object-group" data-object={group.object} aria-label={`${group.object} ${title}`}>
      <button type="button" className="object-group-head" data-row={group.object} title={`打开 ${group.object}`} onClick={() => openObject(group.object)}>
        <span className="object-group-id">{group.object}</span> <span className="object-group-title">{title}</span>
      </button>
      {group.hidden > 0 ? (
        <button type="button" className="object-group-more" data-testid="object-group-more" onClick={() => onEarlier(group)}>
          前面还有 {group.hidden} 条
        </button>
      ) : null}
      {group.events.map((e) => (
        <EventRow key={e.seq} event={e} state={stateOf(e)} group={group.object} />
      ))}
    </section>
  )
}
