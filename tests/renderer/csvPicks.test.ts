import { describe, expect, it } from 'vitest'
import { columnValues, CSV_VALUE_LIMIT, filterOrder, parseCondition, pickAll, pickTest, rangeRows, togglePick, valueList, type ColumnTest, type CsvRecord } from '../../src/renderer/csvLogic'

/** CSV 按列过滤的可选值与多选（TK-617）。 */

const rows: CsvRecord[] = [
  ['b', '10', 'x'],
  ['a', '9', 'x'],
  ['b', '', 'y'],
  ['  ', '1,000', 'y'],
  ['c', '9', 'x']
].map((cells, i) => ({ cells, start: i + 2, end: i + 2 }))
const all = rows.map((_, i) => i)
const picks = (column: number, ...values: string[]): ColumnTest => ({ column, test: pickTest(values)! })

describe('可选值统计', () => {
  it('按值数行数；数字列按数值、其他按文本，空值排最后', () => {
    expect(columnValues(rows, all, 0, [])).toEqual([
      { value: 'a', count: 1 },
      { value: 'b', count: 2 },
      { value: 'c', count: 1 },
      { value: '', count: 1 }
    ])
    expect(columnValues(rows, all, 1, []).map((v) => v.value)).toEqual(['9', '10', '1,000', ''])
  })

  it('只数其他列条件和全表搜索留下的行，不受本列自己的条件影响', () => {
    const tests = [picks(0, 'a'), picks(2, 'x')]
    const range = rangeRows(rows, '', tests, 0)
    expect(columnValues(rows, range, 0, []).map((v) => v.value)).toEqual(['a', 'b', 'c'])
    expect(rangeRows(rows, '10', tests, 0)).toEqual([0])
  })

  it('已勾选但范围里没有的值仍列出，行数 0', () => {
    expect(columnValues(rows, [1], 0, ['c', ''])).toEqual([
      { value: 'a', count: 1 },
      { value: 'c', count: 0 },
      { value: '', count: 0 }
    ])
  })
})

describe('多选过滤', () => {
  it('同列是「或」，列之间和输入条件是「且」；没勾选不限制', () => {
    expect(pickTest([])).toBeUndefined()
    expect(filterOrder(rows, all, '', [picks(0, 'a', 'c')])).toEqual([1, 4])
    expect(filterOrder(rows, all, '', [picks(0, 'a', 'b'), picks(2, 'x')])).toEqual([0, 1])
    expect(filterOrder(rows, all, '', [picks(0, 'a', 'b'), { column: 1, test: parseCondition('>9')! }])).toEqual([0])
    expect(filterOrder(rows, all, '', [picks(0, '')])).toEqual([3])
  })
})

describe('面板列表与全选、清空', () => {
  const many = Array.from({ length: 250 }, (_, i) => ({ value: `v${i}`, count: 1 }))

  it('输入条件缩小列表，已勾选的始终列出', () => {
    const values = columnValues(rows, all, 0, ['c'])
    expect(valueList(values, parseCondition('a'), ['c']).shown.map((v) => v.value)).toEqual(['a', 'c'])
  })

  it('最多列出 200 项并给出剩余数；超出部分里已勾选的也列出', () => {
    const list = valueList(many, undefined, ['v240'])
    expect(list.shown).toHaveLength(CSV_VALUE_LIMIT + 1)
    expect(list.rest).toBe(49)
  })

  it('全选勾上全部匹配值（含没渲染的），保留原有勾选；取消勾选', () => {
    expect(pickAll(many, undefined, [])).toHaveLength(250)
    expect(pickAll(many, parseCondition('v24'), ['v1'])).toEqual(['v1', 'v24', ...Array.from({ length: 10 }, (_, i) => `v24${i}`)])
    expect(togglePick(['a', 'b'], 'a')).toEqual(['b'])
    expect(togglePick(['a'], 'b')).toEqual(['a', 'b'])
  })
})
