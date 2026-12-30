import { forwardRef, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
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
  onOpenActors(): void
}

function toggle<T>(set: ReadonlySet<T>, v: T): Set<T> {
  const next = new Set(set)
  if (!next.delete(v)) next.add(v)
  return next
}


/** 下拉过滤按钮：点开弹出多选项；点外部或 Esc 关闭。有选中项时显示数量并高亮。 */
function FilterDropdown({ label, testId, count, onOpen, children }: { label: string; testId: string; count: number; onOpen?(): void; children: React.ReactNode }): React.JSX.Element {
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
        onClick={() => {
          if (!open) onOpen?.()
          setOpen(!open)
        }}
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

const MAX_OBJECTS = 30

/** 只看某个对象：按编号或标题查找。 */
function ObjectPicker({ value, onPick }: { value: string | undefined; onPick(object: string | undefined): void }): React.JSX.Element {
  const [text, setText] = useState('')
  const { discussions, tasks, schedulers, monitors, phases } = useStore(useShallow((s) => ({ discussions: s.discussions, tasks: s.tasks, schedulers: s.schedulers, monitors: s.monitors, phases: s.phases })))
  const found = useMemo(() => {
    const byNo = (a: { id: string }, b: { id: string }): number => Number(b.id.split('-')[1]) - Number(a.id.split('-')[1])
    const all = [
      ...discussions.map((d) => ({ id: d.id, title: d.title })).sort(byNo),
      ...tasks.map((t) => ({ id: t.id, title: t.title })).sort(byNo),
      ...schedulers.map((x) => ({ id: x.id, title: x.title })),
      ...monitors.filter((m) => m.config.monitorId !== undefined).map((m) => ({ id: `M-${m.config.monitorId}`, title: m.config.displayName ?? m.name })),
      ...phases.map((p) => ({ id: p.id, title: p.title }))
    ]
    const q = text.trim().toLowerCase()
    return all.filter((o) => q === '' || `${o.id} ${o.title}`.toLowerCase().includes(q)).slice(0, MAX_OBJECTS)
  }, [discussions, tasks, schedulers, monitors, phases, text])
  return (
    <div className="object-picker">
      <input type="search" autoFocus placeholder="编号或标题" value={text} data-testid="timeline-object-search" onChange={(e) => setText(e.target.value)} />
      {found.length === 0 ? <span className="hint">没有找到</span> : null}
      {found.map((o) => (
        <button key={o.id} type="button" className={`object-option${o.id === value ? ' on' : ''}`} aria-pressed={o.id === value} data-testid="timeline-object-option" onClick={() => onPick(o.id === value ? undefined : o.id)}>
          <span className="object-group-id">{o.id}</span> {o.title}
        </button>
      ))}
    </div>
  )
}

/** 主入口时间线工具条（TK-212）：搜索（↩ / ⇧↩、↓ / ↑ 跳转命中，Esc 清空）与按会话 / 类型 / 所属对象过滤（可组合，一键清除）。 */
export const TimelineToolbar = forwardRef<HTMLInputElement, Props>(function TimelineToolbar({ query, onQuery, hits, current, onStep, filter, onFilter, actors, onOpenActors }, ref) {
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
        <FilterDropdown label="类型" testId="timeline-filter-category" count={filter.categories.size + (filter.routine ? 1 : 0)}>
          {EVENT_CATEGORIES.map((c: EventCategory) => (
            <label key={c} className={`chip${filter.categories.has(c) ? ' on' : ''}`}>
              <input type="checkbox" checked={filter.categories.has(c)} onChange={() => onFilter({ ...filter, categories: toggle(filter.categories, c) })} />
              {CATEGORY_LABEL[c]}
            </label>
          ))}
          <label className={`chip${filter.routine ? ' on' : ''}`} title="启动、忙碌、空闲、休眠、唤醒、自动压缩；默认不显示">
            <input type="checkbox" data-testid="timeline-filter-routine" checked={filter.routine === true} onChange={() => onFilter({ ...filter, routine: !filter.routine })} />
            忙闲与休眠
          </label>
        </FilterDropdown>
        <FilterDropdown label="会话" testId="timeline-filter-actor" count={filter.actors.size} onOpen={onOpenActors}>
          {actors.length === 0 ? <span className="hint">暂无会话</span> : null}
          {actors.map((a) => (
            <label key={a} className={`chip${filter.actors.has(a) ? ' on' : ''}`}>
              <input type="checkbox" checked={filter.actors.has(a)} onChange={() => onFilter({ ...filter, actors: toggle(filter.actors, a) })} />
              <Who name={a} plain />
            </label>
          ))}
        </FilterDropdown>
        <FilterDropdown label={filter.object ?? '对象'} testId="timeline-filter-object" count={filter.object === undefined ? 0 : 1}>
          <ObjectPicker value={filter.object} onPick={(object) => onFilter({ ...filter, object })} />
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
