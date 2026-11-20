import { describe, expect, it } from 'vitest'
import { isE2eHeadless } from '../../src/main/e2eMode'

describe('isE2eHeadless', () => {
  it('只有 FLAGSHIP_E2E=1 且没开 E2E_HEADED 时才是无打扰模式', () => {
    expect(isE2eHeadless({})).toBe(false)
    expect(isE2eHeadless({ FLAGSHIP_E2E: '1' })).toBe(true)
    expect(isE2eHeadless({ FLAGSHIP_E2E: '0' })).toBe(false)
    expect(isE2eHeadless({ FLAGSHIP_E2E: '1', E2E_HEADED: '1' })).toBe(false)
    expect(isE2eHeadless({ FLAGSHIP_E2E: '1', E2E_HEADED: '' })).toBe(true)
  })
})
