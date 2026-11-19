import { describe, expect, it } from 'vitest'
import { APP_VERSION, BUILD_COMMIT, isHotRenderer, versionLabel } from '../../src/shared/version'

describe('热更新标记（TK-181）', () => {
  it('从 overlay 加载时版本串带“热更新”；路径判断', () => {
    expect(versionLabel('0.5.1', '82af9ab1234567890', true)).toBe('v0.5.1 · 82af9ab · 热更新')
    expect(isHotRenderer('/Users/x/Library/Application Support/Flagship/renderer-overlay/abc/index.html')).toBe(true)
    expect(isHotRenderer('/Applications/Flagship.app/Contents/Resources/app.asar/out/renderer/index.html')).toBe(false)
  })
})

describe('versionLabel', () => {
  it('版本与短提交：v0.1.0 · 82af9ab', () => {
    expect(versionLabel('0.1.0', '82af9ab1234567890')).toBe('v0.1.0 · 82af9ab')
  })

  it('没有提交时只显示版本；开发环境显示 dev', () => {
    expect(versionLabel('0.1.0', 'unknown')).toBe('v0.1.0')
    expect(versionLabel('dev', 'unknown')).toBe('dev')
    expect(versionLabel('unknown', 'unknown')).toBe('unknown')
  })

  it('测试环境没有注入构建变量：默认值', () => {
    expect([APP_VERSION, BUILD_COMMIT]).toEqual(['dev', 'unknown'])
    expect(versionLabel()).toBe('dev')
  })
})
