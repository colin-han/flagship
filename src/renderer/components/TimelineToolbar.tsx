import { forwardRef, useState } from 'react'
import { CATEGORY_LABEL, EVENT_CATEGORIES, isFilterActive, type EventCategory, type TimelineFilter } from '../timelineView'
import { shortcutKeys } from '@shared/shortcutRegistry'

interface Props {
  query: string
  onQuery(q: string): void
  /** 命中总数与当前第几条（0 起，-1 = 尚未跳转） */
  hits: number
  current: number
  onStep(dir: 1 | -1): void
  filter: TimelineFilter
  onFilter(f: TimelineFilter): void
  /** 可选的会话（actor） */
  actors: readonly string[]
}

function toggle<T>(set: ReadonlySet<T>, v: T): Set<T> {
  const next = new Set(set)
  if (!next.delete(v)) next.add(v)
  return next
}

/** 主入口时间线工具条（TK-212）：搜索（↩ / ⇧↩、↓ / ↑ 跳转命中，Esc 清空）与按会话 / 类型过滤（可组合，一键清除）。 */
export const TimelineToolbar = forwardRef<HTMLInputElement, Props>(function TimelineToolbar({ query, onQuery, hits, current, onStep, filter, onFilter, actors }, ref) {
  const [filterOpen, setFilterOpen] = useState(false)
  const active = isFilterActive(filter)
  const nFilters = filter.actors.size + filter.categories.size
  return (
    <div className="timeline-toolbar" data-testid="timeline-toolbar">
      <div className="timeline-toolbar-row">
        <input
          ref={ref}
          type="search"
          className="timeline-search"
          data-testid="timeline-search"
          placeholder={`搜索时间线（${shortcutKeys('timelineSearch')}）`}
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              onStep(e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey) ? -1 : 1)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              onQuery('')
              e.currentTarget.blur()
            }
          }}
        />
        {query.trim() !== '' ? (
          <>
            <span className="timeline-hit-count" data-testid="timeline-hit-count">
              {hits === 0 ? '无结果' : current < 0 ? `${hits} 条结果` : `第 ${current + 1} / ${hits} 条`}
            </span>
            <button type="button" className="btn small" title="上一条（⇧↩ / ↑）" disabled={hits === 0} onClick={() => onStep(-1)}>
              ↑
            </button>
            <button type="button" className="btn small" title="下一条（↩ / ↓）" disabled={hits === 0} onClick={() => onStep(1)}>
              ↓
            </button>
          </>
        ) : null}
        <button type="button" className={`btn small${active ? ' primary' : ''}`} data-testid="timeline-filter-toggle" aria-expanded={filterOpen} onClick={() => setFilterOpen((o) => !o)}>
          过滤{active ? `（${nFilters}）` : ''}
        </button>
        {active ? (
          <button type="button" className="btn small" data-testid="timeline-filter-clear" onClick={() => onFilter({ actors: new Set(), categories: new Set() })}>
            清除过滤
          </button>
        ) : null}
      </div>
      {filterOpen ? (
        <div className="timeline-filter" data-testid="timeline-filter">
          <div className="timeline-filter-line">
            <span className="timeline-filter-label">类型</span>
            {EVENT_CATEGORIES.map((c: EventCategory) => (
              <label key={c} className={`chip${filter.categories.has(c) ? ' on' : ''}`}>
                <input type="checkbox" checked={filter.categories.has(c)} onChange={() => onFilter({ ...filter, categories: toggle(filter.categories, c) })} />
                {CATEGORY_LABEL[c]}
              </label>
            ))}
          </div>
          <div className="timeline-filter-line">
            <span className="timeline-filter-label">会话</span>
            {actors.map((a) => (
              <label key={a} className={`chip${filter.actors.has(a) ? ' on' : ''}`}>
                <input type="checkbox" checked={filter.actors.has(a)} onChange={() => onFilter({ ...filter, actors: toggle(filter.actors, a) })} />
                {a}
              </label>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
})
