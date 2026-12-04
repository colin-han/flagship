import { describe, expect, it } from 'vitest'
import { DRAWER_BESIDE_MIN_CENTER, DRAWER_DEFAULT_RATIO, DRAWER_DEFAULT_WIDTH, DRAWER_MIN_WIDTH, DRAWER_PINNED_KEY, DRAWER_RATIO_KEY, DRAWER_WIDTH_KEY, PIN_LEFT_MIN_WIDTH, canDockBesideBoard, clampDrawerWidth, detailPinTarget, discussionPanelTitle, isFocusInDrawer, isPinToggleKey, isSplitToggleKey, loadDrawerPinned, loadDrawerRatio, parseStoredRatio, parseStoredWidth, pinnedWidthLimit, ratioOfWidth, shouldCloseDrawerOnMainFocus, shouldCloseOnOutsideMouseDown, splitFocusDirection, widthFromPointer, widthFromRatio } from '../../src/renderer/drawerLogic'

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

describe('按窗口宽度比例保存面板宽度 (TK-51)', () => {
  it('比例 ⇄ 像素换算：拖到约半屏，缩放窗口时始终约占一半', () => {
    const ratio = ratioOfWidth(700, 1400)
    expect(ratio).toBeCloseTo(0.5, 5)
    expect(widthFromRatio(ratio, 1400)).toBe(700)
    expect(widthFromRatio(ratio, 1000)).toBe(500)
    expect(widthFromRatio(ratio, 1800)).toBe(900)
  })

  it('窗口很窄时显示宽度不小于 320，放大后恢复原比例（钳制不改写比例）', () => {
    const ratio = ratioOfWidth(700, 1400) // 0.5
    expect(widthFromRatio(ratio, 500)).toBe(320) // 250 → 钳制到最小值
    expect(widthFromRatio(ratio, 1400)).toBe(700) // 比例没变，放大后回到一半
    expect(ratio).toBeCloseTo(0.5, 5)
  })

  it('比例很大时显示不超过窗口宽度的 80%，比例本身不被改写', () => {
    expect(widthFromRatio(0.95, 1000)).toBe(800)
    expect(widthFromRatio(0.95, 2000)).toBe(1600)
  })

  it('保存的比例按拖拽时的钳制结果计算（拖得过窄 / 过宽落在边界内）', () => {
    expect(ratioOfWidth(100, 1400)).toBeCloseTo(320 / 1400, 5)
    expect(ratioOfWidth(5000, 1000)).toBeCloseTo(0.8, 5)
    expect(ratioOfWidth(500, 0)).toBe(DRAWER_DEFAULT_RATIO)
  })

  it('非法比例回落到默认比例', () => {
    expect(widthFromRatio(Number.NaN, 1000)).toBe(widthFromRatio(DRAWER_DEFAULT_RATIO, 1000))
    expect(widthFromRatio(-1, 1000)).toBe(widthFromRatio(DRAWER_DEFAULT_RATIO, 1000))
    expect(DRAWER_DEFAULT_RATIO).toBe(0.38)
  })

  it('parseStoredRatio：只接受 (0, 1]', () => {
    expect(parseStoredRatio('0.4')).toBe(0.4)
    expect(parseStoredRatio('1')).toBe(1)
    for (const bad of [null, 'abc', '0', '-0.2', '1.5']) expect(parseStoredRatio(bad)).toBeNull()
  })

  describe('loadDrawerRatio：读取与旧值迁移', () => {
    const memory = (init: Record<string, string> = {}) => {
      const data = { ...init }
      return {
        data,
        getItem: (k: string) => data[k] ?? null,
        setItem: (k: string, v: string) => void (data[k] = v),
        removeItem: (k: string) => void delete data[k]
      }
    }
    it('已有比例直接使用，不动旧键', () => {
      const s = memory({ [DRAWER_RATIO_KEY]: '0.45', [DRAWER_WIDTH_KEY]: '600' })
      expect(loadDrawerRatio(s, 1400)).toBe(0.45)
      expect(s.data[DRAWER_WIDTH_KEY]).toBe('600')
    })
    it('只有旧像素宽度：按当前窗口宽度换算一次、写入比例并删除旧键', () => {
      const s = memory({ [DRAWER_WIDTH_KEY]: '700' })
      expect(loadDrawerRatio(s, 1400)).toBeCloseTo(0.5, 5)
      expect(Number(s.data[DRAWER_RATIO_KEY])).toBeCloseTo(0.5, 5)
      expect(s.data).not.toHaveProperty(DRAWER_WIDTH_KEY)
      // 再读直接用新值，不再换算
      expect(loadDrawerRatio(s, 800)).toBeCloseTo(0.5, 5)
    })
    it('旧值超出范围先按钳制规则换算；非法旧值被忽略', () => {
      expect(loadDrawerRatio(memory({ [DRAWER_WIDTH_KEY]: '5000' }), 1000)).toBeCloseTo(0.8, 5)
      expect(loadDrawerRatio(memory({ [DRAWER_WIDTH_KEY]: 'abc' }), 1000)).toBe(DRAWER_DEFAULT_RATIO)
    })
    it('什么都没有用默认比例；存储抛错也不崩溃', () => {
      expect(loadDrawerRatio(memory(), 1400)).toBe(DRAWER_DEFAULT_RATIO)
      const broken = {
        getItem: () => {
          throw new Error('denied')
        },
        setItem: () => undefined,
        removeItem: () => undefined
      }
      expect(loadDrawerRatio(broken, 1400)).toBe(DRAWER_DEFAULT_RATIO)
    })
  })
})

