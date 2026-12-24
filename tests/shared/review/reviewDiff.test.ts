import { describe, expect, it } from 'vitest'
import { placeAnchor } from '../../../src/shared/review/anchors'
import { countChanges, diffSequences, inlineDiff } from '../../../src/shared/review/lineDiff'
import { buildSegments, filesSincePrevious, foldSame, groupFiles, groupOfPath, splitRowsOf, type DiffLine, type DiffSegment } from '../../../src/shared/review/reviewDiff'
import type { ReviewAnchor, ReviewFile } from '../../../src/shared/review/types'

const file = (path: string, oldText: string | undefined, newText: string | undefined, extra: Partial<ReviewFile> = {}): ReviewFile => ({
  path,
  change: oldText === undefined ? 'added' : newText === undefined ? 'deleted' : 'modified',
  group: groupOfPath(path),
  kind: 'text',
  ...(oldText !== undefined ? { oldText, oldId: `old:${oldText}` } : {}),
  ...(newText !== undefined ? { newText, newId: `old:${newText}` } : {}),
  ...countChanges(oldText, newText),
  ...extra
})

/** 用改动块把 a 还原成 b：验证算法本身，不依赖具体的对齐方式。 */
const apply = (a: string[], b: string[]): string[] => {
  const out: string[] = []
  let x = 0
  for (const k of diffSequences(a, b)) {
    out.push(...a.slice(x, k.aStart), ...b.slice(k.bStart, k.bEnd))
    x = k.aEnd
  }
  return [...out, ...a.slice(x)]
}

describe('行级差异', () => {
  it('任意两段都能由改动块还原，且编辑数等于最短编辑距离', () => {
    // 固定种子的伪随机序列，结果可复现
    let seed = 7
    const next = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const lcs = (a: string[], b: string[]): number => {
      const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!)
      return t[0]![0]!
    }
    for (let round = 0; round < 300; round++) {
      const a = Array.from({ length: next(12) }, () => 'abcd'[next(4)] as string)
      const b = Array.from({ length: next(12) }, () => 'abcd'[next(4)] as string)
      expect(apply(a, b)).toEqual(b)
      const edits = diffSequences(a, b).reduce((s, k) => s + k.aEnd - k.aStart + k.bEnd - k.bStart, 0)
      expect(edits).toBe(a.length + b.length - 2 * lcs(a, b))
    }
  })
  it('新增一整个函数时整段连在一起，不从上一个函数的右括号开始', () => {
    const a = ['f() {', '}', '', 'g() {', '}']
    const b = ['f() {', '}', '', 'h() {', '}', '', 'g() {', '}']
    expect(diffSequences(a, b)).toEqual([{ aStart: 3, aEnd: 3, bStart: 3, bEnd: 6 }])
  })
  it('两份毫不相干的大文件按整段替换，不会卡住', () => {
    const a = Array.from({ length: 6000 }, (_, i) => `a${i}`)
    const b = Array.from({ length: 6000 }, (_, i) => `b${i}`)
    expect(diffSequences(a, b)).toEqual([{ aStart: 0, aEnd: 6000, bStart: 0, bEnd: 6000 }])
  })
  it('只差末尾换行符也算改动，并标出来', () => {
    expect(countChanges('a\nb', 'a\nb\n')).toEqual({ added: 1, removed: 1 })
    const change = buildSegments('a\nb', 'a\nb\n')[1] as Extract<DiffSegment, { kind: 'change' }>
    expect(change.dels[0]?.noEol).toBe(true)
    expect(change.adds[0]?.noEol).toBeUndefined()
  })
  it('新文件、删除文件、空文件', () => {
    expect(countChanges(undefined, 'a\nb\n')).toEqual({ added: 2, removed: 0 })
    expect(countChanges('a\n', undefined)).toEqual({ added: 0, removed: 1 })
    expect(buildSegments('', '')).toEqual([])
  })
})

describe('行内差异', () => {
  const marked = (text: string, ranges: ReadonlyArray<readonly [number, number]>): string[] => ranges.map(([s, e]) => text.slice(s, e))
  it('只标出变化的字词；汉字逐字比较', () => {
    const d = inlineDiff("return '没有项目'", "return '暂无项目'")
    expect(marked("return '没有项目'", d?.old ?? [])).toEqual(['没有'])
    expect(marked("return '暂无项目'", d?.new ?? [])).toEqual(['暂无'])
  })
  it('一行变两行时，与更像的那一行配对；完全不同的行不做行内高亮', () => {
    const seg = buildSegments('return `${n} 项`\n', "if (n === 0) return '没有'\nreturn `共 ${n} 项`\n")[0] as Extract<DiffSegment, { kind: 'change' }>
    expect(seg.pairs).toEqual([[0, 1]])
    expect(seg.adds[0]?.marks).toBeUndefined()
    expect(marked('return `共 ${n} 项`', seg.adds[1]?.marks ?? [])).toEqual(['共 '])
    const other = buildSegments('alpha beta\n', '{ x: 1 }\n')[0] as Extract<DiffSegment, { kind: 'change' }>
    expect(other.pairs).toEqual([])
  })
  it('左右对比：配对的行对齐，其余各占一边', () => {
    const seg = buildSegments('return `${n} 项`\n', "if (n === 0) return '没有'\nreturn `共 ${n} 项`\n")[0] as DiffSegment
    expect(splitRowsOf(seg).map((r) => [r.left?.oldNo, r.right?.newNo])).toEqual([
      [undefined, 1],
      [1, 2]
    ])
  })
})

