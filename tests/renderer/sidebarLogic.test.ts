import { describe, expect, it } from 'vitest'
import {
  clampSidebarWidth,
  loadSidebarWidth,
  parseStoredSidebarWidth,
  saveSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_WIDTH_KEY,
  widthFromSidebarPointer
} from '../../src/renderer/sidebarLogic'

describe('左栏宽度', () => {
  it('默认 280，钳制到 220~420，非数字回默认', () => {
    expect(SIDEBAR_DEFAULT_WIDTH).toBe(280)
    expect(clampSidebarWidth(100)).toBe(220)
    expect(clampSidebarWidth(500)).toBe(420)
    expect(clampSidebarWidth(300.4)).toBe(300)
    expect(clampSidebarWidth(Number.NaN)).toBe(280)
  })
  it('读取：缺失 / 空 / 非法回默认，越界被钳制', () => {
    expect(parseStoredSidebarWidth(null)).toBe(280)
    expect(parseStoredSidebarWidth('')).toBe(280)
    expect(parseStoredSidebarWidth('abc')).toBe(280)
    expect(parseStoredSidebarWidth('-5')).toBe(280)
    expect(parseStoredSidebarWidth('350')).toBe(350)
    expect(parseStoredSidebarWidth('9999')).toBe(420)
  })
  it('存取：保存后读回；存储抛错时不崩溃，读取回默认', () => {
    const mem = new Map<string, string>()
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) }
    saveSidebarWidth(storage, 333)
    expect(mem.get(SIDEBAR_WIDTH_KEY)).toBe('333')
    expect(loadSidebarWidth(storage)).toBe(333)
    saveSidebarWidth(storage, 9999)
    expect(loadSidebarWidth(storage)).toBe(420)
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      }
    }
    expect(() => saveSidebarWidth(broken, 300)).not.toThrow()
    expect(loadSidebarWidth(broken)).toBe(280)
  })
  it('拖动：宽度 = 指针 x − 左栏左边界，并钳制', () => {
    expect(widthFromSidebarPointer(350, 0)).toBe(350)
    expect(widthFromSidebarPointer(350, 50)).toBe(300)
    expect(widthFromSidebarPointer(10, 0)).toBe(220)
    expect(widthFromSidebarPointer(900, 0)).toBe(420)
  })
})
