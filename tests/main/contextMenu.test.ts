import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ Menu: { buildFromTemplate: vi.fn() } }))

import { editMenuEntries, MAX_SPELL_SUGGESTIONS, type EditMenuParams } from '../../src/main/contextMenu'

const flags = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }
const params = (over: Partial<EditMenuParams> = {}): EditMenuParams => ({ isEditable: true, selectionText: '', misspelledWord: '', dictionarySuggestions: [], editFlags: flags, ...over })
const shape = (p: EditMenuParams): string[] => editMenuEntries(p).map((e) => (e.type === 'role' ? `${e.role}:${e.enabled}` : e.type === 'suggestion' ? `s:${e.suggestion}` : e.type))

describe('editMenuEntries（TK-301）', () => {
  it('输入框：剪切 / 拷贝 / 粘贴 / 全选，按编辑状态启用', () => {
    expect(shape(params({ editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true } }))).toEqual(['cut:false', 'copy:false', 'paste:true', 'separator', 'selectAll:true'])
  })
  it('拼写错误：建议列在最前（最多 5 条），随后添加到词典与分隔线', () => {
    const s = shape(params({ misspelledWord: 'helo', dictionarySuggestions: ['hello', 'help', 'hero', 'halo', 'held', 'hell', 'hole'] }))
    expect(s.slice(0, MAX_SPELL_SUGGESTIONS)).toEqual(['s:hello', 's:help', 's:hero', 's:halo', 's:held'])
    expect(s.slice(MAX_SPELL_SUGGESTIONS, MAX_SPELL_SUGGESTIONS + 2)).toEqual(['add-dictionary', 'separator'])
  })
  it('拼写错误但没有建议：显示"无拼写建议"', () => {
    expect(shape(params({ misspelledWord: 'xyzq' }))[0]).toBe('no-suggestion')
  })
  it('非输入区选中了文字：只有拷贝与全选', () => {
    expect(shape(params({ isEditable: false, selectionText: '一段文字', editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: true } }))).toEqual(['copy:true', 'selectAll:true'])
  })
  it('非输入区没有选中：不弹原生菜单', () => {
    expect(editMenuEntries(params({ isEditable: false }))).toEqual([])
    expect(editMenuEntries(params({ isEditable: false, selectionText: '  ' }))).toEqual([])
  })
})