describe('分组与折叠', () => {
  it('按路径认出单元测试，其余（含文档、配置）都是功能代码', () => {
    for (const p of ['src/a.test.ts', 'a.spec.js', 'pkg/__tests__/x.ts', 'tests/helpers/y.ts', 'app/src/test/java/A.java', 'pkg/x_test.go', 'test_a.py']) expect(groupOfPath(p), p).toBe('test')
    for (const p of ['src/latest.ts', 'docs/tests.md', 'src/contest/a.ts', 'package.json', 'src/testing.ts']) expect(groupOfPath(p), p).toBe('code')
    expect(groupOfPath('checks/a.ts', ['checks/**'])).toBe('test')
  })
  it('功能代码在前，各自统计；没有改测试时没有第二组', () => {
    const t = file('tests/a.test.ts', undefined, 'x\ny\n')
    const c = file('src/a.ts', 'a\n', 'b\n')
    expect(groupFiles([t, c]).map((g) => [g.group, g.files.length, g.added, g.removed])).toEqual([
      ['code', 1, 1, 1],
      ['test', 1, 2, 0]
    ])
    expect(groupFiles([c]).map((g) => g.group)).toEqual(['code'])
  })
  it('未改动的长段落收起，靠近改动的 3 行与有意见的行保留', () => {
    const lines = Array.from({ length: 20 }, (_, i): DiffLine => ({ type: 'same', oldNo: i + 1, newNo: i + 1, text: `${i}` }))
    const shape = (edge: { first: boolean; last: boolean }, keep: (l: DiffLine) => boolean = () => false): Array<[boolean, number]> => foldSame(lines, edge, keep).map((p) => [p.hidden, p.lines.length])
    expect(shape({ first: false, last: false })).toEqual([[false, 3], [true, 14], [false, 3]])
    expect(shape({ first: true, last: false })).toEqual([[true, 17], [false, 3]])
    expect(shape({ first: true, last: false }, (l) => l.oldNo === 10)).toEqual([[true, 9], [false, 1], [true, 7], [false, 3]])
    expect(foldSame(lines.slice(0, 9), { first: false, last: false }, () => false)).toHaveLength(1)
  })
})

describe('相对上一版', () => {
  it('只列两版之间有变化的文件；改回去的文件也列出来', () => {
    const v1 = [file('src/a.ts', 'a\n', 'b\n'), file('src/same.ts', '1\n', '2\n'), file('src/back.ts', 'x\n', 'y\n')]
    const v2 = [file('src/a.ts', 'a\n', 'c\n'), file('src/same.ts', '1\n', '2\n'), file('src/new.ts', undefined, 'n\n')]
    expect(filesSincePrevious(v1, v2, countChanges).map((f) => [f.path, f.change, f.oldText, f.newText])).toEqual([
      ['src/a.ts', 'modified', 'b\n', 'c\n'],
      ['src/back.ts', 'modified', 'y\n', 'x\n'],
      ['src/new.ts', 'added', undefined, 'n\n']
    ])
  })
})

describe('意见换版本后的定位', () => {
  const anchor = (start: number, end: number, side: 'old' | 'new' = 'new'): ReviewAnchor => ({ version: 1, path: 'src/a.ts', side, start, end, code: [] })
  const v1 = [file('src/a.ts', '1\n2\n3\n4\n5\n', '1\n2\nx\n4\n5\n')]
  const at = (a: ReviewAnchor, text: string | undefined): unknown => placeAnchor(a, v1, [file('src/a.ts', '1\n2\n3\n4\n5\n', text)])
  it('那几行没变：跟着上面增删的行移动', () => {
    expect(at(anchor(3, 4), 'n1\nn2\n1\n2\nx\n4\n5\n')).toMatchObject({ start: 5, end: 6, outdated: false })
    expect(at(anchor(4, 5), '2\nx\n4\n5\n')).toMatchObject({ start: 3, end: 4, outdated: false })
    expect(at(anchor(1, 2), '1\n2\nx\n4\nchanged\n')).toMatchObject({ start: 1, end: 2, outdated: false })
  })
  it('那几行变了、中间插进新行、文件没了：针对旧版', () => {
    expect(at(anchor(3, 3), '1\n2\ny\n4\n5\n')).toMatchObject({ outdated: true })
    expect(at(anchor(3, 4), '1\n2\nx\nnew\n4\n5\n')).toMatchObject({ outdated: true })
    expect(at(anchor(3, 3), undefined)).toMatchObject({ outdated: true })
    expect(placeAnchor(anchor(3, 3), v1, [])).toMatchObject({ path: 'src/a.ts', outdated: true })
  })
  it('紧挨着上方或下方插入新行不影响', () => {
    expect(at(anchor(3, 3), '1\n2\nup\nx\ndown\n4\n5\n')).toMatchObject({ start: 4, end: 4, outdated: false })
  })
  it('改动前那一侧按旧内容定位；文件后来改了名也找得到', () => {
    expect(at(anchor(3, 3, 'old'), '1\n2\nzzz\n4\n5\n')).toMatchObject({ start: 3, end: 3, outdated: false })
    const renamed = [file('src/b.ts', '1\n2\n3\n4\n5\n', 'top\n1\n2\nx\n4\n5\n', { change: 'renamed', oldPath: 'src/a.ts' })]
    expect(placeAnchor(anchor(3, 3), v1, renamed)).toEqual({ path: 'src/b.ts', start: 4, end: 4, outdated: false })
  })
})
