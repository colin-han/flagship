import { Menu, type MenuItemConstructorOptions } from 'electron'
import { APP_NAME } from '@shared/version'

/** 应用菜单：在系统默认菜单的基础上，"文件"菜单提供"新建窗口"（Cmd/Ctrl+Shift+N）。 */
export function installAppMenu(opts: { onNewWindow: () => void }): void {
  const isMac = process.platform === 'darwin'
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const, label: APP_NAME }] : []),
    {
      label: '文件',
      submenu: [
        { label: '新建窗口', accelerator: 'CmdOrCtrl+Shift+N', click: () => opts.onNewWindow() },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
