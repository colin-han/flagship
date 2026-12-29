import { useMemo } from 'react'
import { columnValues, parseCondition, pickAll, togglePick, valueList, type CsvRecord, type CsvViewState } from '../csvLogic'
import { FloatingPanel } from './FloatingPanel'

interface Props {
  /** 这一列的过滤输入框 */
  anchor: HTMLInputElement
  name: string
  column: number
  columnKey: string
  rows: readonly CsvRecord[]
  rangeOf(column: number): number[]
  view: CsvViewState
  onView(view: CsvViewState): void
  onClose(): void
}

/** 一列的可选值面板（TK-617）：只在打开时挂载，可选值也只在这时计算。 */
export function CsvValuePanel({ anchor, name, column, columnKey, rows, rangeOf, view, onView, onClose }: Props): React.JSX.Element {
  const picked = useMemo(() => view.picks[columnKey] ?? [], [view.picks, columnKey])
  const condition = useMemo(() => parseCondition(view.filters[columnKey] ?? ''), [view.filters, columnKey])
  const values = useMemo(() => columnValues(rows, rangeOf(column), column, picked), [rows, rangeOf, column, picked])
  const { shown, rest } = valueList(values, condition, picked)
  const setPicked = (next: readonly string[]): void => {
    const picks = { ...view.picks }
    if (next.length > 0) picks[columnKey] = next
    else delete picks[columnKey]
    onView({ ...view, picks })
  }
  // 焦点回到输入框再关：聚焦会重新打开面板，所以顺序不能反
  const leave = (): void => {
    anchor.focus()
    onClose()
  }
  const close = (): void => (document.activeElement?.closest('.csv-values') ? leave() : onClose())
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Tab') {
      e.preventDefault()
      leave()
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const boxes = Array.from(e.currentTarget.querySelectorAll<HTMLInputElement>('input'))
    const next = boxes.indexOf(document.activeElement as HTMLInputElement) + (e.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) anchor.focus()
    else boxes[Math.min(next, boxes.length - 1)]?.focus()
  }
  return (
    <FloatingPanel anchor={anchor} onClose={close} className="csv-values" label={`${name} 的可选值`} testid="csv-values">
      {/* 鼠标操作不抢走输入框的焦点 */}
      <div className="csv-values-body" onMouseDown={(e) => e.preventDefault()} onKeyDown={onKeyDown}>
        <div className="csv-values-actions">
          <button type="button" className="btn small" data-testid="csv-values-all" onClick={() => setPicked(pickAll(values, condition, picked))}>
            全选
          </button>
          <button type="button" className="btn small" data-testid="csv-values-none" disabled={picked.length === 0} onClick={() => setPicked([])}>
            清空
          </button>
        </div>
        <div className="csv-values-list">
          {shown.map((v) => (
            <label key={v.value} className="csv-value" data-testid="csv-value">
              <input type="checkbox" checked={picked.includes(v.value)} onChange={() => setPicked(togglePick(picked, v.value))} />
              <span className="csv-value-name" title={v.value}>
                {v.value === '' ? '（空）' : v.value}
              </span>
              <span className="csv-value-count">{v.count}</span>
            </label>
          ))}
          {shown.length === 0 ? <div className="hint">没有符合的值</div> : null}
        </div>
        {rest > 0 ? (
          <div className="hint" data-testid="csv-values-rest">
            还有 {rest} 项，输入文字缩小范围
          </div>
        ) : null}
      </div>
    </FloatingPanel>
  )
}
