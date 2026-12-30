import { describe, expect, it } from 'vitest'
import { contentVisible, rootHeadAction, type HeadGeometry } from '../../src/renderer/stickyRootHeads'

const band = { visTop: 100, visBottom: 500 }
const at = (contentTop: number, contentBottom: number): HeadGeometry => ({ ...band, contentTop, contentBottom })

describe('根分组标题：内容是否在可视区', () => {
  it('内容全在可视区内：可见', () => {
    expect(contentVisible(at(200, 300))).toBe(true)
  })
  it('只露一条边（不足一行）不算：内容高 200，只露 10px，要求至少一行（20px）', () => {
    expect(contentVisible(at(490, 690))).toBe(false)
    expect(contentVisible(at(-90, 110))).toBe(false)
  })
  it('露出至少一行即算可见', () => {
    expect(contentVisible(at(480, 680))).toBe(true)
  })
  it('内容本身不足一行：全部露出才算可见', () => {
    expect(contentVisible(at(300, 310))).toBe(true)
    expect(contentVisible(at(600, 610))).toBe(false)
  })
})

describe('根分组标题：点击动作', () => {
  it('已折叠 → 展开（不论内容位置）', () => {
    expect(rootHeadAction(false, at(600, 800))).toEqual({ kind: 'expand' })
    expect(rootHeadAction(false, undefined)).toEqual({ kind: 'expand' })
  })
  it('已展开且内容在可视区 → 折叠', () => {
    expect(rootHeadAction(true, at(200, 300))).toEqual({ kind: 'collapse' })
  })
  it('已展开但内容在可视区之下 → 只滚动，第一行贴在顶部标题下方', () => {
    expect(rootHeadAction(true, at(600, 900))).toEqual({ kind: 'scroll', delta: 500 })
  })
  it('已展开但内容在可视区之上 → 只滚动（向上），不折叠', () => {
    expect(rootHeadAction(true, at(-400, -100))).toEqual({ kind: 'scroll', delta: -500 })
  })
  it('没有内容（几何未知）按在可视区处理 → 折叠', () => {
    expect(rootHeadAction(true, undefined)).toEqual({ kind: 'collapse' })
  })
})
