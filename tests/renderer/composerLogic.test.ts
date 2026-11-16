import { describe, expect, it } from 'vitest'
import { formatPaths, hasPlaceholder, insertAtCaret, nextImageNumber, quotePath, removePlaceholder, syncAttachments } from '../../src/renderer/composerLogic'

describe('quotePath / formatPaths：路径引号规则', () => {
  it('普通路径原样；含空格 / 引号 / 反斜杠加双引号并转义', () => {
    expect(quotePath('/Users/a/shot.png')).toBe('/Users/a/shot.png')
    expect(quotePath('/Users/a/My Files/x.png')).toBe('"/Users/a/My Files/x.png"')
    expect(quotePath('/Users/a/it\'s.png')).toBe('"/Users/a/it\'s.png"')
    expect(quotePath('/Users/a/say "hi".png')).toBe('"/Users/a/say \\"hi\\".png"')
    expect(quotePath('/a/b\\c')).toBe('"/a/b\\\\c"')
  })
  it('多个文件以空格分隔，只给需要的加引号', () => {
    expect(formatPaths(['/a/1.png', '/a/My Dir/2.png'])).toBe('/a/1.png "/a/My Dir/2.png"')
    expect(formatPaths([])).toBe('')
  })
})

describe('insertAtCaret', () => {
  it('在空文本里插入：不加前导空格，补一个尾部空格', () => {
    expect(insertAtCaret('', 0, 0, '[Image #1]')).toEqual({ text: '[Image #1] ', caret: 11 })
  })
  it('与前面文字相邻时补前导空格；后面已有空白时不再补尾部空格', () => {
    expect(insertAtCaret('看这个', 3, 3, '[Image #1]')).toEqual({ text: '看这个 [Image #1] ', caret: 15 })
    expect(insertAtCaret('看 这个', 1, 1, 'X')).toEqual({ text: '看 X 这个', caret: 3 })
  })
  it('替换选区；光标落在插入内容之后', () => {
    const r = insertAtCaret('abc def', 4, 7, '/p')
    expect(r.text).toBe('abc /p ')
    expect(r.caret).toBe(r.text.length)
  })
})

describe('占位符编号与删除同步', () => {
  it('hasPlaceholder / removePlaceholder：连同前面的一个空格删除', () => {
    expect(hasPlaceholder('a [Image #2] b', 2)).toBe(true)
    expect(hasPlaceholder('a [Image #2] b', 1)).toBe(false)
    expect(removePlaceholder('a [Image #2] b', 2)).toBe('a b')
    expect(removePlaceholder('[Image #1] hi', 1)).toBe(' hi')
    expect(removePlaceholder('no placeholder', 1)).toBe('no placeholder')
  })
  it('syncAttachments：用户手动删掉占位符文本，对应附件同步移除；没变化返回同一个数组', () => {
    const list = [{ n: 1 }, { n: 2 }, { n: 3 }]
    expect(syncAttachments('x [Image #1] [Image #3]', list)).toEqual([{ n: 1 }, { n: 3 }])
    expect(syncAttachments('[Image #1][Image #2][Image #3]', list)).toBe(list)
    expect(syncAttachments('', list)).toEqual([])
  })
  it('编号只增不减：删掉 #1 后新图是下一个编号，不复用', () => {
    let issued = 0
    issued = nextImageNumber(issued)
    issued = nextImageNumber(issued)
    expect(issued).toBe(2)
    const remaining = syncAttachments('[Image #2]', [{ n: 1 }, { n: 2 }])
    expect(remaining).toEqual([{ n: 2 }])
    expect(nextImageNumber(issued)).toBe(3)
  })
})
