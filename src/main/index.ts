import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, shell } from 'electron'
import type * as NodePty from 'node-pty'
import { APP_NAME } from '@shared/version'
import { AppController, loadSettings, type AppSettings } from './appController'
import { registerIpc } from './ipc'
import { startMcpServer } from './mcp/mcpServer'
import { resolveAppPaths } from './paths'
import { mergeLoginEnv, resolveLoginEnv } from './session/loginEnv'

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

let mainWindow: BrowserWindow | null = null

const rendererDevUrl = process.env['ELECTRON_RENDERER_URL']
const rendererFile = join(__dirname, '../renderer/index.html')

/** 是否为应用自身页面（dev 服务器同源，或打包后的 renderer/index.html）。 */
function isAppUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (rendererDevUrl) return u.origin === new URL(rendererDevUrl).origin
  return u.protocol === 'file:' && u.pathname === pathToFileURL(rendererFile).pathname
}

/** http(s) 链接交给系统浏览器打开，绝不在带 preload 的窗口里加载外部页面。 */
function openExternally(raw: string): void {
  try {
    const { protocol } = new URL(raw)
    if (protocol === 'http:' || protocol === 'https:') void shell.openExternal(raw)
  } catch {
    // 非法 URL：忽略
  }
}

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
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    openExternally(url)
  })
  if (rendererDevUrl) {
    void win.loadURL(rendererDevUrl)
  } else {
    void win.loadFile(rendererFile)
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
    let controller: AppController | undefined
    let mcp: { close(): Promise<void> } | undefined

    app.on('second-instance', () => {
      if (!mainWindow) return
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    })

    void app.whenReady().then(async () => {
      // node-pty 是按 Electron ABI 重建的原生模块（electron-vite 已外部化）：延迟加载，ABI 不匹配时给出明确报错而不是让主进程崩溃。
      let pty: typeof NodePty
      try {
        pty = await import('node-pty')
      } catch (e) {
        dialog.showErrorBox(
          `${APP_NAME} 无法启动`,
          `加载终端组件 node-pty 失败：${errMsg(e)}\n\n请重新安装依赖（volta run yarn install），确保 node-pty 已按当前 Electron 版本重建。`
        )
        app.quit()
        return
      }
      // Finder 启动时 PATH/LANG 残缺：解析一次登录 shell 环境（不记录任何值），失败回退 process.env 并报错。
      const login = await resolveLoginEnv({ shell: process.env.SHELL })
      const c = new AppController({
        paths,
        settings: appSettings,
        push,
        spawnPty: (file, args, opts) => pty.spawn(file, args, { name: 'xterm-256color', ...opts }),
        baseEnv: mergeLoginEnv(process.env, login.env)
      })
      controller = c
      if (login.warning) c.reportAppError(login.warning)
      else console.log('[环境] 已从登录 shell 解析 PATH/LANG/代理变量')
      try {
        mcp = await startMcpServer({ port: paths.mcpPort, resolve: (p, s, t) => c.resolveMcp(p, s, t) })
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
      registerIpc(c, isAppUrl)
      createWindow()
      void c.openLastProject()
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    })

    app.on('will-quit', () => {
      controller?.dispose()
      void mcp?.close().catch((e: unknown) => console.error('[MCP] 关闭服务失败：', errMsg(e)))
    })
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
