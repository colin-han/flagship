import { Menu, type BrowserWindow, type ContextMenuParams } from 'electron'

/** 原生编辑菜单的拼写建议最多列几条。 */
export const MAX_SPELL_SUGGESTIONS = 5

/** 决定菜单内容所需的 context-menu 事件参数子集（便于单测）。 */
export interface EditMenuParams {
  isEditable: boolean
  selectionText: string
  misspelledWord: string
  dictionarySuggestions: readonly string[]
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean }
}

export type EditRole = 'cut' | 'copy' | 'paste' | 'selectAll'

export type EditMenuEntry =
  | { type: 'suggestion'; label: string; suggestion: string }
  | { type: 'no-suggestion'; label: string }
  | { type: 'add-dictionary'; label: string; word: string }
  | { type: 'role'; role: EditRole; label: string; enabled: boolean }
  | { type: 'separator' }

const ROLE_LABEL: Record<EditRole, string> = { cut: '剪切', copy: '拷贝', paste: '粘贴', selectAll: '全选' }

/**
 * 编辑菜单的条目（TK-301）：
 * - 输入框 / 文本域（isEditable）：拼写建议（有拼写错误时，列在最前）、剪切、拷贝、粘贴、全选，按当前状态启用或禁用；
 * - 非输入区域选中了文字：拷贝、全选；
 * - 其余（没有选中、不可编辑）：返回空数组，不弹原生菜单（时间线消息由渲染进程自己的菜单处理）。
 */
export function editMenuEntries(p: EditMenuParams): EditMenuEntry[] {
  const hasSelection = p.selectionText.trim() !== ''
  if (!p.isEditable && !hasSelection) return []
  const role = (r: EditRole, enabled: boolean): EditMenuEntry => ({ type: 'role', role: r, label: ROLE_LABEL[r], enabled })
  if (!p.isEditable) return [role('copy', p.editFlags.canCopy), role('selectAll', p.editFlags.canSelectAll)]
  const out: EditMenuEntry[] = []
  if (p.misspelledWord !== '') {
    const suggestions = p.dictionarySuggestions.slice(0, MAX_SPELL_SUGGESTIONS)
    if (suggestions.length === 0) out.push({ type: 'no-suggestion', label: '无拼写建议' })
    else for (const s of suggestions) out.push({ type: 'suggestion', label: s, suggestion: s })
    out.push({ type: 'add-dictionary', label: '添加到词典', word: p.misspelledWord })
    out.push({ type: 'separator' })
  }
  out.push(role('cut', p.editFlags.canCut), role('copy', p.editFlags.canCopy), role('paste', p.editFlags.canPaste), { type: 'separator' }, role('selectAll', p.editFlags.canSelectAll))
  return out
}

/**
 * 给窗口挂上原生编辑右键菜单（所有窗口共用：主窗口、成本面板、总览）。
 * 渲染进程对 contextmenu 调了 preventDefault（如时间线消息菜单）时，Electron 不会触发该事件。
 */
export function attachContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_e, params: ContextMenuParams) => {
    const entries = editMenuEntries(params)
    if (entries.length === 0) return
    const wc = win.webContents
    const menu = Menu.buildFromTemplate(
      entries.map((en): Electron.MenuItemConstructorOptions => {
        switch (en.type) {
          case 'separator':
            return { type: 'separator' }
          case 'suggestion':
            return { label: en.label, click: () => wc.replaceMisspelling(en.suggestion) }
          case 'no-suggestion':
            return { label: en.label, enabled: false }
          case 'add-dictionary':
            return { label: en.label, click: () => wc.session.addWordToSpellCheckerDictionary(en.word) }
          case 'role':
            return { role: en.role, label: en.label, enabled: en.enabled }
        }
      })
    )
    menu.popup({ window: win })
  })
}
