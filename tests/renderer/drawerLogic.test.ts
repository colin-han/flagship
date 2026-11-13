import { describe, expect, it } from 'vitest'
import {
  clampDrawerWidth,
  DRAWER_DEFAULT_WIDTH,
  parseStoredWidth,
  shouldCloseOnOutsideMouseDown,
  widthFromPointer
} from '../../src/renderer/drawerLogic'

describe('clampDrawerWidth', () => {
  it('在范围内原样返回', () => {
    expect(clampDrawerWidth(500, 1400)).toBe(500)
  })
  it('不小于 320', () => {
    expect(clampDrawerWidth(100, 1400)).toBe(320)
  })
  it('不大于窗口宽度的 80%，窗口缩小时收紧', () => {
    expect(clampDrawerWidth(2000, 1000)).toBe(800)
    expect(clampDrawerWidth(700, 800)).toBe(640)
  })
  it('窗口极窄时以最小值为准', () => {
    expect(clampDrawerWidth(480, 300)).toBe(320)
  })
  it('非法值回落到默认宽度（受上限约束）', () => {
    expect(clampDrawerWidth(Number.NaN, 1400)).toBe(DRAWER_DEFAULT_WIDTH)
    expect(clampDrawerWidth(Number.NaN, 500)).toBe(400)
  })
})

describe('widthFromPointer', () => {
  it('鼠标越靠左越宽', () => {
    expect(widthFromPointer(900, 1400, 1400)).toBe(500)
    expect(widthFromPointer(100, 1400, 1400)).toBe(1120)
  })
})

describe('parseStoredWidth', () => {
  it('解析合法值，忽略非法值', () => {
    expect(parseStoredWidth('520')).toBe(520)
    expect(parseStoredWidth(null)).toBeNull()
    expect(parseStoredWidth('abc')).toBeNull()
    expect(parseStoredWidth('0')).toBeNull()
  })
})

describe('shouldCloseOnOutsideMouseDown', () => {
  const target = (hit: boolean): { closest(s: string): unknown } => ({ closest: () => (hit ? {} : null) })
  it('普通外部区域收起', () => {
    expect(shouldCloseOnOutsideMouseDown(target(false), false)).toBe(true)
  })
  it('面板内或切换入口（命中例外选择器）不收起', () => {
    expect(shouldCloseOnOutsideMouseDown(target(true), false)).toBe(false)
  })
  it('拖拽调整宽度期间不收起', () => {
    expect(shouldCloseOnOutsideMouseDown(target(false), true)).toBe(false)
  })
  it('无目标不收起', () => {
    expect(shouldCloseOnOutsideMouseDown(null, false)).toBe(false)
  })
})
