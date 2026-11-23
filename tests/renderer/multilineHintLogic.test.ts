import { describe, expect, it } from 'vitest'
import type { ComposerKey } from '../../src/renderer/composerLogic'
import { dismissHint, isHintDismissed, MULTILINE_HINT_KEY, shouldShowHint } from '../../src/renderer/multilineHintLogic'

const key = (over: Partial<ComposerKey> = {}): ComposerKey => ({ key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: true, composing: false, ...over })

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size
    }
  } as Storage
}

const brokenStorage = {
  getItem: () => {
    throw new Error('denied')
  },
  setItem: () => {
    throw new Error('denied')
  }
} as unknown as Storage

describe('shouldShowHint：单行切入多行时提示', () => {
  it('单行输入框里按 Shift+Enter 提示', () => {
    expect(shouldShowHint(key(), '', false)).toBe(true)
    expect(shouldShowHint(key(), 'hello', false)).toBe(true)
  })

  it('已是多行模式时的 Shift+Enter 不再提示', () => {
    expect(shouldShowHint(key(), 'a\nb', false)).toBe(false)
  })

  it('普通 Enter、输入法组合中、已选择不再显示时都不提示', () => {
    expect(shouldShowHint(key({ shiftKey: false }), 'hello', false)).toBe(false)
    expect(shouldShowHint(key({ key: 'a' }), 'hello', false)).toBe(false)
    expect(shouldShowHint(key({ composing: true }), 'hello', false)).toBe(false)
    expect(shouldShowHint(key(), 'hello', true)).toBe(false)
  })
})

describe('偏好读写：不再显示', () => {
  it('存储里没有标记时未关闭', () => {
    expect(isHintDismissed(memoryStorage())).toBe(false)
    expect(isHintDismissed(memoryStorage({ [MULTILINE_HINT_KEY]: '0' }))).toBe(false)
  })

  it('存储里有标记时视为已关闭（所有窗口共用同一个键）', () => {
    expect(isHintDismissed(memoryStorage({ [MULTILINE_HINT_KEY]: '1' }))).toBe(true)
  })

  it('dismissHint 写入标记', () => {
    const store = memoryStorage()
    dismissHint(store)
    expect(store.getItem(MULTILINE_HINT_KEY)).toBe('1')
  })

  it('存储不可用时不抛错，且本次运行内仍然生效', () => {
    expect(() => dismissHint(brokenStorage)).not.toThrow()
    expect(isHintDismissed(brokenStorage)).toBe(true)
    expect(isHintDismissed(undefined)).toBe(true)
  })
})
