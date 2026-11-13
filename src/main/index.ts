import { join } from 'node:path'
import { app, BrowserWindow, dialog } from 'electron'
// node-pty 是按 Electron ABI 重建的原生模块：已由 electron-vite 外部化，只在主进程加载。
import { spawn as ptySpawn } from 'node-pty'
import { APP_NAME } from '@shared/version'
import { AppController, loadSettings, type AppSettings } from './appController'
import { registerIpc } from './ipc'
import { startMcpServer } from './mcp/mcpServer'
import { resolveAppPaths } from './paths'

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: APP_NAME,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  mainWindow = win
  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  win.on('page-title-updated', (e) => e.preventDefault())
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
}

function push(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, ...args)
  }
}

const appDataDir = app.getPath('appData')
const basePaths = resolveAppPaths({ appDataDir, isPackaged: app.isPackaged })
let settings: AppSettings | undefined
try {
  settings = loadSettings(basePaths.dataDir)
} catch (e) {
  dialog.showErrorBox(`${APP_NAME} 无法启动`, `读取设置失败：${errMsg(e)}`)
  app.exit(1)
}

if (settings) {
  const paths = resolveAppPaths({ appDataDir, isPackaged: app.isPackaged, settings })
  // 单实例锁按 userData 生效：dev/prod 数据目录不同，互不影响。必须在申请锁之前设置。
  app.setPath('userData', paths.dataDir)

  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    const appSettings = settings
    const controller = new AppController({
      paths,
      settings: appSettings,
      push,
      spawnPty: (file, args, opts) => ptySpawn(file, args, { name: 'xterm-256color', ...opts })
    })
    let mcp: { close(): Promise<void> } | undefined

    app.on('second-instance', () => {
      if (!mainWindow) return
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    })

    void app.whenReady().then(async () => {
      try {
        mcp = await startMcpServer({ port: paths.mcpPort, resolve: (p, s, t) => controller.resolveMcp(p, s, t) })
        console.log(`[MCP] 服务已监听 127.0.0.1:${paths.mcpPort}`)
      } catch (e) {
        dialog.showErrorBox(
          `${APP_NAME} 无法启动`,
          `MCP 服务无法监听 127.0.0.1:${paths.mcpPort}：${errMsg(e)}\n\n` +
            `端口可能已被占用。可在 ${join(paths.dataDir, 'settings.json')} 中通过 "mcpPort" 修改端口。`
        )
        app.quit()
        return
      }
      registerIpc(controller)
      createWindow()
      void controller.openLastProject()
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    })

    app.on('will-quit', () => {
      controller.dispose()
      void mcp?.close().catch((e: unknown) => console.error('[MCP] 关闭服务失败：', errMsg(e)))
    })
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
