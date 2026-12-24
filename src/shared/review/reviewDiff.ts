import { diffTexts, inlineDiff, splitLines, type InlineDiff, type Range } from './lineDiff'
import type { ReviewFile, ReviewFileInfo, ReviewGroup } from './types'

/** 「审查」讨论的分组、显示行、折叠与两版之间的差异（docs/requirements/quick-change.md §3 / §4）。纯函数。 */

/** 单元测试文件的常见写法（glob，相对仓库根目录；`**` 匹配任意多层目录，含零层）。 */
export const DEFAULT_TEST_PATTERNS: readonly string[] = ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.py', '**/__tests__/**', '**/tests/**', '**/src/test/**']

export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?'
      i += 2
    } else if (glob.startsWith('**', i)) {
      re += '.*'
      i += 1
    } else if (glob[i] === '*') re += '[^/]*'
    else re += (glob[i] as string).replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

export const groupOfPath = (path: string, patterns: readonly string[] = DEFAULT_TEST_PATTERNS): ReviewGroup => (patterns.some((p) => globToRegExp(p).test(path)) ? 'test' : 'code')

/** 功能代码在前、单元测试在后；没有文件的组不出现。 */
export function groupFiles<F extends ReviewFileInfo>(files: readonly F[]): Array<{ group: ReviewGroup; files: F[]; added: number; removed: number }> {
  return (['code', 'test'] as const).flatMap((group) => {
    const list = files.filter((f) => f.group === group)
    return list.length === 0 ? [] : [{ group, files: list, added: list.reduce((s, f) => s + f.added, 0), removed: list.reduce((s, f) => s + f.removed, 0) }]
  })
}

export interface DiffLine {
  type: 'same' | 'del' | 'add'
  /** 行号从 1 起；这一侧没有时缺省 */
  oldNo?: number
  newNo?: number
  text: string
  /** 行内改动的字词 */
  marks?: Range[]
  /** 这一行后面没有换行符 */
  noEol?: boolean
}

export type DiffSegment =
  | { kind: 'same'; lines: DiffLine[] }
  /** pairs：第 i 条删除行与第 j 条新增行是同一行的前后（左右对比时对齐，并显示行内改动） */
  | { kind: 'change'; dels: DiffLine[]; adds: DiffLine[]; pairs: Array<readonly [number, number]> }

export function buildSegments(oldText: string | undefined, newText: string | undefined): DiffSegment[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  const eol = (t: { lines: string[]; noEol: boolean }, i: number): Pick<DiffLine, 'noEol'> => (t.noEol && i === t.lines.length - 1 ? { noEol: true } : {})
  const out: DiffSegment[] = []
  const same = (from: number, to: number, shift: number): void => {
    if (to > from) out.push({ kind: 'same', lines: Array.from({ length: to - from }, (_, i) => ({ type: 'same', oldNo: from + i + 1, newNo: from + i + shift + 1, text: a.lines[from + i] as string, ...eol(a, from + i) })) })
  }
  let x = 0
  let y = 0
  for (const blk of diffTexts(a, b)) {
    same(x, blk.aStart, y - x)
    const dels = a.lines.slice(blk.aStart, blk.aEnd).map((text, i): DiffLine => ({ type: 'del', oldNo: blk.aStart + i + 1, text, ...eol(a, blk.aStart + i) }))
    const adds = b.lines.slice(blk.bStart, blk.bEnd).map((text, i): DiffLine => ({ type: 'add', newNo: blk.bStart + i + 1, text, ...eol(b, blk.bStart + i) }))
    out.push({ kind: 'change', dels, adds, pairs: pairLines(dels, adds) })
    x = blk.aEnd
    y = blk.bEnd
  }
  same(x, a.lines.length, y - x)
  return out
}

/** 相似度低于它的两行不算同一行的前后（整行都换了，行内加深没有意义）。 */
const MIN_SIMILARITY = 0.4
/** 超过这个规模就按顺序配对，不找最佳配对。 */
const MAX_PAIR_CELLS = 900

/** 删除行与新增行按顺序不交叉地配对，使相似度总和最大；同时把行内改动写进 marks。 */
function pairLines(dels: DiffLine[], adds: DiffLine[]): Array<readonly [number, number]> {
  const n = dels.length
  const m = adds.length
  if (n === 0 || m === 0) return []
  const pairs: Array<readonly [number, number, InlineDiff]> = []
  const diffOf = (i: number, j: number): InlineDiff | undefined => {
    const d = inlineDiff((dels[i] as DiffLine).text, (adds[j] as DiffLine).text)
    return d && d.similarity >= MIN_SIMILARITY ? d : undefined
  }
  if (n * m > MAX_PAIR_CELLS) {
    for (let i = 0; i < Math.min(n, m); i++) {
      const d = diffOf(i, i)
      if (d) pairs.push([i, i, d])
    }
  } else {
    const cell = dels.map((_, i) => adds.map((__, j) => diffOf(i, j)))
    const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1))
    const at = (i: number, j: number): number => (best[i] as Float64Array)[j] as number
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) {
        const d = cell[i]?.[j]
        ;(best[i] as Float64Array)[j] = Math.max(at(i + 1, j), at(i, j + 1), d ? d.similarity + at(i + 1, j + 1) : 0)
      }
    for (let i = 0, j = 0; i < n && j < m; ) {
      const d = cell[i]?.[j]
      if (d && at(i, j) === d.similarity + at(i + 1, j + 1)) pairs.push([i++, j++, d])
      else if (at(i, j) === at(i + 1, j)) i++
      else j++
    }
  }
  for (const [i, j, d] of pairs) {
    if (d.old.length > 0) (dels[i] as DiffLine).marks = d.old
    if (d.new.length > 0) (adds[j] as DiffLine).marks = d.new
  }
  return pairs.map(([i, j]) => [i, j] as const)
}