describe('TK-134 贴右栏弹出', () => {
  it('中间区域够宽才贴右栏，窄窗口退回覆盖', () => {
    expect(canDockBesideBoard(DRAWER_BESIDE_MIN_CENTER)).toBe(true)
    expect(canDockBesideBoard(DRAWER_BESIDE_MIN_CENTER - 1)).toBe(false)
    expect(canDockBesideBoard(Infinity)).toBe(true)
    expect(canDockBesideBoard(NaN)).toBe(false)
  })
  it('宽度上限不超过中间区域（但不小于最小宽度）', () => {
    expect(clampDrawerWidth(2000, 1600, 700)).toBe(700)
    expect(widthFromRatio(0.9, 1600, 700)).toBe(700)
    expect(ratioOfWidth(2000, 1600, 700)).toBeCloseTo(700 / 1600)
    expect(widthFromPointer(0, 800, 1600, 600)).toBe(600)
    expect(clampDrawerWidth(100, 1600, 100)).toBe(DRAWER_MIN_WIDTH)
  })
  const el = (match: string): { closest: (s: string) => unknown } => ({ closest: (sel) => (sel.split(',').map((x) => x.trim()).includes(match) ? {} : null) })
  it('贴右栏时点右栏任意位置不收起，点中间区域收起', () => {
    expect(shouldCloseOnOutsideMouseDown(el('.board-slot'), false, true)).toBe(false)
    expect(shouldCloseOnOutsideMouseDown(el('.drawer'), false, true)).toBe(false)
    expect(shouldCloseOnOutsideMouseDown(el('.nothing'), false, true)).toBe(true)
  })
  it('覆盖模式仍按 TK-26：只有条目等入口不收起', () => {
    expect(shouldCloseOnOutsideMouseDown(el('.board-slot'), false)).toBe(true)
    expect(shouldCloseOnOutsideMouseDown(el('.board-slot .item'), false)).toBe(false)
  })
})

describe('shouldCloseDrawerOnMainFocus（TK-196）', () => {
  it('面板开着（任意详情引用：讨论 / 任务 / monitor / scheduler / Roadmap）时关闭', () => {
    for (const ref of ['D-1', 'TK-2', 'S-3', 'monitor:health-monitor', 'roadmap', 'git:remote']) expect(shouldCloseDrawerOnMainFocus(ref)).toBe(true)
  })
  it('面板没开：什么都不做', () => {
    expect(shouldCloseDrawerOnMainFocus(null)).toBe(false)
  })
})

