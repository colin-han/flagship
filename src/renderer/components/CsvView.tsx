import { useEffect, useMemo, useRef, useState } from 'react'
import { CSV_ROW_BATCH, parseCsv, recordIndexOfLine, rowsToShow, type CsvKind, type CsvRecord } from '../csvLogic'

/**
 * CSV / TSV 的表格预览（TK-605）：「表格 / 源文本」切换，源文本视图由调用方给（文件预览、文本主题各有各的代码视图）。
 * 只读；第一行作表头，单元格一律按纯文本渲染。
 */

export type CsvMode = 'table' | 'source'

export function CsvView({ text, kind, line, mode, onMode, source }: { text: string; kind: CsvKind; line?: number; mode: CsvMode; onMode(mode: CsvMode): void; source: React.ReactNode }): React.JSX.Element {
  const parsed = useMemo(() => parseCsv(text, kind), [text, kind])
  const shown = parsed.ok ? mode : 'source'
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
          <span className="hint" data-testid="csv-size">{`${Math.max(0, parsed.records.length - 1)} 行数据 · ${parsed.columns} 列`}</span>
        ) : (
          <span className="composer-error" data-testid="csv-error">{`无法按表格显示：${parsed.reason}`}</span>
        )}
      </div>
      {shown === 'source' || !parsed.ok ? source : <CsvGrid key={line ?? 0} records={parsed.records} columns={parsed.columns} line={line} />}
    </div>
  )
}

function CsvGrid({ records, columns, line }: { records: CsvRecord[]; columns: number; line?: number }): React.JSX.Element {
  const hit = line === undefined ? -1 : recordIndexOfLine(records, line)
  const [limit, setLimit] = useState(() => rowsToShow(hit))
  const hitRef = useRef<HTMLTableRowElement>(null)
  useEffect(() => {
    hitRef.current?.scrollIntoView?.({ block: 'center' })
  }, [])
  const [head, ...rows] = records
  if (!head) return <div className="empty-hint" data-testid="csv-empty">文件是空的</div>
  const rest = rows.length - limit
  const cols = Array.from({ length: columns }, (_, i) => i)
  const row = (r: CsvRecord, index: number, Cell: 'th' | 'td'): React.JSX.Element => (
    <tr key={index} ref={index === hit ? hitRef : undefined} className={index === hit ? 'hit' : undefined} data-testid={index === hit ? 'csv-hit' : undefined}>
      <th className="csv-line" scope="row" title={r.end > r.start ? `第 ${r.start}–${r.end} 行` : `第 ${r.start} 行`}>
        {r.start}
      </th>
      {cols.map((c) => (
        <Cell key={c} title={r.cells[c]}>
          {r.cells[c]}
        </Cell>
      ))}
    </tr>
  )
  return (
    <div className="csv-scroll">
      <table className="csv-table" data-testid="csv-table">
        <thead>{row(head, 0, 'th')}</thead>
        <tbody>{rows.slice(0, limit).map((r, i) => row(r, i + 1, 'td'))}</tbody>
      </table>
      {rest > 0 ? (
        <button type="button" className="group-more" data-testid="csv-more" onClick={() => setLimit((n) => n + CSV_ROW_BATCH)}>
          再显示 {Math.min(rest, CSV_ROW_BATCH)} 行（还有 {rest} 行）
        </button>
      ) : null}
    </div>
  )
}
