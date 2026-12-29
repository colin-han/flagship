import { describe, expect, it } from 'vitest'
import { columnKeys, filterOrder, isNumericColumn, parseCondition, parseCsv, parseNumber, sortedOrder, type CsvRecord } from '../../src/renderer/csvLogic'

/** CSV / TSV 表格的过滤与排序（TK-614）。 */

const rowsOf = (...values: string[]): CsvRecord[] => values.map((v, i) => ({ cells: [v], start: i + 2, end: i + 2 }))
const sorted = (values: string[], dir: 'asc' | 'desc'): string[] => {
  const rows = rowsOf(...values)
  return sortedOrder(rows, 0, dir, isNumericColumn(rows, 0)).map((i) => values[i] as string)
}

describe('排序', () => {
  it('认负号、小数、科学计数、千分位；前导零与不合法的千分位按文本', () => {
    for (const [text, n] of [['-3', -3], ['2.5', 2.5], ['.5', 0.5], ['1e3', 1000], ['1,234', 1234], ['-1,234,567.5', -1234567.5], ['0', 0], [' 7 ', 7]] as const) expect(parseNumber(text), text).toBe(n)
    for (const bad of ['007', '00.5', '1,23', '0,123', '12a', '', '-', 'NaN']) expect(parseNumber(bad), bad).toBeUndefined()
  })

  it('数字列按数值，空值无论升降序都在最后', () => {
    expect(sorted(['10', '', '9', '-1', '1,234'], 'asc')).toEqual(['-1', '9', '10', '1,234', ''])
    expect(sorted(['10', '', '9', '-1', '1,234'], 'desc')).toEqual(['1,234', '10', '9', '-1', ''])
  })

  it('文本自然排序；带前导零的编号按文本', () => {
    expect(sorted(['item10', 'item2', 'item1'], 'asc')).toEqual(['item1', 'item2', 'item10'])
    expect(isNumericColumn(rowsOf('007', '12'), 0)).toBe(false)
    expect(isNumericColumn(rowsOf('', ''), 0)).toBe(false)
  })

  it('值相同保持原顺序（升降序都是）', () => {
    const rows: CsvRecord[] = [['2', 'a'], ['1', 'b'], ['2', 'c']].map((cells, i) => ({ cells, start: i, end: i }))
    expect(sortedOrder(rows, 0, 'asc', true)).toEqual([1, 0, 2])
    expect(sortedOrder(rows, 0, 'desc', true)).toEqual([0, 2, 1])
  })

  it('各行列数不同：缺的列当空', () => {
    const rows = parseCsv('h,v\na,2\nb\nc,1\n', 'csv')
    if (!rows.ok) throw new Error(rows.reason)
    const data = rows.records.slice(1)
    expect(sortedOrder(data, 1, 'asc', isNumericColumn(data, 1))).toEqual([2, 0, 1])
  })
})

describe('过滤', () => {
  const data: CsvRecord[] = [
    ['Apple', '5', 'done'],
    ['banana', '1,200', ''],
    ['cherry', 'n/a', 'Done'],
    ['date']
  ].map((cells, i) => ({ cells, start: i + 2, end: i + 2 }))
  const all = data.map((_, i) => i)
  const by = (column: number, input: string): number[] => {
    const test = parseCondition(input)
    return test ? filterOrder(data, all, '', [{ column, test }]) : all
  }

  it('全表搜索：不分大小写，任一列包含', () => {
    expect(filterOrder(data, all, 'DONE', [])).toEqual([0, 2])
    expect(filterOrder(data, all, 'an', [])).toEqual([1])
    expect(filterOrder(data, all, '  ', [])).toEqual(all)
  })

  it('按列默认包含匹配', () => {
    expect(by(0, 'A')).toEqual([0, 1, 3])
  })

  it('比较符按数字比较，不是数字的单元格不匹配', () => {
    expect(by(1, '>5')).toEqual([1])
    expect(by(1, '>=5')).toEqual([0, 1])
    expect(by(1, '< 1,200')).toEqual([0])
    expect(by(1, '<=1200')).toEqual([0, 1])
    expect(by(1, '=1200')).toEqual([1])
    expect(by(1, '!=5')).toEqual([1, 2, 3])
  })

  it('= / != 也用于文本；单独的 = 表示空、!= 表示非空', () => {
    expect(by(2, '=done')).toEqual([0, 2])
    expect(by(2, '!=done')).toEqual([1, 3])
    expect(by(2, '=')).toEqual([1, 3])
    expect(by(2, '!=')).toEqual([0, 2])
  })

  it('没写完的条件忽略', () => {
    for (const input of ['', '>', '>=', '<', '<=', '>abc']) expect(parseCondition(input), input).toBeUndefined()
  })

  it('多个条件与搜索词同时满足，按给定顺序', () => {
    const tests = [
      { column: 2, test: parseCondition('=done')! },
      { column: 0, test: parseCondition('r')! }
    ]
    expect(filterOrder(data, [3, 2, 1, 0], '', tests)).toEqual([2])
    expect(filterOrder(data, [3, 2, 1, 0], 'e', [tests[0]!])).toEqual([2, 0])
  })

  it('列标识区分同名列', () => {
    expect(new Set(columnKeys(['a', 'a'], 3)).size).toBe(3)
  })
})
