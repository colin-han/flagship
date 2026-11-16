import { describe, expect, it, vi } from 'vitest'
import { baseWebPreferences, needsFrameRecovery, nextRecoveryStep, recoverFrames, type FrameState } from '../../src/main/windowFrames'

const st = (over: Partial<FrameState> = {}): FrameState => ({ windowVisible: true, minimized: false, rendererVisibility: 'visible', ...over })

describe('baseWebPreferences', () => {
  it('关闭后台节流（避免遮挡误判导致停止出帧），并保持隔离与无 Node 集成', () => {
    expect(baseWebPreferences('/p/preload.js')).toEqual({ preload: '/p/preload.js', contextIsolation: true, nodeIntegration: false, backgroundThrottling: false })
  })
})

describe('needsFrameRecovery', () => {
  it('窗口可见、未最小化而渲染器报告 hidden → 需要恢复', () => {
    expect(needsFrameRecovery(st({ rendererVisibility: 'hidden' }))).toBe(true)
  })
  it('渲染器 visible / 取不到状态 / 窗口不可见 / 最小化 → 不需要', () => {
    expect(needsFrameRecovery(st())).toBe(false)
    expect(needsFrameRecovery(st({ rendererVisibility: undefined }))).toBe(false)
    expect(needsFrameRecovery(st({ rendererVisibility: 'hidden', windowVisible: false }))).toBe(false)
    expect(needsFrameRecovery(st({ rendererVisibility: 'hidden', minimized: true }))).toBe(false)
  })
})

describe('nextRecoveryStep', () => {
  it('先 invalidate，已 invalidate 过仍 hidden 才 hide/show；正常为 none', () => {
    expect(nextRecoveryStep(st({ rendererVisibility: 'hidden' }), false)).toBe('invalidate')
    expect(nextRecoveryStep(st({ rendererVisibility: 'hidden' }), true)).toBe('hide-show')
    expect(nextRecoveryStep(st(), false)).toBe('none')
  })
})

describe('recoverFrames', () => {
  const make = (states: FrameState[]) => {
    const calls: string[] = []
    const queue = [...states]
    return {
      calls,
      target: {
        getState: async () => queue.shift() ?? st(),
        invalidate: () => void calls.push('invalidate'),
        hideShow: () => void calls.push('hideShow'),
        log: vi.fn(),
        wait: async () => undefined
      }
    }
  }

  it('正常窗口：什么都不做', async () => {
    const { calls, target } = make([st()])
    expect(await recoverFrames(target)).toBe('none')
    expect(calls).toEqual([])
    expect(target.log).not.toHaveBeenCalled()
  })

  it('invalidate 后恢复：不再 hide/show，写一条日志', async () => {
    const { calls, target } = make([st({ rendererVisibility: 'hidden' }), st()])
    expect(await recoverFrames(target)).toBe('invalidate')
    expect(calls).toEqual(['invalidate'])
    expect(target.log).toHaveBeenCalledTimes(1)
  })

  it('invalidate 无效：再做一次 hide/show', async () => {
    const { calls, target } = make([st({ rendererVisibility: 'hidden' }), st({ rendererVisibility: 'hidden' })])
    expect(await recoverFrames(target)).toBe('hide-show')
    expect(calls).toEqual(['invalidate', 'hideShow'])
    expect(target.log).toHaveBeenCalledTimes(2)
  })
})
