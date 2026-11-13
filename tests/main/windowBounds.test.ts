import { describe, expect, it } from 'vitest'
import { fitBounds, type DisplayInfo } from '../../src/main/windowBounds'

const main: DisplayInfo = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
const side: DisplayInfo = { id: 2, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }
const rec = (x: number, y: number, width = 1000, height = 700, displayId = 1) => ({ bounds: { x, y, width, height }, displayId })

describe('fitBounds', () => {
  it('位置仍在显示器内：原样保留', () => {
    expect(fitBounds(rec(100, 80), [main], main)).toEqual({ x: 100, y: 80, width: 1000, height: 700 })
  })

  it('在第二块显示器上的窗口：显示器还在则保留', () => {
    expect(fitBounds(rec(1600, 100, 1200, 800, 2), [main, side], main)).toEqual({ x: 1600, y: 100, width: 1200, height: 800 })
  })

  it('显示器已不存在（窗口完全在屏幕外）：回落到主屏居中', () => {
    expect(fitBounds(rec(1600, 100, 1000, 700, 2), [main], main)).toEqual({ x: 220, y: 113, width: 1000, height: 700 })
  })

  it('位置整体在屏幕外（如负坐标）：回落到主屏居中', () => {
    expect(fitBounds(rec(-5000, -5000), [main], main)).toEqual({ x: 220, y: 113, width: 1000, height: 700 })
  })

  it('标题栏已经拖出屏幕、抓不到的窗口：回落居中', () => {
    expect(fitBounds(rec(100, 2000), [main], main)).toEqual({ x: 220, y: 113, width: 1000, height: 700 })
  })

  it('比显示器还大的窗口：收进可用区域（回落时也不超过主屏）', () => {
    expect(fitBounds(rec(0, 25, 3000, 2000), [main], main)).toEqual({ x: 0, y: 25, width: 1440, height: 875 })
    expect(fitBounds(rec(9000, 9000, 3000, 2000), [main], main)).toEqual({ x: 0, y: 25, width: 1440, height: 875 })
  })

  it('主屏居中后的窗口一定在主屏可用区域内', () => {
    const b = fitBounds(rec(-100000, 50000, 1280, 800), [main], main)
    expect(b.x).toBeGreaterThanOrEqual(0)
    expect(b.y).toBeGreaterThanOrEqual(25)
    expect(b.x + b.width).toBeLessThanOrEqual(1440)
    expect(b.y + b.height).toBeLessThanOrEqual(900)
  })
})
