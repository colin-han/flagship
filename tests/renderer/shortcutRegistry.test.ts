import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it } from 'vitest'
import { groupShortcuts, SHORTCUT_GROUPS, SHORTCUTS, shortcutKeys } from '../../src/shared/shortcutRegistry'
import { buildMenuTemplate, type MenuHandlers } from '../../src/main/menuTemplate'
import { AUX_PREFIX } from '../../src/renderer/shortcuts'

const noop = (): void => undefined
const handlers: MenuHandlers = { onNewWindow: noop, onOpenCost: noop, onOpenOverview: noop, onOpenSettings: noop, onRestart: noop, onRestartSessions: noop, onShowShortcuts: noop }

function accelerators(items: readonly MenuItemConstructorOptions[]): string[] {
  const out: string[] = []
  for (const it of items) {
    if (it.accelerator) out.push(String(it.accelerator))
    if (Array.isArray(it.submenu)) out.push(...accelerators(it.submenu))
  }
  return out
}

describe('快捷键注册表', () => {
  it('id 唯一，按键与说明非空，分组都在已知分组内', () => {
    expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(SHORTCUTS.length)
    for (const s of SHORTCUTS) {
      expect(s.keys.trim()).not.toBe('')
      expect(s.desc.trim()).not.toBe('')
      expect(SHORTCUT_GROUPS).toContain(s.group)
    }
  })
  it('groupShortcuts 覆盖全部条目，保持分组顺序（弹层按它整体渲染，注册表里的每个快捷键都会出现在列表里）', () => {
    const grouped = groupShortcuts()
    expect(grouped.flatMap((g) => g.items.map((i) => i.id)).sort()).toEqual(SHORTCUTS.map((s) => s.id).sort())
    expect(grouped.map((g) => g.group)).toEqual(SHORTCUT_GROUPS.filter((g) => SHORTCUTS.some((s) => s.group === g)))
  })
  it('shortcutKeys 取按键；未登记的报错', () => {
    expect(shortcutKeys('focusMain')).toBe('⌘E')
    expect(() => shortcutKeys('nope')).toThrow()
  })
  it('与 shortcuts.ts 的前缀一致（⌥⌘ 编号）', () => {
    expect(shortcutKeys('openAux')).toBe(`${AUX_PREFIX}1~9`)
  })
})

describe('菜单 accelerator 与注册表一致', () => {
  for (const isMac of [true, false]) {
    it(`${isMac ? 'macOS' : '其他平台'}：登记了 accelerator 的快捷键都在菜单里，菜单里的 accelerator 都已登记`, () => {
      const inMenu = accelerators(buildMenuTemplate(handlers, isMac))
      const registered = SHORTCUTS.flatMap((s) => (s.accelerator ? [s.accelerator] : []))
      for (const a of registered) expect(inMenu, `菜单缺少 ${a}`).toContain(a)
      for (const a of inMenu) expect(registered, `注册表缺少菜单里的 ${a}`).toContain(a)
    })
  }
  it('帮助菜单有"键盘快捷键"，点击触发回调', () => {
    let shown = 0
    const tpl = buildMenuTemplate({ ...handlers, onShowShortcuts: () => shown++ }, true)
    const help = tpl.find((m) => m.role === 'help')
    const item = (help?.submenu as MenuItemConstructorOptions[]).find((i) => i.label === '键盘快捷键')
    expect(item?.accelerator).toBe(SHORTCUTS.find((s) => s.id === 'showShortcuts')?.accelerator)
    ;(item?.click as () => void)()
    expect(shown).toBe(1)
  })
})
