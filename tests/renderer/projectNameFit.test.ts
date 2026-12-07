import { describe, expect, it } from 'vitest'
import { pickFitFontSize, PROJECT_NAME_FONT_SIZES } from '../../src/renderer/projectNameFit'

/** 模拟一个宽度上限：字号越大文字越宽（每 px 字号占 10 宽度单位），超过 maxWidth 即放不下。 */
function fitsIn(maxWidth: number, unitsPerPx = 10): (px: number) => boolean {
  return (px) => px * unitsPerPx <= maxWidth
}

describe('pickFitFontSize', () => {
  it('档位为 15 / 14 / 13 / 12', () => {
    expect([...PROJECT_NAME_FONT_SIZES]).toEqual([15, 14, 13, 12])
  })

  it('短名字放得下默认 15px', () => {
    expect(pickFitFontSize(() => true)).toBe(15)
  })

  it('15px 放不下时逐级缩小到第一个放得下的档位', () => {
    expect(pickFitFontSize(fitsIn(145))).toBe(14)
    expect(pickFitFontSize(fitsIn(135))).toBe(13)
    expect(pickFitFontSize(fitsIn(125))).toBe(12)
  })

  it('最小 12px 仍放不下时返回 12px（之后由省略号截断）', () => {
    expect(pickFitFontSize(() => false)).toBe(12)
  })

  it('只检查到需要的档位为止，不多余地测量更小字号', () => {
    const tried: number[] = []
    const size = pickFitFontSize((px) => {
      tried.push(px)
      return px <= 14
    })
    expect(size).toBe(14)
    expect(tried).toEqual([15, 14])
  })

  it('可以传入自定义档位', () => {
    expect(pickFitFontSize(() => false, [16, 10])).toBe(10)
    expect(pickFitFontSize((px) => px <= 16, [16, 10])).toBe(16)
  })
})