/** 左右对比的一行；某一侧没有内容时缺省。 */
export interface SplitRow {
  left?: DiffLine
  right?: DiffLine
}

export function splitRowsOf(seg: DiffSegment): SplitRow[] {
  if (seg.kind === 'same') return seg.lines.map((l) => ({ left: l, right: l }))
  const rows: SplitRow[] = []
  let i = 0
  let j = 0
  for (const [pi, pj] of [...seg.pairs, [seg.dels.length, seg.adds.length] as const]) {
    while (i < pi || j < pj) {
      rows.push({ ...(i < pi ? { left: seg.dels[i] } : {}), ...(j < pj ? { right: seg.adds[j] } : {}) })
      if (i < pi) i++
      if (j < pj) j++
    }
    if (pi < seg.dels.length && pj < seg.adds.length) rows.push({ left: seg.dels[i++], right: seg.adds[j++] })
  }
  return rows
}

/** 改动前后各留几行未改动的内容。 */
export const CONTEXT_LINES = 3
/** 收起的行数至少这么多，否则直接显示。 */
const MIN_FOLD = 4

export type FoldPart = { hidden: false; lines: DiffLine[] } | { hidden: true; lines: DiffLine[]; key: string }

/**
 * 未改动的长段落收起：紧挨改动的一侧保留 CONTEXT_LINES 行；keep 返回 true 的行（上面有意见）始终显示。
 * key 用段首的行号，展开状态据此记住。
 */
export function foldSame(lines: DiffLine[], edge: { first: boolean; last: boolean }, keep: (l: DiffLine) => boolean): FoldPart[] {
  const shown = lines.map((l, i) => (!edge.first && i < CONTEXT_LINES) || (!edge.last && i >= lines.length - CONTEXT_LINES) || keep(l))
  const parts: FoldPart[] = []
  for (let i = 0; i < lines.length; ) {
    let j = i
    while (j < lines.length && shown[j] === shown[i]) j++
    const run = lines.slice(i, j)
    if (!shown[i] && run.length >= MIN_FOLD) parts.push({ hidden: true, lines: run, key: `${(run[0] as DiffLine).oldNo}` })
    else {
      const last = parts[parts.length - 1]
      if (last && !last.hidden) last.lines.push(...run)
      else parts.push({ hidden: false, lines: run })
    }
    i = j
  }
  return parts
}

/** 「相对上一版改了什么」：prev、cur 是两版各自相对分叉点的改动文件。 */
export function filesSincePrevious(prev: readonly ReviewFile[], cur: readonly ReviewFile[], count: (oldText: string | undefined, newText: string | undefined) => { added: number; removed: number }): ReviewFile[] {
  const prevByPath = new Map(prev.map((f) => [f.path, f]))
  const curPaths = new Set(cur.map((f) => f.path))
  const out: ReviewFile[] = []
  const between = (base: ReviewFile, from: Partial<Pick<ReviewFile, 'oldText' | 'oldImage' | 'oldId'>>, to: Partial<Pick<ReviewFile, 'newText' | 'newImage' | 'newId'>>): void => {
    if (from.oldId === to.newId) return
    const { path, group, kind, note } = base
    const f: ReviewFile = { path, group, kind, ...from, ...to, change: from.oldId === undefined ? 'added' : to.newId === undefined ? 'deleted' : 'modified', added: 0, removed: 0, ...(kind === 'large' && note ? { note } : {}) }
    out.push(kind === 'text' || f.oldText !== undefined || f.newText !== undefined ? { ...f, ...count(f.oldText, f.newText) } : f)
  }
  /** 两侧种类不同（如文本变成二进制）时按信息少的那种显示 */
  const rank = { binary: 0, large: 1, image: 2, text: 3 } as const
  for (const c of cur) {
    const p = prevByPath.get(c.path)
    if (!p) out.push(c) // 上一版没动过这个文件：上一版里它就是分叉点的内容
    else between(rank[p.kind] < rank[c.kind] ? { ...c, kind: p.kind, note: p.note } : c, { oldText: p.newText, oldImage: p.newImage, oldId: p.newId }, { newText: c.newText, newImage: c.newImage, newId: c.newId })
  }
  // 上一版改过、这一版已经不在改动里：改回去了
  for (const p of prev) if (!curPaths.has(p.path)) between(p, { oldText: p.newText, oldImage: p.newImage, oldId: p.newId }, { newText: p.oldText, newImage: p.oldImage, newId: p.oldId })
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
