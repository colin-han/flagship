/** CSV / TSV 预览（TK-605）：解析、行号定位与分批显示。纯函数，便于单测。 */

export type CsvKind = 'csv' | 'tsv'

export interface CsvRecord {
  cells: string[]
  /** 在源文件里的起止行号（1 起；字段内换行时 end > start） */
  start: number
  end: number
}

export interface CsvTable {
  ok: true
  delimiter: string
  records: CsvRecord[]
  /** 各记录里最多的列数 */
  columns: number
}

export type CsvParseResult = CsvTable | { ok: false; reason: string }

/** 数据行一批渲染多少 */
export const CSV_ROW_BATCH = 1000

export function csvKindOf(path: string): CsvKind | undefined {
  const m = /\.(csv|tsv)$/i.exec(path)
  return m ? (m[1]!.toLowerCase() as CsvKind) : undefined
}

/** 数第一条记录里（引号外）各候选分隔符的个数，取唯一最多的；判断不出用逗号。 */
function detectDelimiter(text: string): string {
  const count: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
  let quoted = false
  for (const c of text) {
    if (c === '"') quoted = !quoted
    else if (quoted) continue
    else if (c === '\n') break
    else if (c in count) count[c]! += 1
  }
  const max = Math.max(...Object.values(count))
  const top = Object.keys(count).filter((k) => count[k] === max)
  return max > 0 && top.length === 1 ? top[0]! : ','
}

export function parseCsv(source: string, kind: CsvKind): CsvParseResult {
  const text = (source.startsWith('\uFEFF') ? source.slice(1) : source).replace(/\r\n/g, '\n')
  const delimiter = kind === 'tsv' ? '\t' : detectDelimiter(text)
  const records: CsvRecord[] = []
  let line = 1
  let i = 0
  while (i < text.length) {
    const start = line
    const from = i
    const cells: string[] = []
    for (;;) {
      let value = ''
      if (text[i] === '"') {
        const opened = line
        i += 1
        for (;;) {
          const q = text.indexOf('"', i)
          if (q < 0) return { ok: false, reason: `第 ${opened} 行的引号没有闭合` }
          const part = text.slice(i, q)
          value += part
          line += part.split('\n').length - 1
          i = q + 1
          if (text[i] !== '"') break
          value += '"'
          i += 1
        }
        if (i < text.length && text[i] !== delimiter && text[i] !== '\n') return { ok: false, reason: `第 ${line} 行的闭合引号后面还有内容` }
      } else {
        let end = i
        while (end < text.length && text[end] !== delimiter && text[end] !== '\n') end += 1
        value = text.slice(i, end)
        i = end
      }
      cells.push(value)
      if (text[i] !== delimiter) break
      i += 1
    }
    records.push({ cells, start, end: line })
    // 空行没有任何字符：末尾的这种记录要去掉（`""` 是有内容的行，保留）
    if (i === from) records[records.length - 1]!.cells = []
    i += 1
    line += 1
  }
  while (records.at(-1)?.cells.length === 0) records.pop()
  for (const r of records) if (r.cells.length === 0) r.cells = ['']
  return { ok: true, delimiter, records, columns: records.reduce((n, r) => Math.max(n, r.cells.length), 0) }
}

/** 包含该行号的记录下标；没有为 -1。 */
export const recordIndexOfLine = (records: readonly CsvRecord[], line: number): number => records.findIndex((r) => line >= r.start && line <= r.end)

/** 要渲染的数据行数：一批；目标记录（下标含表头）在后面时渲染到包含它的那一批。 */
export const rowsToShow = (targetIndex: number): number => Math.max(1, Math.ceil(targetIndex / CSV_ROW_BATCH)) * CSV_ROW_BATCH
