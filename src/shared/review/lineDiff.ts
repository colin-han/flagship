/**
 * 「审查」讨论的行级 / 行内差异（docs/requirements/quick-change.md §3）。
 * 显示、增删行数、意见换版本后的定位都用同一套算法，看到的和算出来的始终一致。纯函数。
 */

/** 一处改动：a 的 [aStart, aEnd) 被替换成 b 的 [bStart, bEnd)（0 起，左闭右开）；两段不会同时为空。 */
export interface DiffBlock {
  aStart: number
  aEnd: number
  bStart: number
  bEnd: number
}

/** 编辑距离上限：超过就把中间整段当作一处替换（避免两份毫不相干的大文件把界面卡住）。 */
const MAX_EDITS = 2000

/** Myers 差异：返回按位置升序的改动块。 */
export function diffSequences(a: readonly string[], b: readonly string[]): DiffBlock[] {
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const n = a.length - pre - suf
  const m = b.length - pre - suf
  if (n === 0 && m === 0) return []
  const whole: DiffBlock = { aStart: pre, aEnd: pre + n, bStart: pre, bEnd: pre + m }
  if (n === 0 || m === 0) return slideDown([whole], a, b)
  const matches = myersMatches(a.slice(pre, pre + n), b.slice(pre, pre + m))
  if (matches === undefined) return [whole]
  const blocks: DiffBlock[] = []
  let x = 0
  let y = 0
  for (const [mx, my] of [...matches, [n, m] as const]) {
    if (mx > x || my > y) blocks.push({ aStart: pre + x, aEnd: pre + mx, bStart: pre + y, bEnd: pre + my })
    x = mx + 1
    y = my + 1
  }
  return slideDown(blocks, a, b)
}

/** 相同元素的配对（升序）；编辑距离超过上限返回 undefined。 */
function myersMatches(a: readonly string[], b: readonly string[]): Array<readonly [number, number]> | undefined {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, MAX_EDITS)
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)) // 本轮开始前的状态，下标 0 对应 k = -d-1
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v[off + k - 1] as number) < (v[off + k + 1] as number)) ? (v[off + k + 1] as number) : (v[off + k - 1] as number) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) return backtrack(trace, n, m)
    }
  }
  return undefined
}

function backtrack(trace: readonly Int32Array[], n: number, m: number): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d] as Int32Array
    const at = (k: number): number => v[k + d + 1] as number
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = d === 0 ? 0 : at(prevK)
    const prevY = d === 0 ? 0 : prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      out.push([x, y])
    }
    x = prevX
    y = prevY
  }
  return out.reverse()
}

/** 纯新增 / 纯删除的块有多个等价位置时尽量往下放（与 git 的习惯一致：新增一个函数时，整个函数连在一起）。 */
function slideDown(blocks: DiffBlock[], a: readonly string[], b: readonly string[]): DiffBlock[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const blk = blocks[i] as DiffBlock
    const next = blocks[i + 1]
    const added = blk.aStart === blk.aEnd
    if (!added && blk.bStart !== blk.bEnd) continue
    const seq = added ? b : a
    const limit = next ? (added ? next.bStart : next.aStart) : seq.length
    let s = added ? blk.bStart : blk.aStart
    let e = added ? blk.bEnd : blk.aEnd
    let shift = 0
    // 留一行间隔：不与下一处改动粘在一起
    while (e < limit - (next ? 1 : 0) && seq[s] === seq[e]) {
      s++
      e++
      shift++
    }
    blk.aStart += shift
    blk.aEnd += shift
    blk.bStart += shift
    blk.bEnd += shift
  }
  return blocks
}

export interface TextLines {
  lines: string[]
  /** 最后一行后面没有换行符 */
  noEol: boolean
}

/** 按 `\n` 拆行（`\r` 保留在行里）；末尾的换行符不产生空行。undefined（文件不存在）与空文件都是 0 行。 */
export function splitLines(text: string | undefined): TextLines {
  if (text === undefined || text === '') return { lines: [], noEol: false }
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') {
    lines.pop()
    return { lines, noEol: false }
  }
  return { lines, noEol: true }
}

/** 比较用的键：末尾缺换行符的那一行与有换行符的同一行算不同。 */
const keysOf = (t: TextLines): readonly string[] => (t.noEol ? t.lines.map((l, i) => (i === t.lines.length - 1 ? `${l}\u0000` : l)) : t.lines)

export const diffTexts = (a: TextLines, b: TextLines): DiffBlock[] => diffSequences(keysOf(a), keysOf(b))

/** 增删行数。 */
export function countChanges(oldText: string | undefined, newText: string | undefined): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const b of diffTexts(splitLines(oldText), splitLines(newText))) {
    removed += b.aEnd - b.aStart
    added += b.bEnd - b.bStart
  }
  return { added, removed }
}

/** 行内改动的字符区间 [start, end)。 */
export type Range = readonly [number, number]

export interface InlineDiff {
  old: Range[]
  new: Range[]
  /** 两行的相似度 0–1（按未改动的非空白字符算） */
  similarity: number
}

/** 词：汉字逐字、其余字母数字连成一词、空白连成一段、标点逐个。 */
const WORD_RE = /\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+|\s+|[^\p{L}\p{N}_\s]/gu
const MAX_INLINE_CHARS = 1000

const weight = (words: readonly string[]): number => words.reduce((s, w) => s + w.replace(/\s/g, '').length, 0)

export function inlineDiff(oldLine: string, newLine: string): InlineDiff | undefined {
  if (oldLine.length > MAX_INLINE_CHARS || newLine.length > MAX_INLINE_CHARS) return undefined
  const a = oldLine.match(WORD_RE) ?? []
  const b = newLine.match(WORD_RE) ?? []
  const blocks = diffSequences(a, b)
  const total = Math.max(weight(a), weight(b))
  const kept = weight(a) - blocks.reduce((s, k) => s + weight(a.slice(k.aStart, k.aEnd)), 0)
  const ranges = (words: readonly string[], pick: (k: DiffBlock) => Range): Range[] => {
    const at: number[] = [0]
    for (const w of words) at.push((at[at.length - 1] as number) + w.length)
    return blocks.map(pick).flatMap(([s, e]) => (e > s ? [[at[s] as number, at[e] as number] as const] : []))
  }
  return { old: ranges(a, (k) => [k.aStart, k.aEnd]), new: ranges(b, (k) => [k.bStart, k.bEnd]), similarity: total === 0 ? 1 : kept / total }
}
