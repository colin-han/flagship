import { Menu } from 'electron'
import { buildMenuTemplate, type BackgroundProject, type MenuHandlers } from './menuTemplate'

/** 应用菜单：在系统默认菜单的基础上增加"新建窗口"、成本面板、设置、键盘快捷键等（模板见 menuTemplate.ts）。 */
export function installAppMenu(opts: MenuHandlers, background: readonly BackgroundProject[] = []): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(opts, process.platform === 'darwin', background)))
}