describe('钉住（分屏）相关（TK-341）', () => {
  it('钉住时主入口输入框获得焦点不关闭面板', () => {
    expect(shouldCloseDrawerOnMainFocus('D-1', true)).toBe(false)
    expect(shouldCloseDrawerOnMainFocus('D-1', false)).toBe(true)
  })
  it('loadDrawerPinned：只有存了 1 才算钉住；存储抛错按未钉住', () => {
    expect(loadDrawerPinned({ getItem: (k) => (k === DRAWER_PINNED_KEY ? '1' : null) })).toBe(true)
    expect(loadDrawerPinned({ getItem: () => null })).toBe(false)
    expect(loadDrawerPinned({ getItem: () => '0' })).toBe(false)
    expect(
      loadDrawerPinned({
        getItem: () => {
          throw new Error('denied')
        }
      })
    ).toBe(false)
  })
  it('pinnedWidthLimit：中间区域宽度减去左栏最小宽度；还没量出来时不限制', () => {
    expect(pinnedWidthLimit(1000)).toBe(1000 - PIN_LEFT_MIN_WIDTH)
    expect(pinnedWidthLimit(Infinity)).toBe(Infinity)
    expect(pinnedWidthLimit(Number.NaN)).toBe(Infinity)
  })
  it('splitFocusDirection：mac 上 ⌥⌘←/→；带 ⇧ / ⌃ 或缺修饰键不算', () => {
    const k = (key: string, o: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ key, metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, ...o })
    expect(splitFocusDirection(k('ArrowLeft'), true)).toBe('left')
    expect(splitFocusDirection(k('ArrowRight'), true)).toBe('right')
    expect(splitFocusDirection(k('ArrowLeft', { shiftKey: true }), true)).toBeNull()
    expect(splitFocusDirection(k('ArrowLeft', { altKey: false }), true)).toBeNull()
    expect(splitFocusDirection(k('ArrowLeft', { metaKey: false }), true)).toBeNull()
    expect(splitFocusDirection(k('ArrowLeft', { ctrlKey: true }), true)).toBeNull()
    expect(splitFocusDirection(k('ArrowUp'), true)).toBeNull()
    expect(splitFocusDirection(k('ArrowRight', { metaKey: false, ctrlKey: true }), false)).toBe('right')
  })
  it('isFocusInDrawer：焦点元素在 .drawer 内才算', () => {
    expect(isFocusInDrawer(null)).toBe(false)
    expect(isFocusInDrawer({ closest: (sel: string) => (sel === '.drawer' ? {} : null) })).toBe(true)
    expect(isFocusInDrawer({ closest: () => null })).toBe(false)
  })
})

describe('详情面板标题栏快捷键与 Pin 目标（TK-354）', () => {
  const mods = (o: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; code: string }>) => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, code: '', ...o })

  it('⇧⌘P 切换 Pin，⇧⌘\\ 切换钉住；mac 用 ⌘、其他平台用 ⌃，多余修饰键不匹配', () => {
    expect(isPinToggleKey(mods({ metaKey: true, shiftKey: true, code: 'KeyP' }), true)).toBe(true)
    expect(isPinToggleKey(mods({ ctrlKey: true, shiftKey: true, code: 'KeyP' }), false)).toBe(true)
    expect(isPinToggleKey(mods({ metaKey: true, code: 'KeyP' }), true)).toBe(false)
    expect(isPinToggleKey(mods({ metaKey: true, altKey: true, shiftKey: true, code: 'KeyP' }), true)).toBe(false)
    expect(isSplitToggleKey(mods({ metaKey: true, shiftKey: true, code: 'Backslash' }), true)).toBe(true)
    expect(isSplitToggleKey(mods({ metaKey: true, code: 'Backslash' }), true)).toBe(false)
  })

  it('Pin 目标：讨论有 Pin；其余面板、找不到条目时为 null', () => {
    const discussions = [{ id: 'D-7', pinned: true }, { id: 'D-8' }]
    expect(detailPinTarget('D-7', discussions)).toEqual({ id: 'D-7', pinned: true })
    expect(detailPinTarget('D-8', discussions)).toEqual({ id: 'D-8', pinned: false })
    expect(detailPinTarget('D-99', discussions)).toBeNull()
    expect(detailPinTarget('TK-1', discussions)).toBeNull()
    expect(detailPinTarget(null, discussions)).toBeNull()
  })
})

describe('讨论详情标题（TK-396）', () => {
  it('标题里已带 D-n 前缀时只显示一次', () => {
    expect(discussionPanelTitle({ id: 'D-50', title: 'D-50 Cube 查询优化' })).toBe('D-50 Cube 查询优化')
    expect(discussionPanelTitle({ id: 'D-50', title: 'D-50：Cube 查询优化' })).toBe('D-50 Cube 查询优化')
  })
  it('标题不带前缀、或只与 id 形似时原样保留', () => {
    expect(discussionPanelTitle({ id: 'D-5', title: 'Cube 查询优化' })).toBe('D-5 Cube 查询优化')
    expect(discussionPanelTitle({ id: 'D-5', title: 'D-50 另一个讨论' })).toBe('D-5 D-50 另一个讨论')
  })
  it('标题只有 D-n 时不留空', () => {
    expect(discussionPanelTitle({ id: 'D-7', title: 'D-7' })).toBe('D-7 D-7')
  })
})
