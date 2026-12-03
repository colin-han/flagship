import { describe, expect, it } from 'vitest'
import { clampFixedRatio, dragRatio, fixedFrameSize, FIXED_RATIO_DEFAULT, flowFrameHeight, loadFixedRatio, parseTopicHeightMessage, saveFixedRatio } from '../../src/renderer/topicLayoutLogic'

describe('html 主题布局逻辑（D-73）', () => {
  it('高度上报：只认来自该 iframe 的 flagship-topic-height，高度限制在 120–20000', () => {
    const win = {}
    expect(parseTopicHeightMessage({ type: 'flagship-topic-height', height: 900 }, win, win)).toBe(900)
    expect(parseTopicHeightMessage({ type: 'flagship-topic-height', height: 10 }, win, win)).toBe(120)
    expect(parseTopicHeightMessage({ type: 'flagship-topic-height', height: 99999 }, win, win)).toBe(20000)
    expect(parseTopicHeightMessage({ type: 'flagship-topic-height', height: 900 }, {}, win)).toBeUndefined() // 别的窗口
    expect(parseTopicHeightMessage({ type: 'flagship-topic-height', height: 900 }, null, null)).toBeUndefined()
    expect(parseTopicHeightMessage({ type: 'other', height: 900 }, win, win)).toBeUndefined()
    expect(parseTopicHeightMessage({ type: 'flagship-topic-height', height: 'x' }, win, win)).toBeUndefined()
    expect(parseTopicHeightMessage('str', win, win)).toBeUndefined()
  })

  it('流式高度：有上报用上报；超时无上报回退面板 60%；等待中未定', () => {
    expect(flowFrameHeight(800, false, 1000)).toBe(800)
    expect(flowFrameHeight(800, true, 1000)).toBe(800)
    expect(flowFrameHeight(undefined, true, 1000)).toBe(600)
    expect(flowFrameHeight(undefined, false, 1000)).toBeUndefined()
  })

  it('固定 16:9：宽度撑满；超过面板高度上限时等比缩小', () => {
    expect(fixedFrameSize(480, 1000, 0.6)).toEqual({ width: 480, height: 270 })
    expect(fixedFrameSize(480, 300, 0.6)).toEqual({ width: 320, height: 180 }) // 上限 180
    expect(fixedFrameSize(0, 300, 0.6)).toEqual({ width: 0, height: 0 })
    expect(fixedFrameSize(480, 0, 0.6)).toEqual({ width: 480, height: 270 }) // 面板高度未知：按宽度算
  })

  it('分隔条：比例受上下限约束，拖动按位移 / 面板高度换算', () => {
    expect(clampFixedRatio(0.01)).toBe(0.2)
    expect(clampFixedRatio(2)).toBe(0.85)
    expect(clampFixedRatio(NaN)).toBe(FIXED_RATIO_DEFAULT)
    expect(dragRatio(0.5, -100, 1000)).toBeCloseTo(0.4)
    expect(dragRatio(0.5, 900, 1000)).toBe(0.85)
    expect(dragRatio(0.5, 100, 0)).toBe(0.5)
  })

  it('按讨论记住分隔条比例；没有记录用默认 60%；存储不可用只用内存', () => {
    const store = new Map<string, string>()
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
    expect(loadFixedRatio('p', 'D-1', storage)).toBe(FIXED_RATIO_DEFAULT)
    saveFixedRatio('p', 'D-1', 0.4, storage)
    expect(loadFixedRatio('p', 'D-1', storage)).toBe(0.4)
    expect(loadFixedRatio('p', 'D-2', storage)).toBe(FIXED_RATIO_DEFAULT) // 另一个讨论不受影响
    // 只有 localStorage 里有值（重启后）：读出并约束范围
    store.set('flagship:topicRatio:q:D-9', '5')
    expect(loadFixedRatio('q', 'D-9', storage)).toBe(0.85)
    saveFixedRatio('p', 'D-3', 0.3, undefined)
    expect(loadFixedRatio('p', 'D-3', undefined)).toBe(0.3)
  })
})
