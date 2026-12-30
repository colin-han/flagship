import type { MenuItemConstructorOptions } from 'electron'
import { commandLabel } from '@shared/commandCatalog'
import { SHORTCUTS } from '@shared/shortcutRegistry'
import { APP_NAME } from '@shared/version'

/** 后台运行中（已启动、没有窗口，D-57）的项目 */
export interface BackgroundProject {
  slug: string
  name: string
}

export interface MenuHandlers {
  onNewWindow: () => void
  /** 停止当前窗口的项目，窗口一起关掉（D-57） */
  onStopProjectAndClose: () => void
  /** 打开后台运行中的项目（新开窗口直接挂回） */
  onOpenBackground: (slug: string) => void
  /** 停止后台运行中的项目（有忙碌 agent 时确认） */
  onStopBackground: (slug: string) => void
  onOpenCost: () => void
  onOpenOverview: () => void
  onOpenSettings: () => void
  onRestart: () => void
  onRestartSessions: () => void
  onShowShortcuts: () => void
  /** 帮助 → 欢迎指南：重新打开欢迎页（TK-453） */
  onShowWelcome: () => void
  onShowHelp: () => void
  /** ⌘. / 菜单「项目设置…」：打开 / 关闭当前窗口项目的设置 */
  onToggleProjectSettings: () => void
  /** ⌘W / 菜单「关闭窗口」：应用窗口先问渲染进程（详情面板有焦点时由它取消钉住并关闭面板），否则关窗口（TK-341） */
  onCloseWindow: () => void
}

/** 菜单项的 accelerator 取自快捷键注册表（TK-170），保证列表与菜单一致。 */
function accel(id: string): string {
  const a = SHORTCUTS.find((s) => s.id === id)?.accelerator
  if (!a) throw new Error(`快捷键 ${id} 没有登记 accelerator`)
  return a
}

/** 后台项目的菜单项：每个项目一个子菜单（打开 / 停止项目），标“后台运行中”。 */
function backgroundItems(opts: MenuHandlers, background: readonly BackgroundProject[]): MenuItemConstructorOptions[] {
  return background.map((p) => ({
    label: `${p.name}（后台运行中）`,
    submenu: [
      { label: '打开', click: () => opts.onOpenBackground(p.slug) },
      { label: '停止项目', toolTip: '停止全部 agent 和 Monitor 脚本，下次打开可接着做', click: () => opts.onStopBackground(p.slug) }
    ]
  }))
}

/** Dock 右键菜单（macOS，D-57）：后台运行中的项目 + 新建窗口。 */
export function buildDockMenuTemplate(opts: MenuHandlers, background: readonly BackgroundProject[]): MenuItemConstructorOptions[] {
  const items = backgroundItems(opts, background)
  return [...(items.length > 0 ? [{ label: '后台运行中的项目', enabled: false }, ...items, { type: 'separator' as const }] : []), { label: '新建窗口', click: () => opts.onNewWindow() }]
}

/** 应用菜单模板（纯数据，便于测试）：文件 / 项目 / 会话 / 编辑 / 视图 / 窗口 / 帮助。 */
export function buildMenuTemplate(opts: MenuHandlers, isMac: boolean, background: readonly BackgroundProject[] = []): MenuItemConstructorOptions[] {
  const bg = backgroundItems(opts, background)
  const closeItem: MenuItemConstructorOptions = { id: 'closeWindow', label: commandLabel('closeWindow'), accelerator: accel('closeWindow'), click: () => opts.onCloseWindow() }
  return [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { label: `${commandLabel('settings')}…`, accelerator: accel('settings'), click: () => opts.onOpenSettings() },
              { label: commandLabel('restartApp'), click: () => opts.onRestart() },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ]
          }
        ]
      : []),
    {
      label: '文件',
      submenu: [
        { label: commandLabel('newWindow'), accelerator: accel('newWindow'), click: () => opts.onNewWindow() },
        ...(isMac ? [] : [{ label: `${commandLabel('settings')}…`, accelerator: accel('settings'), click: () => opts.onOpenSettings() }, { label: commandLabel('restartApp'), click: () => opts.onRestart() }]),
        { type: 'separator' },
        isMac ? closeItem : { role: 'quit' }
      ]
    },
    {
      label: '项目',
      submenu: [
        { label: `${commandLabel('projectSettings')}…`, accelerator: accel('projectSettings'), click: () => opts.onToggleProjectSettings() },
        { type: 'separator' },
        { label: commandLabel('stopProject'), toolTip: '停止全部 agent 和 Monitor 脚本，窗口一起关闭，下次打开可接着做', accelerator: accel('stopProjectAndClose'), click: () => opts.onStopProjectAndClose() },
        // 一个菜单项只能有一个快捷键：原来的 ⌥⌘W 放在隐藏项上，继续可用（D-149）
        { label: '停止项目（⌥⌘W）', accelerator: accel('stopProjectAndCloseAlt'), visible: false, acceleratorWorksWhenHidden: true, click: () => opts.onStopProjectAndClose() },
        { type: 'separator' },
        ...(bg.length > 0 ? [{ label: '后台运行中的项目', enabled: false }, ...bg] : [{ label: '没有后台运行中的项目', enabled: false }])
      ]
    },
    { label: '会话', submenu: [{ label: commandLabel('restartSessions'), click: () => opts.onRestartSessions() }] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    {
      label: '窗口',
      submenu: [
        { label: commandLabel('overview'), accelerator: accel('overview'), click: () => opts.onOpenOverview() },
        { label: commandLabel('status'), accelerator: accel('cost'), click: () => opts.onOpenCost() },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [closeItem])
      ]
    },
    { role: 'help', label: '帮助', submenu: [{ label: commandLabel('help'), click: () => opts.onShowHelp() }, { label: commandLabel('welcome'), click: () => opts.onShowWelcome() }, { label: commandLabel('shortcuts'), accelerator: accel('showShortcuts'), click: () => opts.onShowShortcuts() }] }
  ]
}
