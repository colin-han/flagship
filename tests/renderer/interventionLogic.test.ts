import { describe, expect, it } from 'vitest'
import { interventionBar, isInterveneShortcut, reduceIntervention, type InterventionState } from '../../src/renderer/interventionLogic'

describe('干预状态机', () => {
  it('默认只读；进入、结束', () => {
    let s: InterventionState = null
    s = reduceIntervention(s, { type: 'enter', session: 'a' })
    expect(s).toBe('a')
    s = reduceIntervention(s, { type: 'end' })
    expect(s).toBeNull()
  })
  it('切换到其他会话 / 主入口 / 其他视图自动结束；仍在同一会话保持', () => {
    expect(reduceIntervention('a', { type: 'view', session: 'a' })).toBe('a')
    expect(reduceIntervention('a', { type: 'view', session: 'b' })).toBeNull()
    expect(reduceIntervention('a', { type: 'view', session: null })).toBeNull()
    expect(reduceIntervention(null, { type: 'view', session: 'b' })).toBeNull()
  })
  it('进入另一个会话取代当前的；重启 / 重新加载复位（不持久化）', () => {
    expect(reduceIntervention('a', { type: 'enter', session: 'b' })).toBe('b')
    expect(reduceIntervention('b', { type: 'reset' })).toBeNull()
  })
})

describe('快捷键与提示条', () => {
  const key = (o: Partial<Parameters<typeof isInterveneShortcut>[0]>): Parameters<typeof isInterveneShortcut>[0] => ({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '', ...o })
  it('只有 Cmd+Shift+I 触发（Ctrl+Shift+I 是 Windows / Linux 的开发者工具，不占用）', () => {
    expect(isInterveneShortcut(key({ metaKey: true, shiftKey: true, key: 'I' }))).toBe(true)
    expect(isInterveneShortcut(key({ metaKey: true, shiftKey: true, key: 'i' }))).toBe(true)
    expect(isInterveneShortcut(key({ ctrlKey: true, shiftKey: true, key: 'I' }))).toBe(false)
    expect(isInterveneShortcut(key({ metaKey: true, key: 'i' }))).toBe(false)
    expect(isInterveneShortcut(key({ metaKey: true, shiftKey: true, altKey: true, key: 'i' }))).toBe(false)
  })
  it('提示条文案', () => {
    expect(interventionBar('p-w1', false)).toEqual({ text: '只读 · 正在观察 p-w1', button: '我要干预' })
    expect(interventionBar('p-w1', true)).toEqual({ text: '干预中 · 你的输入会直接发给 p-w1', button: '结束干预' })
  })
})
