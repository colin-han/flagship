import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_DETAIL_NAV } from '../../src/renderer/drawerLogic'
import { useStore } from '../../src/renderer/store'

/** 异步操作（新建、删除、归档）返回后才跳转或关闭详情面板：用户已经切到别处时不动它（TK-690）。 */

afterEach(() => vi.unstubAllGlobals())

beforeEach(() => {
  // 打开详情会收起协调者浮窗并记最近访问，这里只给它们空实现
  vi.stubGlobal('window', { flagship: { searchRecordRecent: () => Promise.resolve() } })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  useStore.setState({ detailRef: null, detailNav: EMPTY_DETAIL_NAV, detailPinned: false, discussions: [] })
})

describe('followDetail', () => {
  it('面板还停在发起操作的对象上：跳到目标', () => {
    useStore.getState().openDetail('TK-1')
    useStore.getState().followDetail('TK-1', 'TK-2')
    expect(useStore.getState().detailRef).toBe('TK-2')
  })

  it('面板还停在发起操作的对象上、没有目标：关闭', () => {
    useStore.getState().openDetail('TK-1')
    useStore.getState().followDetail('TK-1', null)
    expect(useStore.getState().detailRef).toBeNull()
  })

  it.each(['TK-2', null])('用户已经切到别的对象：不跳走也不关闭（目标 %s）', (to) => {
    useStore.getState().openDetail('TK-1')
    useStore.getState().openDetail('D-2')
    useStore.getState().followDetail('TK-1', to)
    expect(useStore.getState().detailRef).toBe('D-2')
  })

  it('用户已经关掉面板：不重新打开', () => {
    useStore.getState().openDetail('TK-1')
    useStore.getState().closeDetail()
    useStore.getState().followDetail('TK-1', 'TK-2')
    expect(useStore.getState().detailRef).toBeNull()
  })
})
