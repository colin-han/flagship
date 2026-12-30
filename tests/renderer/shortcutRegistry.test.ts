import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it } from 'vitest'
import { groupShortcuts, SHORTCUT_GROUPS, SHORTCUTS, shortcutKeys } from '../../src/shared/shortcutRegistry'
import { buildDockMenuTemplate, buildMenuTemplate, type MenuHandlers } from '../../src/main/menuTemplate'
import { AUX_PREFIX } from '../../src/renderer/shortcuts'

const noop = (): void => undefined
const handlers: MenuHandlers = { onNewWindow: noop, onOpenCost: noop, onOpenOverview: noop, onOpenSettings: noop, onRestart: noop, onRestartSessions: noop, onShowShortcuts: noop, onShowWelcome: noop, onShowHelp: noop, onToggleProjectSettings: noop, onCloseWindow: noop, onStopProjectAndClose: noop, onOpenBackground: noop, onStopBackground: noop }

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
  it('布局快捷键（TK-405）已登记，且与 layoutShortcut 的按键一致', () => {
    expect(shortcutKeys('toggleLeftPanel')).toBe('⌘J')
    expect(shortcutKeys('toggleRightPanel')).toBe('⌘K')
    expect(shortcutKeys('toggleBothPanels')).toBe('⇧F12')
    expect(SHORTCUTS.filter((x) => ['toggleLeftPanel', 'toggleRightPanel', 'toggleBothPanels'].includes(x.id)).every((x) => x.group === '窗口与菜单')).toBe(true)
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

  it('帮助菜单有「欢迎指南」，点击重新打开欢迎页（TK-453）', () => {
    let shown = 0
    const tpl = buildMenuTemplate({ ...handlers, onShowWelcome: () => shown++ }, true)
    const help = tpl.find((m) => m.role === 'help')
    const item = (help?.submenu as MenuItemConstructorOptions[]).find((i) => i.label === '欢迎指南')
    ;(item?.click as () => void)()
    expect(shown).toBe(1)
  })
})

describe('⌘W 关闭窗口菜单项（TK-341）', () => {
  for (const isMac of [true, false]) {
    it(`${isMac ? 'macOS' : '其他平台'}：菜单里有「关闭窗口」⌘W，点击走 onCloseWindow（由主进程先问渲染进程）`, () => {
      let closed = 0
      const find = (items: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions | undefined => {
        for (const it of items) {
          if (it.id === 'closeWindow') return it
          if (Array.isArray(it.submenu)) {
            const r = find(it.submenu)
            if (r) return r
          }
        }
        return undefined
      }
      const item = find(buildMenuTemplate({ ...handlers, onCloseWindow: () => closed++ }, isMac))
      expect(item?.accelerator).toBe('CmdOrCtrl+W')
      ;(item?.click as () => void)()
      expect(closed).toBe(1)
    })
  }
})

describe('「项目」菜单与 Dock 菜单（D-57）', () => {
  const click = (item: MenuItemConstructorOptions | undefined): void => (item?.click as () => void)()
  const sub = (item: MenuItemConstructorOptions | undefined): MenuItemConstructorOptions[] => (item?.submenu as MenuItemConstructorOptions[]) ?? []

  it('「项目」菜单有「停止项目并关闭窗口」⇧⌘W，原来的 ⌥⌘W 在隐藏项上继续可用；后台项目各有「打开」与「停止项目…」', () => {
    const log: string[] = []
    const h: MenuHandlers = { ...handlers, onStopProjectAndClose: () => log.push('stop-close'), onOpenBackground: (s) => log.push(`open:${s}`), onStopBackground: (s) => log.push(`stop:${s}`) }
    const project = sub(buildMenuTemplate(h, true, [{ slug: 'a', name: 'Alpha' }]).find((m) => m.label === '项目'))
    const stop = project.find((i) => i.label === '停止项目并关闭窗口')
    expect(stop?.accelerator).toBe('CmdOrCtrl+Shift+W')
    click(stop)
    const alt = project.find((i) => i.accelerator === 'CmdOrCtrl+Alt+W')
    expect(alt).toMatchObject({ visible: false, acceleratorWorksWhenHidden: true })
    click(alt)
    const bg = project.find((i) => i.label === 'Alpha（后台运行中）')
    click(sub(bg).find((i) => i.label === '打开'))
    click(sub(bg).find((i) => i.label === '停止项目…'))
    expect(log).toEqual(['stop-close', 'stop-close', 'open:a', 'stop:a'])
  })

  it('没有后台项目时显示禁用的提示项', () => {
    const project = sub(buildMenuTemplate(handlers, true).find((m) => m.label === '项目'))
    expect(project.find((i) => i.label === '没有后台运行中的项目')?.enabled).toBe(false)
  })

  it('Dock 菜单：后台项目在前，最后是新建窗口；没有后台项目时只有新建窗口', () => {
    expect(buildDockMenuTemplate(handlers, []).map((i) => i.label)).toEqual(['新建窗口'])
    const labels = buildDockMenuTemplate(handlers, [{ slug: 'a', name: 'Alpha' }]).map((i) => i.label ?? i.type)
    expect(labels).toEqual(['后台运行中的项目', 'Alpha（后台运行中）', 'separator', '新建窗口'])
  })

  it('帮助菜单有「帮助面板」，点击在详情面板打开帮助（TK-458）', () => {
    let shown = 0
    const tpl = buildMenuTemplate({ ...handlers, onShowHelp: () => shown++ }, true)
    const help = tpl.find((m) => m.role === 'help')
    const item = (help?.submenu as MenuItemConstructorOptions[]).find((i) => i.label === '帮助面板')
    ;(item?.click as () => void)()
    expect(shown).toBe(1)
  })
})
