import { describe, expect, it } from 'vitest'
import { autoGrowHeight, shouldRestoreCaret, composerKeyAction, composerPlaceholder, formatPaths, hasPlaceholder, insertAtCaret, nextImageNumber, quotePath, removePlaceholder, isMultiline, composerKeyOf, sendButtonTitle, sendKeyHint, syncAttachments } from '../../src/renderer/composerLogic'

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

describe('输入框按键规则（TK-150 / TK-255）', () => {
  const k = (key: string, o: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; composing: boolean }> = {}) => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, composing: false, ...o })
  it('模式判定：内容含换行就是多行模式；空 / 单行内容是单行模式（粘贴多行文本直接进入多行）', () => {
    expect(isMultiline('')).toBe(false)
    expect(isMultiline('一行')).toBe(false)
    expect(isMultiline('第一行\n第二行')).toBe(true)
    expect(isMultiline('\n')).toBe(true)
  })
  it('单行模式：Enter 发送；Shift+Enter 保持默认（插入换行并进入多行）；⌘/Ctrl+Enter 也发送', () => {
    expect(composerKeyAction(k('Enter'), false, '你好')).toBe('send')
    expect(composerKeyAction(k('Enter', { shiftKey: true }), false, '你好')).toBe('default')
    expect(composerKeyAction(k('Enter', { metaKey: true }), false, '你好')).toBe('send')
    expect(composerKeyAction(k('Enter', { ctrlKey: true }), false, '你好')).toBe('send')
    expect(composerKeyAction(k('a', { metaKey: true }), false, '你好')).toBe('default')
  })
  it('多行模式：Enter 与 Shift+Enter 都保持默认（换行）；⌘/Ctrl+Enter 发送', () => {
    expect(composerKeyAction(k('Enter'), false, '你好\n世界')).toBe('default')
    expect(composerKeyAction(k('Enter', { shiftKey: true }), false, '你好\n世界')).toBe('default')
    expect(composerKeyAction(k('Enter', { metaKey: true }), false, '你好\n世界')).toBe('send')
    expect(composerKeyAction(k('Enter', { ctrlKey: true }), false, '你好\n世界')).toBe('send')
  })
  it('粘贴了多行文本：直接是多行模式，Enter 不发送', () => {
    expect(composerKeyAction(k('Enter'), false, '粘贴的\n多行\n文本')).toBe('default')
  })
  it('删光换行后回到单行模式；发送后清空也是单行模式', () => {
    expect(composerKeyAction(k('Enter'), false, '你好世界')).toBe('send')
    expect(composerKeyAction(k('Enter'), false, '')).toBe('swallow')
  })
  it('内容为空（含纯空白）时单行 Enter 不发送也不换行（swallow）；Shift+Enter 仍可换行', () => {
    expect(composerKeyAction(k('Enter'), false, '')).toBe('swallow')
    expect(composerKeyAction(k('Enter'), false, '   ')).toBe('swallow')
    expect(composerKeyAction(k('Enter', { shiftKey: true }), false, '')).toBe('default')
  })
  it('输入法组合中一律忽略：Enter / Shift+Enter / ⌘Enter 都不发送、不选候选', () => {
    expect(composerKeyAction(k('Enter', { composing: true }), false, '你好')).toBe('ignore')
    expect(composerKeyAction(k('Enter', { metaKey: true, composing: true }), false, '你好')).toBe('ignore')
    expect(composerKeyAction(k('Enter', { shiftKey: true, composing: true }), false, '你好')).toBe('ignore')
    expect(composerKeyAction(k('Enter', { composing: true }), true, '你好')).toBe('ignore')
  })
  it('@ 选择列表打开时 Enter / Tab 选中候选项，优先于发送（两种模式、含 ⌘Enter）', () => {
    expect(composerKeyAction(k('Enter'), true, '@arch')).toBe('pick')
    expect(composerKeyAction(k('Enter'), true, '多行\n@arch')).toBe('pick')
    expect(composerKeyAction(k('Tab'), true, '@arch')).toBe('pick')
    expect(composerKeyAction(k('Enter', { metaKey: true }), true, '@arch')).toBe('pick')
    expect(composerKeyAction(k('Tab'), false, '你好')).toBe('default')
  })
  it('composerKeyOf：isComposing 或 keyCode 229 都算输入法组合中', () => {
    const base = { key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: false }
    expect(composerKeyOf({ ...base, keyCode: 13, nativeEvent: { isComposing: false } }).composing).toBe(false)
    expect(composerKeyOf({ ...base, keyCode: 13, nativeEvent: { isComposing: true } }).composing).toBe(true)
    expect(composerKeyOf({ ...base, keyCode: 229, nativeEvent: { isComposing: false } }).composing).toBe(true)
  })
  it('发送按钮图标：单行 ↵；多行 ⌘↵（非 mac 为 Ctrl↵）', () => {
    expect(sendKeyHint('', true)).toBe('↵')
    expect(sendKeyHint('你好', false)).toBe('↵')
    expect(sendKeyHint('你好\n世界', true)).toBe('⌘↵')
    expect(sendKeyHint('你好\n世界', false)).toBe('Ctrl↵')
  })
  it('按钮 tooltip 说明当前规则', () => {
    expect(sendButtonTitle('你好', true)).toContain('Enter 发送，Shift+Enter 换行')
    expect(sendButtonTitle('你好\n世界', true)).toContain('⌘Enter 发送')
    expect(sendButtonTitle('你好\n世界', false)).toContain('Ctrl+Enter 发送')
    expect(sendButtonTitle('你好', true, '留言')).toContain('Enter 留言')
  })
  it('占位文字写明 Markdown 与 Enter 发送 / Shift+Enter 换行', () => {
    expect(composerPlaceholder('Flagship')).toContain('描述你想做的事')
    expect(composerPlaceholder('Flagship')).toContain('Enter 发送，Shift+Enter 换行')
    expect(composerPlaceholder(undefined)).toContain('Enter 发送，Shift+Enter 换行')
    expect(composerPlaceholder('Flagship')).toContain('Flagship')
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

describe('shouldRestoreCaret：补全后的光标回调是否还应放回（TK-553）', () => {
  it('内容与光标都还是补全后的样子：放回', () => {
    expect(shouldRestoreCaret({ value: '/deploy ', selectionStart: 8, selectionEnd: 8 }, '/deploy ')).toBe(true)
  })
  it('全选中（尚未删除）：不放回，否则删除会删不掉', () => {
    expect(shouldRestoreCaret({ value: '/deploy ', selectionStart: 0, selectionEnd: 8 }, '/deploy ')).toBe(false)
  })
  it('内容已被清空或改动：不放回', () => {
    expect(shouldRestoreCaret({ value: '', selectionStart: 0, selectionEnd: 0 }, '/deploy ')).toBe(false)
    expect(shouldRestoreCaret({ value: '/deploy /gri', selectionStart: 12, selectionEnd: 12 }, '/deploy ')).toBe(false)
  })
})
