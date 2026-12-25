import { diffSequences, splitLines } from './lineDiff'
import type { ReviewAnchor, ReviewFile, ReviewPlacement } from './types'

/** 按行意见换版本后的定位（docs/requirements/quick-change.md §3「提意见」）。纯函数。 */

const textOf = (f: ReviewFile, side: ReviewAnchor['side']): string | undefined => (side === 'old' ? f.oldText : f.newText)

/** 意见所在的文件在另一版里是哪个：同路径优先，其次同一个原文件（后来又改了名）。 */
const sameFile = (from: ReviewFile, to: readonly ReviewFile[]): ReviewFile | undefined =>
  to.find((f) => f.path === from.path) ?? to.find((f) => f.oldPath !== undefined && (f.oldPath === from.path || f.oldPath === from.oldPath))

/**
 * 意见在另一版里的位置：那几行都没变且仍然连在一起 → 新行号；否则 outdated（针对旧版）。
 * from / to 是写意见的那一版与要看的那一版的全部改动文件。返回里的 path 是文件在要看的那一版里的路径。
 */
export function placeAnchor(anchor: ReviewAnchor, from: readonly ReviewFile[], to: readonly ReviewFile[]): ReviewPlacement {
  const src = from.find((f) => f.path === anchor.path)
  const dst = src && sameFile(src, to)
  const a = src && textOf(src, anchor.side)
  const b = dst && textOf(dst, anchor.side)
  if (!dst || a === undefined || b === undefined) return { path: dst?.path ?? anchor.path, outdated: true }
  let shift = 0
  for (const blk of diffSequences(splitLines(a).lines, splitLines(b).lines)) {
    // 行号换成 0 起：意见覆盖 [start - 1, end)
    if (blk.aEnd <= anchor.start - 1) shift += blk.bEnd - blk.bStart - (blk.aEnd - blk.aStart)
    // 改动落在这几行里，或有新行插进这几行中间
    else if (blk.aStart < anchor.end) return { path: dst.path, outdated: true }
  }
  return { path: dst.path, start: anchor.start + shift, end: anchor.end + shift, outdated: false }
}
