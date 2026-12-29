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

// ---------- 过滤与排序（TK-614） ----------

export interface CsvSort {
  /** 列标识，见 {@link columnKeys} */
  key: string
  dir: 'asc' | 'desc'
}

/** 表格的过滤与排序条件。列用标识而不是下标记：文件内容更新后列可能增减、换位。 */
export interface CsvViewState {
  query: string
  filtersOpen: boolean
  filters: Readonly<Record<string, string>>
  /** 各列勾选的值（TK-617），空值记为 ''；没勾选的列没有键 */
  picks: Readonly<Record<string, readonly string[]>>
  sort?: CsvSort
}

export const EMPTY_CSV_VIEW: CsvViewState = { query: '', filtersOpen: false, filters: {}, picks: {} }

/** 列标识 = 列名 + 第几个同名列。 */
export function columnKeys(head: readonly string[], columns: number): string[] {
  const seen = new Map<string, number>()
  return Array.from({ length: columns }, (_, i) => {
    const name = head[i] ?? ''
    const n = seen.get(name) ?? 0
    seen.set(name, n + 1)
    return JSON.stringify([name, n])
  })
}

/** 负号、小数、科学计数、合法的千分位算数字；带前导零的（`007`）是编号，按文本处理。 */
const NUMBER_RE = /^[+-]?(?:(?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

export function parseNumber(text: string): number | undefined {
  const t = text.trim()
  return NUMBER_RE.test(t) ? Number(t.replaceAll(',', '')) : undefined
}

const cellOf = (r: CsvRecord, c: number): string => r.cells[c] ?? ''

/** 该列非空值全是数字。 */
export function isNumericColumn(rows: readonly CsvRecord[], column: number): boolean {
  let any = false
  for (const r of rows) {
    const t = cellOf(r, column)
    if (t.trim() === '') continue
    if (parseNumber(t) === undefined) return false
    any = true
  }
  return any
}

const collator = new Intl.Collator(undefined, { numeric: true })

/** 排序后的行下标：空值无论升降序都在最后，值相同保持原顺序。 */
export function sortedOrder(rows: readonly CsvRecord[], column: number, dir: CsvSort['dir'], numeric: boolean): number[] {
  const filled: { i: number; text: string; n: number }[] = []
  const empty: number[] = []
  rows.forEach((r, i) => {
    const text = cellOf(r, column)
    if (text.trim() === '') empty.push(i)
    else filled.push({ i, text, n: numeric ? (parseNumber(text) as number) : 0 })
  })
  const sign = dir === 'asc' ? 1 : -1
  filled.sort((a, b) => sign * (numeric ? a.n - b.n : collator.compare(a.text, b.text)) || a.i - b.i)
  return [...filled.map((x) => x.i), ...empty]
}

export type CellTest = (cell: string) => boolean

/** 按列过滤的一个条件；空的、还没写完的返回 undefined（忽略）。 */
export function parseCondition(input: string): CellTest | undefined {
  const text = input.trim()
  if (text === '') return undefined
  const m = /^(>=|<=|!=|>|<|=)(.*)$/s.exec(text)
  if (!m) {
    const needle = text.toLowerCase()
    return (cell) => cell.toLowerCase().includes(needle)
  }
  const op = m[1] as string
  const rhs = (m[2] as string).trim()
  const n = parseNumber(rhs)
  if (op === '=' || op === '!=') {
    const lower = rhs.toLowerCase()
    const equal: CellTest = rhs === '' ? (cell) => cell.trim() === '' : n !== undefined ? (cell) => parseNumber(cell) === n : (cell) => cell.trim().toLowerCase() === lower
    return op === '=' ? equal : (cell) => !equal(cell)
  }
  if (n === undefined) return undefined
  const compare = { '>': (v: number) => v > n, '>=': (v: number) => v >= n, '<': (v: number) => v < n, '<=': (v: number) => v <= n }[op as '>' | '>=' | '<' | '<=']
  return (cell) => {
    const v = parseNumber(cell)
    return v !== undefined && compare(v)
  }
}

export interface ColumnTest {
  column: number
  test: CellTest
}

/** 在 order 给的顺序里留下匹配的行：搜索词命中任一列（不分大小写），且每个列条件都满足。 */
export function filterOrder(rows: readonly CsvRecord[], order: readonly number[], query: string, tests: readonly ColumnTest[]): number[] {
  const needle = query.trim().toLowerCase()
  if (needle === '' && tests.length === 0) return order as number[]
  return order.filter((i) => {
    const r = rows[i] as CsvRecord
    return (needle === '' || r.cells.some((c) => c.toLowerCase().includes(needle))) && tests.every((t) => t.test(cellOf(r, t.column)))
  })
}

// ---------- 从可选值里勾选（TK-617） ----------

/** 面板里最多渲染多少个值 */
export const CSV_VALUE_LIMIT = 200

export interface ColumnValue {
  value: string
  count: number
}

/** 单元格对应的可选值：只有空白的归为同一个空值。 */
const pickValue = (cell: string): string => (cell.trim() === '' ? '' : cell)

/** 勾选的值之间是「或」；没勾选返回 undefined（不限制）。 */
export function pickTest(picked: readonly string[]): CellTest | undefined {
  if (picked.length === 0) return undefined
  const set = new Set(picked)
  return (cell) => set.has(pickValue(cell))
}

/** 某列可选值的统计范围：满足全表搜索和其他列条件的行。 */
export function rangeRows(rows: readonly CsvRecord[], query: string, tests: readonly ColumnTest[], column: number): number[] {
  return filterOrder(rows, rows.map((_, i) => i), query, tests.filter((t) => t.column !== column))
}

/** 范围内出现过的值和行数，加上已勾选但范围里没有的（0 行）；排序规则与表格一致，空值在最后。 */
export function columnValues(rows: readonly CsvRecord[], range: readonly number[], column: number, picked: readonly string[]): ColumnValue[] {
  const counts = new Map<string, number>(picked.map((v) => [v, 0]))
  for (const i of range) {
    const v = pickValue(cellOf(rows[i] as CsvRecord, column))
    counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  const values = [...counts].map(([value, count]) => ({ value, count }))
  const asRows = values.map((v) => ({ cells: [v.value], start: 0, end: 0 }))
  return sortedOrder(asRows, 0, 'asc', isNumericColumn(rows, column)).map((i) => values[i] as ColumnValue)
}

const matching = (values: readonly ColumnValue[], condition: CellTest | undefined): readonly ColumnValue[] => (condition ? values.filter((v) => condition(v.value)) : values)

/** 面板要渲染的项：符合输入条件的前 {@link CSV_VALUE_LIMIT} 个，已勾选的始终在内；rest 是没渲染的个数。 */
export function valueList(values: readonly ColumnValue[], condition: CellTest | undefined, picked: readonly string[]): { shown: ColumnValue[]; rest: number } {
  const set = new Set(picked)
  const matched = new Set(matching(values, condition))
  let count = 0
  let rest = 0
  const shown = values.filter((v) => {
    const listed = matched.has(v) && count++ < CSV_VALUE_LIMIT
    if (listed || set.has(v.value)) return true
    if (matched.has(v)) rest += 1
    return false
  })
  return { shown, rest }
}

/** 「全选」：在已勾选的基础上加上全部符合输入条件的值。 */
export function pickAll(values: readonly ColumnValue[], condition: CellTest | undefined, picked: readonly string[]): string[] {
  return [...new Set([...picked, ...matching(values, condition).map((v) => v.value)])]
}

export const togglePick = (picked: readonly string[], value: string): string[] => (picked.includes(value) ? picked.filter((v) => v !== value) : [...picked, value])
