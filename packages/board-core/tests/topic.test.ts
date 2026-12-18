import { describe, expect, it } from 'vitest'
import { textLineCount, textTopicSummary } from '../src/topic'

describe('text 主题的自动摘要（D-7 / TK-36）', () => {
  it('行数：以换行分隔，末尾的换行不另算一行，空文件 0 行；CRLF 也按行数', () => {
    expect(textLineCount('')).toBe(0)
    expect(textLineCount('a')).toBe(1)
    expect(textLineCount('a\n')).toBe(1)
    expect(textLineCount('a\nb')).toBe(2)
    expect(textLineCount('a\nb\n')).toBe(2)
    expect(textLineCount('\n\n')).toBe(2)
    expect(textLineCount('a\r\nb\r\n')).toBe(2)
  })

  it('摘要以「【文本主题】」开头，任何内容都不会在行首产生 markdown 标题（不干扰 ## 讨论记录 的切分）', () => {
    expect(textTopicSummary('export const a = 1\nexport {}\n')).toBe('【文本主题】文本文件主题 · 2 行')
    expect(textTopicSummary('')).toBe('【文本主题】文本文件主题 · 0 行（空文件）')
    for (const content of ['## 讨论记录\n', '# 标题', '```', '---', 'a\n\n## 结论']) expect(textTopicSummary(content).startsWith('【文本主题】')).toBe(true)
    expect(textTopicSummary('## 讨论记录')).not.toContain('## 讨论记录')
  })
})
