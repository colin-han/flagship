import { describe, expect, it } from 'vitest'
import { APP_NAME } from '@shared/version'

describe('smoke', () => {
  it('基础断言', () => {
    expect(1 + 1).toBe(2)
  })
  it('@shared 别名可用', () => {
    expect(APP_NAME).toBe('Flagship')
  })
})
