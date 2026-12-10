import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron'
import { IPC_PUSH } from '@shared/ipc/channels'
import { MAC_TRAFFIC_LIGHTS, OVERLAY_COLORS, TITLE_BAR_HEIGHT } from '@shared/titleBar'

/**
 * 隐藏系统标题栏、保留系统窗口按钮的窗口选项（TK-494）：渲染层自绘 header。
 * macOS 用 hiddenInset 保留左上红黄绿按钮；其他平台用 titleBarOverlay 保留右上系统按钮。
 */
export function titleBarWindowOptions(platform: NodeJS.Platform): Pick<BrowserWindowConstructorOptions, 'titleBarStyle' | 'trafficLightPosition' | 'titleBarOverlay'> {
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { ...MAC_TRAFFIC_LIGHTS } }
  return { titleBarStyle: 'hidden', titleBarOverlay: { ...OVERLAY_COLORS, height: TITLE_BAR_HEIGHT } }
}

/** 把窗口的全屏状态推给渲染层（TK-494）：进入 / 退出全屏时推送，页面加载完成后再推一次当前状态。 */
export function watchFullScreen(win: BrowserWindow): void {
  const push = (): void => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC_PUSH.windowFullScreen, win.isFullScreen())
  }
  win.on('enter-full-screen', push)
  win.on('leave-full-screen', push)
  win.webContents.on('did-finish-load', push)
}
