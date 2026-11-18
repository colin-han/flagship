import { describe, expect, it } from 'vitest'
import { parseReleaseFailure } from '../../../src/main/update/release'

describe('parseReleaseFailure（TK-161）：从发布日志摘出失败原因', () => {
  it('取最后一条 [release] 错误：行', () => {
    const log = ['[release] 当前版本 0.3.20 → 新版本 0.3.21', 'ld: library not found', '[release] 错误：本机 C 工具链无法编译并链接一个空程序，install 会失败'].join('\n')
    expect(parseReleaseFailure(log)).toBe('本机 C 工具链无法编译并链接一个空程序，install 会失败')
  })
  it('没有错误行返回 undefined；过长截断', () => {
    expect(parseReleaseFailure('[release] ok\n')).toBeUndefined()
    expect(parseReleaseFailure(`[release] 错误：${'x'.repeat(400)}`)).toHaveLength(301)
  })
})
