import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  columnKeys,
  CSV_ROW_BATCH,
  EMPTY_CSV_VIEW,
  filterOrder,
  isNumericColumn,
  parseCondition,
  parseCsv,
  pickTest,
  rangeRows,
  recordIndexOfLine,
  rowsToShow,
  sortedOrder,
  type ColumnTest,
  type CsvKind,
  type CsvRecord,
  type CsvSort,
  type CsvViewState
} from '../csvLogic'
import { CsvValuePanel } from './CsvValuePanel'

/**
 * CSV / TSV 的表格预览（TK-605）：「表格 / 源文本」切换，源文本视图由调用方给（文件预览、文本正文各有各的代码视图）。
 * 只读；第一行作表头，单元格一律按纯文本渲染。可过滤和排序（TK-614），只影响显示。
 */

export type CsvMode = 'table' | 'source'

/** 过滤与排序条件由调用方保存：切到源文本、内容刷新时不丢；换文件时清空。 */
export function useCsvViewState(file: string): [CsvViewState, (v: CsvViewState) => void] {
  const [state, setState] = useState({ file, view: EMPTY_CSV_VIEW })
  return [state.file === file ? state.view : EMPTY_CSV_VIEW, (view) => setState({ file, view })]
}

const FILTER_HELP = '包含匹配；也可以用 > >= < <= 比较数字，= != 比较数字或文本；单独的 = 表示空，!= 表示非空'

interface CsvViewProps {
  text: string
  kind: CsvKind
  line?: number
  mode: CsvMode
  onMode(mode: CsvMode): void
  view: CsvViewState
  onView(view: CsvViewState): void
  source: React.ReactNode
}

