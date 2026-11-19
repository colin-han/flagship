import { describe, expect, it } from 'vitest'
import { autoGrowHeight, composerKeyAction, composerPlaceholder, formatPaths, hasPlaceholder, insertAtCaret, nextImageNumber, quotePath, removePlaceholder, SEND_BUTTON_KEYS, syncAttachments } from '../../src/renderer/composerLogic'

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

describe('主入口按键（TK-150）', () => {
  const k = (key: string, o: Partial<{ metaKey: boolean; ctrlKey: boolean; composing: boolean }> = {}) => ({ key, metaKey: false, ctrlKey: false, composing: false, ...o })
  it('单独 Enter 不发送（默认换行）；Cmd+Enter / Ctrl+Enter 发送', () => {
    expect(composerKeyAction(k('Enter'), false)).toBe('default')
    expect(composerKeyAction(k('Enter', { metaKey: true }), false)).toBe('send')
    expect(composerKeyAction(k('Enter', { ctrlKey: true }), false)).toBe('send')
    expect(composerKeyAction(k('a', { metaKey: true }), false)).toBe('default')
  })
  it('输入法组合中不发送、不选候选', () => {
    expect(composerKeyAction(k('Enter', { metaKey: true, composing: true }), false)).toBe('ignore')
    expect(composerKeyAction(k('Enter', { composing: true }), true)).toBe('ignore')
  })
  it('@ 选择列表打开时 Enter / Tab 选中候选项，优先于发送', () => {
    expect(composerKeyAction(k('Enter'), true)).toBe('pick')
    expect(composerKeyAction(k('Tab'), true)).toBe('pick')
    expect(composerKeyAction(k('Enter', { metaKey: true }), true)).toBe('pick')
    expect(composerKeyAction(k('Tab'), false)).toBe('default')
  })
  it('发送按钮用 ⌘↩ 图标', () => {
    expect(SEND_BUTTON_KEYS).toBe('⌘↩')
  })
  it('占位文字写明 Markdown 与 Cmd+Enter', () => {
    expect(composerPlaceholder('Flagship')).toContain('支持 Markdown')
    expect(composerPlaceholder('Flagship')).toContain('Cmd+Enter 发送')
    expect(composerPlaceholder(undefined)).toContain('Cmd+Enter 发送')
  })
})

describe('输入框自动增高', () => {
  it('不超过 12 行时跟随内容，超出后封顶并滚动', () => {
    expect(autoGrowHeight(60, 20)).toEqual({ height: 60, scroll: false })
    expect(autoGrowHeight(240, 20)).toEqual({ height: 240, scroll: false })
    expect(autoGrowHeight(500, 20)).toEqual({ height: 240, scroll: true })
    expect(autoGrowHeight(500, 20, 5)).toEqual({ height: 100, scroll: true })
  })
})
