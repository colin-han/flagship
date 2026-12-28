import { describe, expect, it } from 'vitest'
import { CSV_ROW_BATCH, csvKindOf, parseCsv, recordIndexOfLine, rowsToShow, type CsvTable } from '../../src/renderer/csvLogic'

const table = (text: string, kind: 'csv' | 'tsv' = 'csv'): CsvTable => {
  const r = parseCsv(text, kind)
  if (!r.ok) throw new Error(r.reason)
  return r
}
const cells = (text: string, kind: 'csv' | 'tsv' = 'csv'): string[][] => table(text, kind).records.map((r) => r.cells)

describe('CSV / TSV 预览解析（TK-605）', () => {
  it('按扩展名识别，不分大小写', () => {
    expect(csvKindOf('a/b.csv')).toBe('csv')
    expect(csvKindOf('a/B.TSV')).toBe('tsv')
    expect(csvKindOf('a/b.txt')).toBeUndefined()
    expect(csvKindOf('csv')).toBeUndefined()
  })

  it('双引号字段：字段内分隔符与 "" 转义', () => {
    expect(cells('a,b\n"x,1","说""好"""\n')).toEqual([['a', 'b'], ['x,1', '说"好"']])
  })

  it('不在字段开头的引号按普通字符', () => {
    expect(cells('a,5" 屏\n')).toEqual([['a', '5" 屏']])
  })

  it('字段内换行：记录带源文件起止行号', () => {
    const r = table('a,b\n"1\n2",x\ny,z\n').records
    expect(r.map((x) => [x.start, x.end])).toEqual([[1, 1], [2, 3], [4, 4]])
    expect(r[1]?.cells).toEqual(['1\n2', 'x'])
  })

  it('CRLF、BOM 与末尾空行', () => {
    expect(cells('\uFEFFa,b\r\n1,2\r\n\r\n\r\n')).toEqual([['a', 'b'], ['1', '2']])
    expect(cells('a,b\n1,"x\r\ny"')).toEqual([['a', 'b'], ['1', 'x\ny']])
  })

  it('中间的空行保留，末尾的空字段不丢', () => {
    expect(cells('a,b\n\n1,\n')).toEqual([['a', 'b'], [''], ['1', '']])
    expect(cells('a\n""\n')).toEqual([['a'], ['']])
  })

  it('.csv 按第一条记录判断逗号 / 分号 / 制表符，判断不出用逗号', () => {
    expect(table('a;b;c\n1,5;2;3').delimiter).toBe(';')
    expect(table('a\tb\n1\t2').delimiter).toBe('\t')
    expect(table('"x;y;z",b\n').delimiter).toBe(',')
    expect(table('a;b,c\n').delimiter).toBe(',')
    expect(cells('single\n')).toEqual([['single']])
  })

  it('.tsv 固定用制表符', () => {
    expect(cells('a,b\tc\n', 'tsv')).toEqual([['a,b', 'c']])
  })

  it('各行列数不一致：原样保留，columns 取最大值', () => {
    const t = table('a,b\n1\n1,2,3\n')
    expect(t.columns).toBe(3)
    expect(t.records.map((r) => r.cells.length)).toEqual([2, 1, 3])
  })

  it('空文件没有记录', () => {
    expect(table('').records).toEqual([])
    expect(table('\n\n')).toMatchObject({ records: [], columns: 0 })
  })

  it('引号未闭合、闭合引号后还有内容：返回原因，不抛错', () => {
    expect(parseCsv('a,b\n1,"没有结束\n2,3\n', 'csv')).toEqual({ ok: false, reason: '第 2 行的引号没有闭合' })
    expect(parseCsv('a,b\n"x"y,1\n', 'csv')).toEqual({ ok: false, reason: '第 2 行的闭合引号后面还有内容' })
  })
})

describe('行号定位与分批显示（TK-605）', () => {
  const t = table(`h\n"a\nb"\n${Array.from({ length: CSV_ROW_BATCH * 2 }, (_, i) => `r${i}`).join('\n')}\n`)

  it('按行号找到包含它的记录；超出范围为 -1', () => {
    expect(recordIndexOfLine(t.records, 1)).toBe(0)
    expect(recordIndexOfLine(t.records, 3)).toBe(1)
    expect(recordIndexOfLine(t.records, 4)).toBe(2)
    expect(recordIndexOfLine(t.records, 999_999)).toBe(-1)
  })

  it('默认显示一批；目标记录在后面的批次时多显示到包含它', () => {
    expect(rowsToShow(-1)).toBe(CSV_ROW_BATCH)
    expect(rowsToShow(CSV_ROW_BATCH)).toBe(CSV_ROW_BATCH) // 记录下标含表头：第 1000 条数据
    expect(rowsToShow(CSV_ROW_BATCH + 1)).toBe(CSV_ROW_BATCH * 2)
  })
})
