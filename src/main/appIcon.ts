import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 开发模式（未打包）下 Dock 显示的图标路径：打包版由 electron-builder 把 resources/icon.icns 放进 app 包，
 * 只有 dev 才需要手动设置同一图形的 png。不在 macOS、或图标文件不存在时返回 undefined。
 */
export function devDockIconPath(opts: { isPackaged: boolean; platform: NodeJS.Platform; appPath: string; exists?: (p: string) => boolean }): string | undefined {
  if (opts.isPackaged || opts.platform !== 'darwin') return undefined
  const icon = join(opts.appPath, 'resources', 'icon.png')
  return (opts.exists ?? existsSync)(icon) ? icon : undefined
}
