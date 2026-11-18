import { Menu, type MenuItemConstructorOptions } from 'electron'
import { APP_NAME } from '@shared/version'

/** 应用菜单：在系统默认菜单的基础上，"文件"菜单提供"新建窗口"（Cmd/Ctrl+Shift+N）。 */
export function installAppMenu(opts: { onNewWindow: () => void; onOpenCost: () => void; onOpenSettings: () => void; onRestart: () => void; onRestartSessions: () => void }): void {
  const isMac = process.platform === 'darwin'
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => opts.onOpenSettings() },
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
        { label: '新建窗口', accelerator: 'CmdOrCtrl+Shift+N', click: () => opts.onNewWindow() },
        ...(isMac ? [] : [{ label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => opts.onOpenSettings() }, { label: '重启 Flagship', click: () => opts.onRestart() }]),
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
        { label: '成本面板', accelerator: 'CmdOrCtrl+B', click: () => opts.onOpenCost() },
        // 原有的 Cmd+Shift+C 保留：隐藏的菜单项仍然注册 accelerator（TK-154）
        { label: '成本面板（Cmd+Shift+C）', accelerator: 'CmdOrCtrl+Shift+C', visible: false, click: () => opts.onOpenCost() },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [{ role: 'close' as const }])
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
