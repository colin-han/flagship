import { describe, expect, it } from 'vitest'
import {
  clampSidebarWidth,
  loadSidebarWidth,
  parseStoredSidebarWidth,
  visibleToolbarCount,
  projectSwitchHintKeys,
  projectSwitchTitle,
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

describe('项目名处的快捷键提示（TK-222）', () => {
  const numbers = new Map([['alpha', 1], ['beta', 2]])
  it('mac 上当前项目有编号 → ⌃n；换项目换编号', () => {
    expect(projectSwitchHintKeys(numbers, 'alpha', true)).toBe('⌃1')
    expect(projectSwitchHintKeys(numbers, 'beta', true)).toBe('⌃2')
  })
  it('当前项目没有编号（未启动）/ 没有当前项目 / 非 mac → 不显示', () => {
    expect(projectSwitchHintKeys(numbers, 'gamma', true)).toBeUndefined()
    expect(projectSwitchHintKeys(numbers, null, true)).toBeUndefined()
    expect(projectSwitchHintKeys(numbers, 'alpha', false)).toBeUndefined()
  })
  it('悬停说明：mac 带 ⌃1~9，其他平台只有“切换项目”', () => {
    expect(projectSwitchTitle(true)).toContain('⌃1~9')
    expect(projectSwitchTitle(false)).toBe('切换项目')
  })
})

describe('visibleToolbarCount（TK-465）', () => {
  const base = { count: 4, item: 28, gap: 4, fixed: 90, more: 28 }
  it('宽度足够：全部显示、不需要「⋯」', () => {
    // 4*28 + 90 + 4*4 = 218
    expect(visibleToolbarCount({ ...base, container: 218 })).toBe(4)
    expect(visibleToolbarCount({ ...base, container: 260 })).toBe(4)
  })
  it('少 1px 就收起最后一个并留出「⋯」', () => {
    // 「⋯」与图标按钮同宽时，收 1 个再加「⋯」仍是 218，需要再收一个：3*28+... > 217，2*28+28+90+3*4=186 ≤ 217
    expect(visibleToolbarCount({ ...base, container: 217 })).toBe(2)
    expect(visibleToolbarCount({ ...base, container: 190 })).toBe(2)
    // 「⋯」更窄时只需收 1 个：3*28 + 20 + 90 + 4*4 = 210
    expect(visibleToolbarCount({ ...base, more: 20, container: 215 })).toBe(3)
  })
  it('越窄收得越多，最窄时只剩「⋯」与主按钮', () => {
    expect(visibleToolbarCount({ ...base, container: 130 })).toBe(0)
    expect(visibleToolbarCount({ ...base, container: 0 })).toBe(0)
  })
  it('没有图标按钮时返回 0', () => {
    expect(visibleToolbarCount({ ...base, count: 0, container: 300 })).toBe(0)
  })
})