export function CsvView({ text, kind, line, mode, onMode, view, onView, source }: CsvViewProps): React.JSX.Element {
  const parsed = useMemo(() => parseCsv(text, kind), [text, kind])
  const shown = parsed.ok ? mode : 'source'
  const records = useMemo(() => (parsed.ok ? parsed.records : []), [parsed])
  const columns = parsed.ok ? parsed.columns : 0
  const head = records[0]
  const rows = useMemo(() => records.slice(1), [records])
  const keys = useMemo(() => columnKeys(head?.cells ?? [], columns), [head, columns])
  // 输入框立即响应，表格跟着算
  const applied = useDeferredValue(view)
  const sortColumn = applied.sort ? keys.indexOf(applied.sort.key) : -1
  const sortDir = applied.sort?.dir
  const ordered = useMemo(() => (sortColumn < 0 || !sortDir ? rows.map((_, i) => i) : sortedOrder(rows, sortColumn, sortDir, isNumericColumn(rows, sortColumn))), [rows, sortColumn, sortDir])
  const tests = useMemo(() => {
    const out: ColumnTest[] = []
    for (const [key, input] of Object.entries(applied.filters)) {
      const column = keys.indexOf(key)
      const test = column < 0 ? undefined : parseCondition(input)
      if (test) out.push({ column, test })
    }
    for (const [key, picked] of Object.entries(applied.picks)) {
      const column = keys.indexOf(key)
      const test = column < 0 ? undefined : pickTest(picked)
      if (test) out.push({ column, test })
    }
    return out
  }, [applied.filters, applied.picks, keys])
  const rangeOf = useCallback((column: number) => rangeRows(rows, applied.query, tests, column), [rows, applied.query, tests])
  const matched = useMemo(() => filterOrder(rows, ordered, applied.query, tests), [rows, ordered, applied.query, tests])
  const filtering = applied.query.trim() !== '' || tests.length > 0
  const changed = filtering || sortColumn >= 0
  const clear = (): void => onView({ ...EMPTY_CSV_VIEW, filtersOpen: view.filtersOpen })
  return (
    <div className="csv-view" data-testid="csv-view">
      <div className="csv-bar">
        <div className="csv-modes" role="group" aria-label="显示方式">
          {(['table', 'source'] as const).map((m) => (
            <button key={m} type="button" className={`btn small${shown === m ? ' primary' : ''}`} aria-pressed={shown === m} disabled={!parsed.ok} data-testid={`csv-mode-${m}`} onClick={() => onMode(m)}>
              {m === 'table' ? '表格' : '源文本'}
            </button>
          ))}
        </div>
        {parsed.ok ? (
          <span className="hint" data-testid="csv-size">{`${shown === 'table' && filtering ? `匹配 ${matched.length} / ${rows.length} 行` : `${rows.length} 行数据`} · ${columns} 列`}</span>
        ) : (
          <span className="composer-error" data-testid="csv-error">{`无法按表格显示：${parsed.reason}`}</span>
        )}
        {shown === 'table' && head ? (
          <div className="csv-tools">
            <input type="search" className="csv-search" placeholder="搜索全部列" aria-label="搜索全部列" data-testid="csv-search" value={view.query} onChange={(e) => onView({ ...view, query: e.target.value })} />
            {/* 收起时一并清掉列条件：看不见的条件不该继续生效 */}
            <button type="button" className={`btn small${view.filtersOpen ? ' primary' : ''}`} aria-pressed={view.filtersOpen} data-testid="csv-filters-toggle" onClick={() => onView({ ...view, filtersOpen: !view.filtersOpen, filters: view.filtersOpen ? {} : view.filters, picks: view.filtersOpen ? {} : view.picks })}>
              按列过滤
            </button>
            {changed ? (
              <button type="button" className="btn small" data-testid="csv-clear" onClick={clear}>
                清除
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {shown === 'source' || !parsed.ok ? (
        source
      ) : !head ? (
        <div className="empty-hint" data-testid="csv-empty">文件是空的</div>
      ) : (
        <CsvGrid key={line ?? 0} head={head} rows={rows} matched={matched} rangeOf={rangeOf} keys={keys} line={line} hit={line === undefined ? -1 : recordIndexOfLine(records, line)} view={view} onView={onView} criteria={JSON.stringify([applied.query, tests.length > 0 ? [applied.filters, applied.picks] : [], applied.sort])} />
      )}
    </div>
  )
}

interface GridProps {
  head: CsvRecord
  rows: readonly CsvRecord[]
  /** 要显示的数据行下标（已过滤、排序） */
  matched: readonly number[]
  /** 某列可选值的统计范围（数据行下标） */
  rangeOf(column: number): number[]
  keys: readonly string[]
  line?: number
  /** 引用定位的记录下标（含表头），没有为 -1 */
  hit: number
  view: CsvViewState
  onView(view: CsvViewState): void
  /** 过滤排序条件变了就回到第一批 */
  criteria: string
}

const nextSort = (sort: CsvSort | undefined, key: string): CsvSort | undefined => (sort?.key !== key ? { key, dir: 'asc' } : sort.dir === 'asc' ? { key, dir: 'desc' } : undefined)

function CsvGrid({ head, rows, matched, rangeOf, keys, hit, view, onView, criteria }: GridProps): React.JSX.Element {
  const first = (): number => rowsToShow(hit > 0 ? matched.indexOf(hit - 1) + 1 : hit)
  const [batch, setBatch] = useState(() => ({ criteria, limit: first() }))
  if (batch.criteria !== criteria) setBatch({ criteria, limit: first() })
  const limit = batch.limit
  const hitRef = useRef<HTMLTableRowElement>(null)
  /** 打开着可选值面板的列和它的输入框 */
  const [panel, setPanel] = useState<{ key: string; anchor: HTMLInputElement } | null>(null)
  const closePanel = useCallback(() => setPanel(null), [])
  const panelColumn = panel && view.filtersOpen ? keys.indexOf(panel.key) : -1
  useEffect(() => {
    hitRef.current?.scrollIntoView?.({ block: 'center' })
  }, [])
  const rest = matched.length - limit
  const lineCell = (r: CsvRecord): React.JSX.Element => (
    <th className="csv-line" scope="row" title={r.end > r.start ? `第 ${r.start}–${r.end} 行` : `第 ${r.start} 行`}>
      {r.start}
    </th>
  )
  return (
    <div className="csv-scroll">
      <table className="csv-table" data-testid="csv-table">
        <thead>
          <tr ref={hit === 0 ? hitRef : undefined} className={hit === 0 ? 'hit' : undefined} data-testid={hit === 0 ? 'csv-hit' : undefined}>
            {lineCell(head)}
            {keys.map((key, c) => {
              const dir = view.sort?.key === key ? view.sort.dir : undefined
              return (
                <th key={key} title={head.cells[c]} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
                  <button type="button" className="csv-sort" data-testid="csv-sort" onClick={() => onView({ ...view, sort: nextSort(view.sort, key) })}>
                    <span className="csv-head-name">{head.cells[c]}</span>
                    <span className="csv-arrow" aria-hidden>
                      {dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : ''}
                    </span>
                  </button>
                </th>
              )
            })}
          </tr>
          {view.filtersOpen ? (
            <tr className="csv-filters">
              <th className="csv-line" />
              {keys.map((key, c) => {
                const picked = view.picks[key]?.length ?? 0
                const open = (anchor: HTMLInputElement): void => setPanel({ key, anchor })
                return (
                  <th key={key}>
                    <div className="csv-filter-cell">
                      <input
                        size={1}
                        aria-label={`过滤 ${head.cells[c] ?? ''}`}
                        aria-haspopup="dialog"
                        aria-expanded={panel?.key === key}
                        title={FILTER_HELP}
                        data-testid="csv-filter"
                        value={view.filters[key] ?? ''}
                        onFocus={(e) => open(e.currentTarget)}
                        onClick={(e) => open(e.currentTarget)}
                        onBlur={(e) => {
                          const next = e.relatedTarget
                          if (next instanceof Element && next.closest('.csv-values') === null) closePanel()
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== 'ArrowDown') return
                          e.preventDefault()
                          if (panel?.key !== key) open(e.currentTarget)
                          else document.querySelector<HTMLInputElement>('.csv-values input')?.focus()
                        }}
                        onChange={(e) => {
                          open(e.currentTarget)
                          onView({ ...view, filters: { ...view.filters, [key]: e.target.value } })
                        }}
                      />
                      {picked > 0 ? (
                        <span className="csv-picked" data-testid="csv-picked">
                          已选 {picked}
                        </span>
                      ) : null}
                    </div>
                  </th>
                )
              })}
            </tr>
          ) : null}
        </thead>
        <tbody>
          {matched.slice(0, limit).map((i) => {
            const r = rows[i] as CsvRecord
            return (
              <tr key={i} ref={hit === i + 1 ? hitRef : undefined} className={hit === i + 1 ? 'hit' : undefined} data-testid={hit === i + 1 ? 'csv-hit' : undefined}>
                {lineCell(r)}
                {keys.map((key, c) => (
                  <td key={key} title={r.cells[c]}>
                    {r.cells[c]}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
      {panel && panelColumn >= 0 ? <CsvValuePanel key={panel.key} anchor={panel.anchor} name={head.cells[panelColumn] ?? ''} column={panelColumn} columnKey={panel.key} rows={rows} rangeOf={rangeOf} view={view} onView={onView} onClose={closePanel} /> : null}
      {matched.length === 0 && rows.length > 0 ? <div className="empty-hint" data-testid="csv-no-match">没有匹配的行</div> : null}
      {rest > 0 ? (
        <button type="button" className="group-more" data-testid="csv-more" onClick={() => setBatch({ criteria, limit: limit + CSV_ROW_BATCH })}>
          再显示 {Math.min(rest, CSV_ROW_BATCH)} 行（还有 {rest} 行）
        </button>
      ) : null}
    </div>
  )
}
