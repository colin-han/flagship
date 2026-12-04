import { describe, expect, it } from 'vitest'
import { assignMasonryColumns, masonryColumnCount } from '../../src/renderer/overview/masonryLogic'

describe('总览瀑布流列数（TK-395）', () => {
  it('每列至少 360px（含间距），至少 1 列', () => {
    expect(masonryColumnCount(0)).toBe(1)
    expect(masonryColumnCount(-5)).toBe(1)
    expect(masonryColumnCount(300)).toBe(1)
    expect(masonryColumnCount(371)).toBe(1) // 两列需要 360 * 2 + 12 = 732
    expect(masonryColumnCount(731)).toBe(1)
    expect(masonryColumnCount(732)).toBe(2)
    expect(masonryColumnCount(1103)).toBe(2)
    expect(masonryColumnCount(1104)).toBe(3) // 三列需要 360 * 3 + 12 * 2 = 1104
  })
})

describe('总览瀑布流分配（TK-395）', () => {
  it('按原顺序依次放进当前最矮的一列（不是先上下后左右）', () => {
    // gap=12：卡1(100) → 列0（底 112）；卡2(50) → 列1（底 62）；卡3(30) → 列1（62 < 112，底 104）；卡4(80) → 列1（104 < 112）
    expect(assignMasonryColumns([100, 50, 30, 80], 2)).toEqual([0, 1, 1, 1])
    expect(assignMasonryColumns([100, 50, 30, 80], 2, 0)).toEqual([0, 1, 1, 1])
  })

  it('同高时取序号小的列；列数为 1 时全部在同一列', () => {
    expect(assignMasonryColumns([10, 10, 10], 2)).toEqual([0, 1, 0])
    expect(assignMasonryColumns([10, 20, 30], 1)).toEqual([0, 0, 0])
  })

  it('未量到的高度按 0 处理，仍按顺序分配；空列表返回空数组', () => {
    expect(assignMasonryColumns([0, 0, 0], 3)).toEqual([0, 1, 2])
    expect(assignMasonryColumns([], 2)).toEqual([])
  })

  it('列数不合法时至少按 1 列分配', () => {
    expect(assignMasonryColumns([5, 5], 0)).toEqual([0, 0])
  })
})
