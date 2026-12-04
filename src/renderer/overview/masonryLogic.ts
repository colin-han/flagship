/**
 * 总览卡片的瀑布流分配（TK-395）：纯函数，便于单测。
 * 列数按宽度决定（每列至少 minColumnWidth，含列间距），至少 1 列。
 */
export function masonryColumnCount(width: number, minColumnWidth = 360, gap = 12): number {
  if (!(width > 0)) return 1
  return Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)))
}

/**
 * 把卡片按原顺序依次放进当前最矮的一列（同高取序号小的列），返回每张卡片所在的列号。
 * heights 为各卡片的高度（未量到的按 0）；列内卡片之间留 gap。
 */
export function assignMasonryColumns(heights: readonly number[], columns: number, gap = 12): number[] {
  const n = Math.max(1, Math.floor(columns))
  const bottoms = new Array<number>(n).fill(0)
  return heights.map((h) => {
    let best = 0
    for (let c = 1; c < n; c++) if (bottoms[c] < bottoms[best]) best = c
    bottoms[best] += (h > 0 ? h : 0) + gap
    return best
  })
}
