import { describe, expect, it } from 'vitest'
import { titleBarWindowOptions } from '../../src/main/windowChrome'
import { MAC_TRAFFIC_LIGHTS, OVERLAY_COLORS, TITLE_BAR_HEIGHT, titleBarText } from '../../src/shared/titleBar'

describe('titleBarWindowOptions（TK-494）', () => {
  it('macOS：hiddenInset + 红黄绿按钮位置，不用 titleBarOverlay', () => {
    const o = titleBarWindowOptions('darwin')
    expect(o.titleBarStyle).toBe('hiddenInset')
    expect(o.trafficLightPosition).toEqual(MAC_TRAFFIC_LIGHTS)
    expect(o.titleBarOverlay).toBeUndefined()
  })
  it('其他平台：hidden + titleBarOverlay 高度与 header 一致', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const o = titleBarWindowOptions(platform)
      expect(o.titleBarStyle).toBe('hidden')
      expect(o.titleBarOverlay).toEqual({ ...OVERLAY_COLORS, height: TITLE_BAR_HEIGHT })
      expect(o.trafficLightPosition).toBeUndefined()
    }
  })
})

describe('titleBarText', () => {
  it('有标题显示「- 标题」，没有只显示应用名', () => {
    expect(titleBarText('demo', 'Flagship')).toBe('- demo')
    expect(titleBarText(' 成本 ', 'Flagship')).toBe('- 成本')
    expect(titleBarText(undefined, 'Flagship')).toBe('Flagship')
    expect(titleBarText('  ', 'Flagship')).toBe('Flagship')
  })
})
