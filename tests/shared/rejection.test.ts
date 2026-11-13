import { describe, expect, it } from 'vitest'
import { CHECK_OUTPUT_MAX, resolveRejectionReason, truncateCheckOutput } from '../../src/shared/rejection'

describe('resolveRejectionReason', () => {
  it('显式 reason 优先', () => {
    expect(resolveRejectionReason('checks_failed', ['a.ts'])).toBe('checks_failed')
  })
  it('未指定：有冲突文件为 conflict，否则 other', () => {
    expect(resolveRejectionReason(undefined, ['a.ts'])).toBe('conflict')
    expect(resolveRejectionReason(undefined, [])).toBe('other')
    expect(resolveRejectionReason(undefined, undefined)).toBe('other')
  })
})

describe('truncateCheckOutput', () => {
  it('短输出原样返回', () => {
    expect(truncateCheckOutput('ok')).toBe('ok')
  })
  it('超长输出保留尾部并标注截断', () => {
    const out = truncateCheckOutput('x'.repeat(CHECK_OUTPUT_MAX) + 'TAIL')
    expect(out).toContain('已截断')
    expect(out.endsWith('TAIL')).toBe(true)
    expect(out.length).toBeLessThan(CHECK_OUTPUT_MAX + 100)
  })
})
