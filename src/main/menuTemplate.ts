import type { MenuItemConstructorOptions } from 'electron'
import { SHORTCUTS } from '@shared/shortcutRegistry'
import { APP_NAME } from '@shared/version'

export interface MenuHandlers {
  onNewWindow: () => void
  onOpenCost: () => void
  onOpenOverview: () => void
  onOpenSettings: () => void
  onRestart: () => void
  onRestartSessions: () => void
  onShowShortcuts: () => void
}

/** 菜单项的 accelerator 取自快捷键注册表（TK-170），保证列表与菜单一致。 */
function accel(id: string): string {
  const a = SHORTCUTS.find((s) => s.id === id)?.accelerator
  if (!a) throw new Error(`快捷键 ${id} 没有登记 accelerator`)
  return a
}

/** 应用菜单模板（纯数据，便于测试）：文件 / 会话 / 编辑 / 视图 / 窗口 / 帮助。 */
export function buildMenuTemplate(opts: MenuHandlers, isMac: boolean): MenuItemConstructorOptions[] {
  return [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { label: '设置…', accelerator: accel('settings'), click: () => opts.onOpenSettings() },
              { label: '重启 Flagship', click: () => opts.onRestart() },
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
        { label: '新建窗口', accelerator: accel('newWindow'), click: () => opts.onNewWindow() },
        ...(isMac ? [] : [{ label: '设置…', accelerator: accel('settings'), click: () => opts.onOpenSettings() }, { label: '重启 Flagship', click: () => opts.onRestart() }]),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    { label: '会话', submenu: [{ label: '重启全部会话', click: () => opts.onRestartSessions() }] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    {
      label: '窗口',
      submenu: [
        { label: '总览', accelerator: accel('overview'), click: () => opts.onOpenOverview() },
        { label: '成本面板', accelerator: accel('cost'), click: () => opts.onOpenCost() },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [{ role: 'close' as const }])
      ]
    },
    { role: 'help', label: '帮助', submenu: [{ label: '键盘快捷键', accelerator: accel('showShortcuts'), click: () => opts.onShowShortcuts() }] }
  ]
}
