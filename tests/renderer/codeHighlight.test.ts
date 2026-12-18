import { describe, expect, it } from 'vitest'
import { highlightLinesSafe, highlightToLines, type CodeToken } from '../../src/renderer/codeHighlight'

/** 语法着色的纯函数部分（本机看板 TK-38）：整段高亮后按行拆 token，行号 / 复制语义不变。 */

const flat = (line: CodeToken[]): string => line.map((t) => t.text).join('')
const classes = (line: CodeToken[]): Array<string | undefined> => line.map((t) => t.cls?.[0])

describe('highlightToLines', () => {
  it('TypeScript 片段：行数不变、每行拼回原文一致，关键字 / 字符串 / 注释带 hljs 类名', () => {
    const code = ['// 开头注释', 'const n: number = 1;', "const s = 'hello';", ''].join('\n')
    const lines = highlightToLines(code, 'typescript')
    expect(lines).toHaveLength(4)
    expect(lines.map((l) => flat(l))).toEqual(['// 开头注释', 'const n: number = 1;', "const s = 'hello';", ''])
    // 注释行整行一个注释 token
    expect(lines[0]?.every((t) => t.cls?.includes('hljs-comment'))).toBe(true)
    // 第二行里 const 是关键字，1 是数字字面量
    expect(classes(lines[1])).toContain('hljs-keyword')
    expect(classes(lines[1])).toContain('hljs-number')
    // 字符串
    expect(lines[2]?.some((t) => t.cls?.includes('hljs-string') && t.text.includes('hello'))).toBe(true)
  })

  it('跨行语法结构不丢：块注释跨多行时每行都标为注释（token 按 \\n 拆分）', () => {
    const code = ['/* 第一行', '   第二行 */', 'export const x = 1;'].join('\n')
    const lines = highlightToLines(code, 'typescript')
    expect(lines.map((l) => flat(l))).toEqual(['/* 第一行', '   第二行 */', 'export const x = 1;'])
    expect(lines[0]?.every((t) => t.cls?.includes('hljs-comment'))).toBe(true)
    expect(lines[1]?.every((t) => t.cls?.includes('hljs-comment'))).toBe(true)
    expect(classes(lines[2])).toContain('hljs-keyword')
  })

  it('语言名不存在：highlightLinesSafe 返回 undefined（纯文本回退），不抛错', () => {
    // highlightToLines 对未注册语言抛错；safe 包装是 CodeView / Worker 实际用的入口
    expect(() => highlightToLines('x', 'definitely-not-a-language' as never)).toThrow()
    expect(highlightLinesSafe('x', 'definitely-not-a-language')).toBeUndefined()
    expect(highlightLinesSafe('const x = 1', 'typescript')).not.toBeUndefined()
  })

  it('空串给一行空 token', () => {
    expect(highlightToLines('', 'json')).toEqual([[]])
  })
})
