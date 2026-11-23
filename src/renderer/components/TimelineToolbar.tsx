import { forwardRef, useEffect, useRef, useState } from 'react'
import { Who } from '../useNames'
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


/** 下拉过滤按钮：点开弹出多选项；点外部或 Esc 关闭。有选中项时显示数量并高亮。 */
function FilterDropdown({ label, testId, count, children }: { label: string; testId: string; count: number; children: React.ReactNode }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])
  return (
    <div className="timeline-dd" ref={ref}>
      <button
        type="button"
        className={`btn small timeline-dd-btn${count > 0 ? ' primary' : ''}`}
        data-testid={`${testId}-toggle`}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((o) => !o)}
      >
        {label}
        {count > 0 ? ` · ${count}` : ''} ▾
      </button>
      {open ? (
        <div className="timeline-dd-menu timeline-filter" data-testid={testId} role="group" aria-label={label}>
          {children}
        </div>
      ) : null}
    </div>
  )
}

/** 主入口时间线工具条（TK-212）：搜索（↩ / ⇧↩、↓ / ↑ 跳转命中，Esc 清空）与按会话 / 类型过滤（可组合，一键清除）。 */
export const TimelineToolbar = forwardRef<HTMLInputElement, Props>(function TimelineToolbar({ query, onQuery, hits, current, onStep, filter, onFilter, actors }, ref) {
  const active = isFilterActive(filter)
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
        <FilterDropdown label="类型" testId="timeline-filter-category" count={filter.categories.size}>
          {EVENT_CATEGORIES.map((c: EventCategory) => (
            <label key={c} className={`chip${filter.categories.has(c) ? ' on' : ''}`}>
              <input type="checkbox" checked={filter.categories.has(c)} onChange={() => onFilter({ ...filter, categories: toggle(filter.categories, c) })} />
              {CATEGORY_LABEL[c]}
            </label>
          ))}
        </FilterDropdown>
        <FilterDropdown label="会话" testId="timeline-filter-actor" count={filter.actors.size}>
          {actors.length === 0 ? <span className="hint">暂无会话</span> : null}
          {actors.map((a) => (
            <label key={a} className={`chip${filter.actors.has(a) ? ' on' : ''}`}>
              <input type="checkbox" checked={filter.actors.has(a)} onChange={() => onFilter({ ...filter, actors: toggle(filter.actors, a) })} />
              <Who name={a} plain />
            </label>
          ))}
        </FilterDropdown>
        {active ? (
          <button type="button" className="btn small" data-testid="timeline-filter-clear" onClick={() => onFilter({ actors: new Set(), categories: new Set() })}>
            清除过滤
          </button>
        ) : null}
      </div>
    </div>
  )
})
