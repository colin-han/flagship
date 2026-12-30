import './health/threadpool' // 必须最先：设置线程池大小
import type { ModelProviderMigration } from './settings'
import { readDaemonLogTail } from './session/daemonLog'
import { spawn as spawnProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, Menu, nativeImage, net, Notification, powerMonitor, powerSaveBlocker, protocol, safeStorage, screen, shell } from 'electron'
import { ARTIFACT_SCHEME, serveArtifact } from './artifacts/protocol'
import type * as NodePty from 'node-pty'
import { IPC_PUSH } from '@shared/ipc'
import { APP_NAME, BUILD_COMMIT } from '@shared/version'
import { titleBarWindowOptions, watchFullScreen } from './windowChrome'
import { NEW_PROJECT_HASH } from '@shared/startupIntent'
import { devDockIconPath } from './appIcon'
import { initialTransientStates, onProjectFocus, stepTransient, type TransientEvent, type TransientKind } from './transientWindows'
import { AppController, loadSettings, type AppSettings, type WindowGeometry, type WindowHost } from './appController'
import { LOCAL_NETWORK_SETTINGS_URL } from './network/gateway'
import { buildCloseDialog, CloseCoordinator, type CloseChoice } from './closeFlow'
import { fitBounds, type DisplayInfo } from './windowBounds'
import { installAppMenu } from './appMenu'
import { buildDockMenuTemplate, type BackgroundProject, type MenuHandlers } from './menuTemplate'
import { createToggleGuard, isProjectSettingsKey, isSearchKey, isShortcutsKey } from './shortcutsKey'
import { registerIpc } from './ipc'
import { baseWebPreferences, recoverFrames } from './windowFrames'
import { attachContextMenu } from './contextMenu'
import { startMcpServer } from './mcp/mcpServer'
import { writeCliAccess } from './external/access'
import { resolveAppDataRoot, resolveAppPaths } from './paths'
import { installE2eDialogStubs, installE2ePipeGuard, isE2eHeadless, isE2eMode } from './e2eMode'
import { createOAuthUsageProvider } from './quotaOAuthProvider'
import { mergeLoginEnv, resolveLoginEnv } from './session/loginEnv'
import { inspectAppLocation, bundleOf } from './update/appLocation'
import { StartupLog } from './startupLog'
import { writeLaunchOk } from './update/launchState'
import { clearOverlays, overlayRoot, resolveOverlay } from './update/hotUpdate'
import { HangGuard, hangReportText, takeHangReport } from './health/hangGuard'
import { HealthMonitor } from './health/healthMonitor'
import { PtyDrain } from './session/ptyDrain'

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** windowId（webContents.id）→ 窗口；每个窗口至多绑定一个项目。 */
const windows = new Map<number, BrowserWindow>()
/** ⌘W 等待渲染进程回答的窗口（TK-341）：超时没回答（渲染进程卡死 / 未加载）就直接关窗口，保证 ⌘W 不会无响应 */
const pendingCloseRequests = new Map<number, NodeJS.Timeout>()
const CLOSE_REQUEST_TIMEOUT_MS = 1500
/** 状态窗口（单例；不在 windows 里，所以不参与项目窗口的关闭 / 停 agent / 恢复逻辑）。 */
/** 独立的辅助窗口（状态窗口 / 总览）：同一个 renderer 包用 hash 区分，全局单实例，位置 / 大小单独持久化。 */
const auxWindows = new Map<'cost' | 'overview', BrowserWindow>()
const auxList = (): BrowserWindow[] => [...auxWindows.values()]
/** 过渡窗口（总览 TK-312、状态窗口 TK-318）的焦点状态；切换到项目窗口时据此自动关闭它们。 */
let transientStates = initialTransientStates()
/** 正由程序关闭总览（过渡关闭）：此时不走 TK-303 的“关闭总览 = Cmd+Q”确认。 */
let overviewClosingAutomatically = false
/** 最近获得焦点的窗口，second-instance 时聚焦它。 */
let lastFocusedId: number | undefined
/** 快捷键列表切换去重（按键拦截与菜单 accelerator 不会一次按键切换两次） */
const shortcutsToggleOnce = createToggleGuard(() => Date.now())
function toggleShortcuts(id: number): void {
  if (shortcutsToggleOnce(id)) windowHost.send(id, IPC_PUSH.toggleShortcuts)
}
/** ⌘. 切换项目设置去重（同上） */
const projectSettingsToggleOnce = createToggleGuard(() => Date.now())
function toggleProjectSettings(id: number): void {
  if (projectSettingsToggleOnce(id)) windowHost.send(id, IPC_PUSH.toggleProjectSettings)
}
let controller: AppController | undefined
/** 关闭 / 退出 / 重启的统一流程（controller 就绪后创建） */
let coordinator: CloseCoordinator | undefined
/** 打开着的终端：退出前先结束它们（见 PtyDrain） */
const ptys = new PtyDrain()
/** 启动健康标记：MCP 已监听且首个窗口加载完成后写 launch-ok，回滚守护据此判断新版本是否启动成功。 */
const launch = { mcpUp: false, windowLoaded: false, written: false, dataDir: '' }

function maybeWriteLaunchOk(): void {
  if (launch.written || !launch.mcpUp || !launch.windowLoaded || BUILD_COMMIT === 'unknown') return
  launch.written = true
  writeLaunchOk(launch.dataDir, BUILD_COMMIT).catch((e: unknown) => console.error('[更新] 写入 launch-ok 失败：', errMsg(e)))
}

const rendererDevUrl = process.env['ELECTRON_RENDERER_URL']
const rendererFile = join(__dirname, '../renderer/index.html')
/** 数据目录（热更新 overlay 所在）；paths 解析后设置。 */
let dataDir: string | undefined

/** 当前使用的 renderer 入口：热更新 overlay 有效就用它，否则是 app 包自带的。 */
function rendererEntry(): { file: string; overlay: boolean } {
  const ov = dataDir === undefined ? undefined : resolveOverlay(dataDir, BUILD_COMMIT)
  return ov ? { file: join(ov.dir, 'index.html'), overlay: true } : { file: rendererFile, overlay: false }
}

/**
 * 在窗口里加载 renderer（热更新 overlay 优先）。overlay 加载失败（did-fail-load / 文件缺失）时清除 overlay，
 * 回退到 app 包自带的 renderer，并记录错误（TK-181）。
 */
function loadRenderer(win: BrowserWindow, hash?: string): void {
  const { file, overlay } = rendererEntry()
  const opts = hash ? { hash } : undefined
  if (!overlay) {
    void win.loadFile(file, opts)
    return
  }
  const onFail = (_e: Electron.Event, code: number, desc: string, url: string, isMainFrame: boolean): void => {
    if (!isMainFrame) return
    win.webContents.off('did-fail-load', onFail)
    console.error(`[热更新] overlay 加载失败（${desc}，错误码 ${code}，${url}），回退到 app 自带的界面`)
    if (dataDir !== undefined) void clearOverlays(dataDir).catch((e: unknown) => console.error('[热更新] 清除 overlay 失败：', errMsg(e)))
    if (!win.isDestroyed()) void win.loadFile(rendererFile, opts)
  }
  win.webContents.on('did-fail-load', onFail)
  win.webContents.once('did-finish-load', () => win.webContents.off('did-fail-load', onFail))
  win.loadFile(file, opts).catch((e: unknown) => console.error('[热更新] 加载 overlay 抛出异常：', errMsg(e)))
}

/** 热更新生效：所有窗口按各自当前的 hash 重新加载 renderer（会话与 app 都不重启；草稿已持久化，TK-68）。 */
function reloadRenderers(): void {
  for (const win of [...windows.values(), ...auxList()]) {
    if (win.isDestroyed()) continue
    let hash: string | undefined
    try {
      hash = new URL(win.webContents.getURL()).hash.slice(1) || undefined
    } catch {
      hash = undefined
    }
    loadRenderer(win, hash)
  }
}

/** 是否为应用自身页面（dev 服务器同源，或打包后的 renderer/index.html）。 */
function isAppUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (rendererDevUrl) return u.origin === new URL(rendererDevUrl).origin
  if (u.protocol !== 'file:') return false
  if (u.pathname === pathToFileURL(rendererFile).pathname) return true
  // 热更新 overlay：<数据目录>/renderer-overlay/<提交>/index.html
  return dataDir !== undefined && u.pathname.startsWith(pathToFileURL(overlayRoot(dataDir)).pathname + '/') && u.pathname.endsWith('/index.html')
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

const toDisplayInfo = (d: Electron.Display): DisplayInfo => ({ id: d.id, workArea: d.workArea })

/** 窗口当前的位置 / 大小 / 显示状态（用未最大化时的边界，恢复后再最大化）。 */
function captureGeometry(win: BrowserWindow): WindowGeometry {
  const bounds = win.getNormalBounds()
  return {
    bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
    displayId: screen.getDisplayMatching(win.getBounds()).id
  }
}

/** 遮挡误判兜底（TK-80）：获得焦点 / 显示时检查渲染器是否被判为 hidden，是则 invalidate，仍无效再 hide()/show()。所有窗口共用。 */
function guardFrames(win: BrowserWindow, id: number): void {
  if (e2eHeadless) return // 无打扰模式窗口本就不可见：兜底的 hide()/show() 会把窗口弹出来
  let recovering = false // 恢复过程中 hide()/show() 会再触发 show 事件：不重入
  const checkFrames = (): void => {
    if (win.isDestroyed() || recovering) return
    recovering = true
    void recoverFrames({
      getState: async () => ({
        windowVisible: win.isVisible(),
        minimized: win.isMinimized(),
        rendererVisibility: await win.webContents.executeJavaScript('document.visibilityState').then(
          (v: unknown) => (typeof v === 'string' ? v : undefined),
          () => undefined
        )
      }),
      invalidate: () => win.webContents.invalidate(),
      hideShow: () => {
        if (win.isDestroyed()) return
        win.hide()
        win.show()
      },
      log: (m) => console.warn(`[窗口 ${id}] ${m}`)
    })
      .catch((e: unknown) => console.error('[窗口] 出帧恢复失败：', e instanceof Error ? e.message : String(e)))
      // 冷却 5 秒：恢复后仍 hidden 时不至于反复 hide/show。
      .finally(() => setTimeout(() => (recovering = false), 5000))
  }
  win.on('focus', checkFrames)
  win.on('show', checkFrames)
}

/** 端到端测试的无打扰模式（窗口不显示、不抢焦点、不发通知；见 e2eMode.ts）。 */
const e2eHeadless = isE2eHeadless(process.env)
// e2e 模式：原生对话框装默认桩（自动确认），避免隐藏窗口里的确认框卡住测试（TK-445）
installE2eDialogStubs(dialog)
// e2e 模式：跑测试的进程被中止后直接退出，不弹 write EPIPE 报错框
installE2ePipeGuard([process.stdout, process.stderr], () => app.exit(0))
// e2e 用 app.exit(0) 直接退出，不经过 before-quit：让测试辅助先收尾终端，避免退出时崩溃
if (isE2eMode(process.env)) Object.assign(globalThis, { flagshipDrainPtys: () => ptys.drain() })

/** 新建一个窗口（显示项目选择/新建界面），返回窗口编号；传入保存的几何信息时恢复位置与大小（屏幕外则回落主屏居中）。 */
function createWindow(geometry?: WindowGeometry, opts: { intent?: 'new-project' } = {}): number {
  const placed = geometry
    ? fitBounds(geometry, screen.getAllDisplays().map(toDisplayInfo), toDisplayInfo(screen.getPrimaryDisplay()))
    : undefined
  const win = new BrowserWindow({
    ...(placed ?? { width: 1280, height: 800 }),
    title: APP_NAME,
    ...titleBarWindowOptions(process.platform),
    show: !e2eHeadless,
    paintWhenInitiallyHidden: true,
    webPreferences: baseWebPreferences(join(__dirname, '../preload/index.js'))
  })
  // 窗口销毁后 webContents 不可再访问，先记下编号。页面重载或渲染进程崩溃重建后编号会变（TK-51 自愈），用 let 便于闭包跟随。
  let id = win.webContents.id
  windows.set(id, win)
  lastFocusedId = id
  // 绑定自愈（TK-51）：页面重载或渲染进程崩溃重建后 webContents.id 会变，窗口绑定与窗口表都按旧编号记录，
  // 渲染层重新初始化时全部报「此窗口尚未打开项目」，界面回到「还没有打开的项目」。
  // 每次页面就绪（dom-ready，早于渲染层完成初始化）时检查身份：变了就把窗口表与绑定迁到新编号，
  // 绑定迁移会向渲染层重新推送项目状态（渲染层首查可能为空，靠这条推送恢复界面）。
  win.webContents.on('dom-ready', () => {
    if (win.isDestroyed()) return
    const newId = win.webContents.id
    if (newId === id) return
    const oldId = id
    id = newId
    windows.delete(oldId)
    windows.set(newId, win)
    if (lastFocusedId === oldId) lastFocusedId = newId
    controller?.migrateWindowBinding(oldId, newId)
  })
  if (geometry?.isMaximized) win.maximize()
  if (geometry?.isFullScreen) win.setFullScreen(true)
  controller?.noteWindowFocus(id)
  controller?.setWindowGeometry(id, captureGeometry(win))
  onProjectWindowFocused() // 新开的项目窗口即获得焦点：总览（若已加载）随之过渡关闭（TK-312）
  // 移动 / 缩放 / 最大化 / 全屏：防抖保存窗口状态（重启与崩溃后据此恢复）。
  let geoTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleGeometry = (): void => {
    clearTimeout(geoTimer)
    geoTimer = setTimeout(() => {
      if (!win.isDestroyed()) controller?.setWindowGeometry(id, captureGeometry(win))
    }, 400)
  }
  guardFrames(win, id)
  attachContextMenu(win)
  watchFullScreen(win)
  win.on('resize', scheduleGeometry)
  win.on('move', scheduleGeometry)
  win.on('maximize', scheduleGeometry)
  win.on('unmaximize', scheduleGeometry)
  win.on('enter-full-screen', scheduleGeometry)
  win.on('leave-full-screen', scheduleGeometry)
  // 关闭窗口只关窗口，项目在后台继续运行（D-57）；经 coordinator 统一处理（退出 / 重启进行中时直接放行）。
  win.on('close', (e) => {
    if (coordinator?.shouldIntercept(id)) {
      e.preventDefault()
      void coordinator.requestCloseWindow(id)
    }
  })
  // ⌘/ 直接在主进程拦截（TK-173 / TK-174）：不依赖菜单 accelerator，输入框聚焦时也能用。
  win.webContents.on('before-input-event', (e, input) => {
    const isMac = process.platform === 'darwin'
    if (isSearchKey(input, isMac)) {
      e.preventDefault()
      windowHost.send(id, IPC_PUSH.openSearch)
      return
    }
    if (isProjectSettingsKey(input, isMac)) {
      e.preventDefault()
      toggleProjectSettings(id)
      return
    }
    if (!isShortcutsKey(input, isMac)) return
    e.preventDefault()
    toggleShortcuts(id)
  })
  win.webContents.once('did-finish-load', () => {
    launch.windowLoaded = true
    maybeWriteLaunchOk()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    openExternally(url)
  })
  // 菜单"新建窗口"带 new-project 意图：renderer 加载完项目列表后直接打开新建项目表单（恢复窗口 / 打开已有项目不带）。
  const hash = opts.intent === 'new-project' ? NEW_PROJECT_HASH.slice(1) : undefined
  if (rendererDevUrl) {
    void win.loadURL(hash ? `${rendererDevUrl}#${hash}` : rendererDevUrl)
  } else {
    loadRenderer(win, hash)
  }
  win.on('page-title-updated', (e) => e.preventDefault())
  win.on('focus', () => {
    lastFocusedId = id
    controller?.noteWindowFocus(id)
    onProjectWindowFocused()
  })
  win.on('closed', () => {
    windows.delete(id)
    if (lastFocusedId === id) lastFocusedId = undefined
    controller?.forgetWindow(id)
    controller?.windowClosed(id)
    // 非 macOS：最后一个项目窗口关闭后，状态窗口 / 总览不应单独撑住整个 app。
    if (windows.size === 0 && process.platform !== 'darwin') for (const w of auxList()) if (!w.isDestroyed()) w.close()
  })
  return id
}

interface AuxWindowSpec {
  kind: 'cost' | 'overview'
  title: string
  size: { width: number; height: number }
  restore: () => Promise<WindowGeometry | undefined>
  save: (geometry: WindowGeometry) => void
  /** 窗口关闭时的额外清理（状态窗口要取消订阅） */
  onClosed?: (id: number) => void
  /** close 事件：返回 true 表示拦截（总览在项目窗口都关闭后等同退出，D-57） */
  onClose?: () => boolean
  /** 窗口刚创建（还没加载）/ 页面加载完成 */
  onCreated?: () => void
  onLoaded?: () => void
}

/** 打开（或聚焦）辅助窗口：已打开只聚焦；位置 / 大小防抖保存，下次恢复（屏幕外回落主屏）。 */
async function openAuxWindow(spec: AuxWindowSpec): Promise<void> {
  const existing = auxWindows.get(spec.kind)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    if (!e2eHeadless) existing.show()
    existing.focus()
    return
  }
  const geometry = await spec.restore()
  const placed = geometry ? fitBounds(geometry, screen.getAllDisplays().map(toDisplayInfo), toDisplayInfo(screen.getPrimaryDisplay())) : undefined
  const again = auxWindows.get(spec.kind)
  if (again && !again.isDestroyed()) return // 等待读取状态期间已被另一次调用创建
  const win = new BrowserWindow({
    ...(placed ?? spec.size),
    title: `${APP_NAME} — ${spec.title}`,
    ...titleBarWindowOptions(process.platform),
    show: !e2eHeadless,
    paintWhenInitiallyHidden: true,
    webPreferences: baseWebPreferences(join(__dirname, '../preload/index.js'))
  })
  auxWindows.set(spec.kind, win)
  spec.onCreated?.()
  const id = win.webContents.id
  guardFrames(win, id)
  attachContextMenu(win)
  watchFullScreen(win)
  win.webContents.once('did-finish-load', () => spec.onLoaded?.())
  if (geometry?.isMaximized) win.maximize()
  let geoTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleGeometry = (): void => {
    clearTimeout(geoTimer)
    geoTimer = setTimeout(() => {
      if (!win.isDestroyed()) spec.save(captureGeometry(win))
    }, 400)
  }
  win.on('resize', scheduleGeometry)
  win.on('move', scheduleGeometry)
  win.on('maximize', scheduleGeometry)
  win.on('unmaximize', scheduleGeometry)
  win.on('close', (e) => {
    if (spec.onClose?.()) e.preventDefault()
  })
  win.on('closed', () => {
    clearTimeout(geoTimer)
    if (auxWindows.get(spec.kind) === win) auxWindows.delete(spec.kind)
    spec.onClosed?.(id)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    openExternally(url)
  })
  win.on('page-title-updated', (e) => e.preventDefault())
  if (rendererDevUrl) void win.loadURL(`${rendererDevUrl}#${spec.kind}`)
  else loadRenderer(win, spec.kind)
}

/** 打开（或聚焦）状态窗口：同一个 renderer 包，用 #cost 区分；位置 / 大小单独持久化。 */
const openCostWindow = (): Promise<void> =>
  openAuxWindow({
    kind: 'cost',
    title: '状态窗口',
    size: { width: 1100, height: 760 },
    restore: async () => controller?.costWindowToRestore(),
    save: (g) => controller?.setCostWindowGeometry(g),
    onCreated: () => dispatchTransient('cost', 'opened'),
    onLoaded: () => dispatchTransient('cost', 'loaded'),
    onClosed: (id) => {
      dispatchTransient('cost', 'closed')
      controller?.windowClosed(id) // 取消成本订阅
    }
  })

/** 打开（或聚焦）跨项目总览（TK-252）：#overview；位置 / 大小单独持久化；关闭后 broadcast 不再推送给它。 */
const openOverviewWindow = (): Promise<void> =>
  openAuxWindow({
    kind: 'overview',
    title: '总览',
    size: { width: 1200, height: 800 },
    restore: async () => controller?.overviewWindowToRestore(),
    save: (g) => controller?.setOverviewWindowGeometry(g),
    onCreated: () => dispatchTransient('overview', 'opened'),
    onLoaded: () => dispatchTransient('overview', 'loaded'),
    onClosed: () => dispatchTransient('overview', 'closed'),
    // 项目窗口都关了、仍有后台项目：关闭总览等同 Cmd+Q（总是确认；取消则保留总览）。
    // 过渡关闭（TK-312）是程序关闭，不走这里的确认。
    onClose: () => {
      if (overviewClosingAutomatically) return false
      if (!coordinator?.shouldInterceptOverviewClose()) return false
      void coordinator.requestQuit({ alwaysConfirm: true })
      return true
    }
  })

/** 推进某个过渡窗口的状态机（TK-312 / TK-318）。 */
function dispatchTransient(kind: TransientKind, event: TransientEvent): void {
  transientStates = stepTransient(transientStates, kind, event).states
}

/** 任一项目窗口获得焦点：已加载完成的过渡窗口（总览、状态窗口）自动关闭（程序关闭，不弹确认；其他窗口 / app 获得焦点不触发）。 */
function onProjectWindowFocused(): void {
  const r = onProjectFocus(transientStates)
  transientStates = r.states
  for (const kind of r.close) {
    const win = auxWindows.get(kind)
    if (!win || win.isDestroyed()) continue
    if (kind === 'overview') overviewClosingAutomatically = true
    try {
      win.close()
    } finally {
      overviewClosingAutomatically = false
    }
  }
}

function focusWindow(id: number): void {
  const win = windows.get(id)
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  if (!e2eHeadless) win.show() // 无打扰模式不显示窗口；focus() 对不可见窗口不会激活应用
  win.focus()
  // 程序化聚焦项目窗口（总览跳转、菜单、⌃数字）也算“切换到项目窗口”（TK-312）；OS 的 focus 事件在无打扰模式下不一定到达。
  onProjectWindowFocused()
}

/** 启动时判定一次运行位置。 */
const appLocation = inspectAppLocation(
  { packaged: app.isPackaged, bundlePath: app.isPackaged ? bundleOf(app.getPath('exe')) : '' },
  { installDirs: ['/Applications', join(homedir(), 'Applications')] }
)

/** 退出当前实例，等它真正退出后再打开另一个 .app（单实例锁按 userData，必须先退出）。 */
function switchToApp(appPath: string): void {
  const opener = 'pid=$1; target=$2; i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 120 ]; do sleep 0.5; i=$((i+1)); done; open -n "$target"'
  const child = spawnProcess('/bin/sh', ['-c', opener, 'sh', String(process.pid), appPath], { detached: true, stdio: 'ignore' })
  child.unref()
  if (coordinator) void coordinator.requestQuit()
  else app.quit()
}

function relaunchNow(): void {
  app.relaunch()
  app.quit()
}

/** 退出时有 agent 忙碌的汇总确认框（含后台运行的项目）。 */
async function confirmClose(infos: Parameters<typeof buildCloseDialog>[0]): Promise<CloseChoice> {
  const d = buildCloseDialog(infos)
  const win = BrowserWindow.getFocusedWindow() ?? (lastFocusedId === undefined ? undefined : windows.get(lastFocusedId))
  const options: Electron.MessageBoxOptions = { type: 'warning', message: d.message, detail: d.detail, buttons: d.buttons, defaultId: d.defaultId, cancelId: d.cancelId }
  const r = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
  return r.response === 0 ? 'stop' : r.response === 2 ? 'keep' : 'cancel'
}

const windowHost: WindowHost = {
  send(id, channel, ...args) {
    const win = windows.get(id) ?? auxList().find((w) => !w.isDestroyed() && w.webContents.id === id)
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
  },
  broadcast(channel, ...args) {
    for (const win of [...windows.values(), ...auxList()]) {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args)
    }
  },
  openCostWindow: () => void openCostWindow(),
  openOverviewWindow: () => void openOverviewWindow(),
  runMenuCommand: (id) => {
    if (id === 'newWindow') menuHandlers?.onNewWindow()
    else if (id === 'closeWindow') menuHandlers?.onCloseWindow()
    else menuHandlers?.onRestart()
  },
  openNewProjectWindow: () => void createWindow(undefined, { intent: 'new-project' }),
  openLocalNetworkSettings: () => {
    if (process.platform === 'darwin' && process.env.FLAGSHIP_E2E !== '1') void shell.openExternal(LOCAL_NETWORK_SETTINGS_URL)
  },
  focus: focusWindow,
  exists: (id) => {
    const win = windows.get(id)
    return win !== undefined && !win.isDestroyed()
  },
  confirm: async (id, opts) => {
    const win = id === undefined ? undefined : (windows.get(id) ?? auxList().find((w) => !w.isDestroyed() && w.webContents.id === id))
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      message: opts.message,
      detail: opts.detail,
      buttons: [opts.confirmLabel, '取消'],
      defaultId: 0,
      cancelId: 1
    }
    const r = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    return r.response === 0
  },
  anyVisible: () => [...windows.values()].some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized()),
  isFocused: (id) => {
    const win = windows.get(id)
    return win !== undefined && !win.isDestroyed() && win.isFocused()
  },
  createWindow,
  reloadRenderers,
  notify: ({ title, body, onClick }) => {
    if (e2eHeadless || !Notification.isSupported()) return
    const n = new Notification({ title, body })
    n.on('click', onClick)
    n.show()
  },
  // 自动更新的重启：与"重启 Flagship"同一条路径，不停止 agent，窗口状态保存后恢复。
  relaunch: () => {
    if (coordinator) void coordinator.requestRestart('update-restart')
    else relaunchNow()
  },
  openPath: (path) => void shell.openPath(path),
  revealPath: (path) => shell.showItemInFolder(path),
  closeReply: (id, handled) => {
    const t = pendingCloseRequests.get(id)
    if (t === undefined) return // 已超时由主进程关掉 / 没有进行中的请求
    clearTimeout(t)
    pendingCloseRequests.delete(id)
    if (!handled) windowHost.closeWindow?.(id)
  },
  closeWindow: (id) => {
    const win = windows.get(id)
    if (!win || win.isDestroyed()) return
    if (coordinator) void coordinator.requestCloseWindow(id)
    else win.close()
  },
  onBackgroundProjects: (projects) => {
    backgroundList = projects
    refreshMenus()
  },
  switchTo: switchToApp,
  onWindowProject(id, project) {
    const win = windows.get(id)
    if (win && !win.isDestroyed()) win.setTitle(project ? `${APP_NAME} — ${project.name}` : APP_NAME)
  }
}

/** 应用菜单的处理函数（controller 就绪后设置）与当前后台运行中的项目：变化时重建应用菜单与 Dock 菜单（D-57）。 */
let menuHandlers: MenuHandlers | undefined
let backgroundList: BackgroundProject[] = []
function refreshMenus(): void {
  if (!menuHandlers) return
  installAppMenu(menuHandlers, backgroundList)
  if (process.platform === 'darwin' && !e2eHeadless) app.dock?.setMenu(Menu.buildFromTemplate(buildDockMenuTemplate(menuHandlers, backgroundList)))
}

const appDataDir = resolveAppDataRoot(process.env, app.getPath('appData'))
const basePaths = resolveAppPaths({ appDataDir, isPackaged: app.isPackaged })
let settings: AppSettings | undefined
/** settings.json 里历史遗留的不合法 profile 变量名（TK-206）：控制器创建后迁移（值写入密钥库、清理落盘） */
let envMigration: ModelProviderMigration | undefined
try {
  settings = loadSettings(basePaths.dataDir, (m) => {
    envMigration = m
  })
} catch (e) {
  dialog.showErrorBox(`${APP_NAME} 无法启动`, `读取设置失败：${errMsg(e)}`)
  app.exit(1)
}

if (settings) {
  const paths = resolveAppPaths({ appDataDir, isPackaged: app.isPackaged, settings })
  dataDir = paths.dataDir
  // 启动耗时记录（TK-227）：t0 = 进程启动时间；写 logs/startup-<时间>.log，只留最近 10 份
  const startup = new StartupLog({ dir: join(paths.dataDir, 'logs'), t0: Date.now() - Math.round(process.uptime() * 1000) })
  startup.mark('进程已启动、设置已读取')
  // 单实例锁按 userData 生效：dev/prod 数据目录不同，互不影响。必须在申请锁之前设置。
  app.setPath('userData', paths.dataDir)

  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    const appSettings = settings
    let mcp: { close(): Promise<void> } | undefined
    // 卡死守护与平时留痕（TK-564）。e2e 默认不启动守护，专门的用例用 FLAGSHIP_HANG_GUARD=1 打开
    const guard = new HangGuard({
      script: app.isPackaged ? join(process.resourcesPath, 'bin', 'hang-guard.sh') : join(__dirname, '../../resources/bin/hang-guard.sh'),
      dataDir: paths.dataDir,
      appPath: app.isPackaged ? appLocation.bundlePath : undefined,
      relaunch: [process.execPath, ...process.argv.slice(1)],
      onError: (m) => console.error(`[守护] ${m}`)
    })
    const refreshGuard = (): void => guard.refresh(appSettings.hangGuard !== false && (!isE2eMode(process.env) || process.env.FLAGSHIP_HANG_GUARD === '1'))
    const health = new HealthMonitor({ dataDir: paths.dataDir, busy: () => controller?.isUpdatingOrReleasing() ?? false, terminals: () => ptys.size, onLog: refreshGuard })
    try {
      health.start()
      refreshGuard()
    } catch (e) {
      console.error('[守护] 启动失败：', errMsg(e))
    }

    app.on('second-instance', () => {
      const id = lastFocusedId ?? [...windows.keys()].at(-1)
      if (id === undefined) {
        if (controller) createWindow()
        return
      }
      focusWindow(id)
    })

    // Artifact 预览协议（TK-339）：必须在 ready 之前声明为标准 / 安全协议（相对路径的 js / css / 图片才能按目录解析）
    protocol.registerSchemesAsPrivileged([{ scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }])
    void app.whenReady().then(async () => {
      startup.mark('Electron app ready')
      // 只允许读取文档资源目录内的文件（越界返回 403）；controller 未就绪时返回 404
      protocol.handle(ARTIFACT_SCHEME, (req) => serveArtifact(req.url, async (slug, docId) => (docId.startsWith('discussion:') ? controller?.discussionTopicBaseDir(slug, docId) : docId.startsWith('file:') ? controller?.projectFileBaseDir(slug, docId) : undefined)))
      // dev 模式下 Dock 显示同一个帆船图标（打包版使用 app 包里的 icon.icns）。
      const dockIcon = devDockIconPath({ isPackaged: app.isPackaged, platform: process.platform, appPath: app.getAppPath() })
      if (dockIcon) app.dock?.setIcon(dockIcon)
      if (e2eHeadless) app.dock?.hide()
      // node-pty 是按 Electron ABI 重建的原生模块（electron-vite 已外部化）：延迟加载，ABI 不匹配时给出明确报错而不是让主进程崩溃。
      let pty: typeof NodePty
      try {
        pty = await import('node-pty')
      } catch (e) {
        dialog.showErrorBox(
          `${APP_NAME} 无法启动`,
          `加载终端组件 node-pty 失败：${errMsg(e)}\n\n请重新安装依赖（yarn install），确保 node-pty 已按当前 Electron 版本重建。`
        )
        app.quit()
        return
      }
      // Finder 启动时 PATH/LANG 残缺：解析一次登录 shell 环境（不记录任何值），失败回退 process.env 并报错。
      startup.mark('node-pty 已加载')
      const login = await resolveLoginEnv({ shell: process.env.SHELL })
      startup.mark('登录 shell 环境已解析')
      const c = new AppController({
        paths,
        startup,
        settings: appSettings,
        host: windowHost,
        // 密钥加密走系统钥匙串（D-31）；不可用时设置页提示，不退回明文
        secretCipher: {
          isAvailable: () => safeStorage.isEncryptionAvailable(),
          encrypt: (s) => safeStorage.encryptString(s),
          decrypt: (b) => safeStorage.decryptString(b)
        },
        update: {
          // 只有运行在正式位置（/Applications 或 ~/Applications 等）才自更新：
          // 直接运行 worktree dist/ 里的产物时，安装位置与重启位置不一致，更新会"装了没生效"。
          enabled: appLocation.official,
          appBundlePath: app.isPackaged ? appLocation.bundlePath : undefined,
          location: appLocation
        },
        // 有未完成任务时阻止系统空闲休眠（TK-98）：prevent-app-suspension = PreventUserIdleSystemSleep，不阻止显示器休眠。
        sleepBlocker: powerSaveBlocker,
        isOnline: () => net.isOnline(),
        onBattery: () => powerMonitor.isOnBatteryPower(),
        session: { readDaemonLog: () => readDaemonLogTail() },
        spawnPty: (file, args, opts) => ptys.track(pty.spawn(file, args, { name: 'xterm-256color', ...opts })),
        // ico / icns 项目图标转 png（nativeImage 按路径读取，支持当前平台的原生图标格式）
        rasterizeIcon: (file) => {
          const img = nativeImage.createFromPath(file)
          return img.isEmpty() ? undefined : img.toPNG()
        },
        baseEnv: mergeLoginEnv(process.env, login.env),
        // 额度读数（TK-266，D-49）：e2e 不读真实凭据、不联网
        ...(process.env.FLAGSHIP_E2E === '1' ? {} : { quotaUsageProvider: createOAuthUsageProvider() }),
        // 智能 Profile（TK-333）：e2e 从 FLAGSHIP_GATEWAY_FILE 读网关，轮询与防抖缩短
        ...(process.env.FLAGSHIP_E2E === '1' ? { gateway: { pollMs: 300, confirmDelayMs: 100, allowFastPoll: true } } : {}),
        onSettingsChanged: refreshGuard, // 卡死守护的开关立即生效
        // 智能 Profile 确认被取消：不再确认，停止全部项目的 agent 后退出
        quitStopAll: () => void coordinator?.requestQuit({ stopWithoutConfirm: true })
      })
      controller = c
      startup.mark('AppController 已创建（含读取设置 / 密钥库）')
      if (envMigration) void c.settingsOps.migrateModelProviders(envMigration)
      void c.workers.migrateAddLowWorker().catch((e: unknown) => console.error('[迁移] 添加 W-L-2 失败：', e instanceof Error ? e.message : String(e))) // TK-369
      void c.settingsOps.backfillRecentCustomModels() // TK-217：首次启动从已有项目补齐"用过的自定义模型"
      if (login.warning) c.reportAppError(login.warning)
      else console.log('[环境] 已从登录 shell 解析 PATH/LANG/代理变量')
      coordinator = new CloseCoordinator({
        windowIds: () => [...windows.keys()],
        closeInfo: (id) => c.closeInfo(id),
        backgroundInfos: () => c.backgroundCloseInfos(),
        hasBackground: (closing) => c.backgroundProjects(closing).length > 0,
        openOverview: () => void openOverviewWindow(),
        confirm: confirmClose,
        stopProject: (slug) => c.stopProjectBySlug(slug),
        setStopping: (id, on) => windowHost.send(id, IPC_PUSH.stopping, on),
        closeWindow: (id) => windows.get(id)?.close(),
        quit: () => app.quit(),
        relaunch: relaunchNow,
        saveWindowState: () => c.saveWindowStateNow(),
        recordUnstopped: (names) => c.recordUnstopped(names),
        hasUncommittedInput: () => c.hasUncommittedInput(),
        confirmRestartWithDrafts: async () => {
          const r = await dialog.showMessageBox({ type: 'question', message: '有窗口里还有未提交的输入', detail: '现在重启会丢失这些输入（agent 不受影响）。', buttons: ['仍要重启', '取消'], defaultId: 1, cancelId: 1 })
          return r.response === 0
        },
        onError: (m) => c.reportAppError(m)
      })
      try {
        await c.external.service.start()
        mcp = await startMcpServer({
          port: paths.mcpPort,
          resolve: (p, s, t) => c.resolveMcp(p, s, t),
          resolveResearch: (p, s, t) => c.resolveResearchMcp(p, s, t),
          resolveCoordinator: (s, t) => c.coordinator.resolveMcp(s, t),
          resolveSetup: (s, t) => c.setupAssistants.resolveMcp(s, t),
          external: c.external.api(await writeCliAccess(paths.dataDir, paths.mcpPort))
        })
        console.log(`[MCP] 服务已监听 127.0.0.1:${paths.mcpPort}`)
        launch.dataDir = paths.dataDir
        launch.mcpUp = true
        maybeWriteLaunchOk()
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
      c.startUpdateChecks()
      c.startUndeliveredChecks()
      c.startTaskReviews()
      c.startWatchdog()
      c.startExecStatsLog()
      c.startStaleRestarts()
      c.startSchedulers()
      c.startCrossProject()
      void c.resources.start().catch((e: unknown) => console.error('[资源] 锁管理器启动失败：', e))
      c.startContextMonitor()
      c.startActivitySummary()
      c.sleeps.start() // 检测系统休眠，超时只计清醒时长（TK-579）
      c.startSleepGuard()
      c.startCost()
      c.coordinator.settingsChanged() // 上次退出时没答完的消息接着处理
      c.smartNetwork.start() // 智能 Profile（TK-333）：有项目引用时才检测网络
      // 系统休眠恢复后：记一条时间线事件并立即触发一次巡检 / 调度（休眠期间它们都暂停了）。
      let suspendedAt: number | undefined
      powerMonitor.on('suspend', () => {
        suspendedAt = Date.now()
      })
      powerMonitor.on('resume', () => {
        if (suspendedAt === undefined) return
        const slept = Date.now() - suspendedAt
        suspendedAt = undefined
        health.noteWake()
        c.resources.condition.invalidate() // 睡眠期间网络可能变了：先重新检查条件资源（D-136）
        void c.noteSystemSleep(slept)
        c.smartNetwork.trigger('系统唤醒') // 睡眠期间可能换了网络（TK-333）
      })
      menuHandlers = {
        onNewWindow: () => void createWindow(undefined, { intent: 'new-project' }),
        onStopProjectAndClose: () => {
          const id = BrowserWindow.getFocusedWindow()?.webContents.id ?? lastFocusedId
          const slug = id === undefined ? undefined : c.bindings.get(id)
          if (id === undefined || slug === undefined || !windows.has(id)) return
          void c.stopProjectAndClose(id, slug).catch((e: unknown) => c.reportAppError(`停止项目 ${slug} 失败：${errMsg(e)}`))
        },
        onCloseWindow: () => {
          const win = BrowserWindow.getFocusedWindow() ?? windows.get(lastFocusedId ?? [...windows.keys()].at(-1) ?? -1)
          if (!win || win.isDestroyed()) return
          const id = win.webContents.id
          // 状态窗口 / 总览等非项目窗口：直接关
          if (!windows.has(id) || c.bindings.get(id) === undefined) {
            win.close()
            return
          }
          if (pendingCloseRequests.has(id)) return // 上一次请求还在等回答
          pendingCloseRequests.set(
            id,
            setTimeout(() => {
              pendingCloseRequests.delete(id)
              windowHost.closeWindow?.(id)
            }, CLOSE_REQUEST_TIMEOUT_MS)
          )
          windowHost.send(id, IPC_PUSH.closeWindowRequest)
        },
        onOpenBackground: (slug) => void c.reopenProject(slug).catch((e: unknown) => c.reportAppError(`打开项目 ${slug} 失败：${errMsg(e)}`)),
        onStopBackground: (slug) => void c.stopProjectAndClose(undefined, slug).catch((e: unknown) => c.reportAppError(`停止项目 ${slug} 失败：${errMsg(e)}`)),
        onOpenCost: () => void openCostWindow(),
        onOpenOverview: () => void openOverviewWindow(),
        onRestart: () => void coordinator?.requestRestart('restart'),
        onRestartSessions: () => {
          const id = lastFocusedId ?? [...windows.keys()].at(-1)
          if (id !== undefined) windowHost.send(id, IPC_PUSH.openRestartDialog)
        },
        onOpenSettings: () => {
          const id = lastFocusedId ?? [...windows.keys()].at(-1)
          if (id !== undefined) windowHost.send(id, IPC_PUSH.openSettings)
        },
        onToggleProjectSettings: () => {
          const id = lastFocusedId ?? [...windows.keys()].at(-1)
          if (id !== undefined) toggleProjectSettings(id)
        },
        onShowWelcome: () => {
          const id = lastFocusedId ?? [...windows.keys()].at(-1)
          if (id !== undefined) windowHost.send(id, IPC_PUSH.showWelcome)
        },
        onShowHelp: () => {
          const id = lastFocusedId ?? [...windows.keys()].at(-1)
          if (id !== undefined) windowHost.send(id, IPC_PUSH.showHelp)
        },
        onShowShortcuts: () => {
          const id = lastFocusedId ?? [...windows.keys()].at(-1)
          if (id !== undefined) toggleShortcuts(id)
        }
      }
      refreshMenus()
      app.on('activate', () => {
        if (windows.size === 0) createWindow()
      })
      // 恢复上次各窗口打开的项目；没有可恢复的就开一个空窗口（项目选择页会列出后台运行中的项目）。
      const restore = await c.windowsToRestore()
      const background = await c.backgroundToRestore()
      // 上次卡死被守护重启：恢复后在各项目时间线说明何时卡死、停了多久、证据在哪
      const hang = await takeHangReport(paths.dataDir)
      const hangText = hang && hangReportText(hang, paths.dataDir)
      if (hangText) console.warn(`[守护] ${hangText}`)
      const noteHang = (slug: string): void => {
        if (hangText) c.noteHang(slug, hangText)
      }
      if (restore.length === 0) createWindow()
      for (const w of restore) {
        const id = createWindow(w.geometry)
        startup.mark(`窗口 ${id} 已创建`)
        if (w.slug !== null) {
          const slug = w.slug
          void c.restoreProject(id, slug).then(() => noteHang(slug))
        }
      }
      // 上次在后台运行（没有窗口）的项目仍以后台方式恢复（D-57）
      for (const slug of background) {
        startup.mark(`${slug}: 以后台方式恢复`)
        void c.startInBackground(slug).then(() => noteHang(slug))
      }
    })

    let ptysDrained = false
    app.on('before-quit', (e) => {
      // Cmd+Q / 系统退出：先走 coordinator（忙碌 agent 确认、停止 agent），处理完它会再次 app.quit()。
      if (coordinator?.shouldInterceptQuit()) {
        e.preventDefault()
        void coordinator.requestQuit()
        return
      }
      controller?.prepareQuit()
      if (ptys.size > 0 && !ptysDrained) {
        e.preventDefault()
        void ptys.drain().finally(() => {
          ptysDrained = true
          app.quit()
        })
      }
    })

    app.on('will-quit', () => {
      health.stop() // 先告诉守护这是正常退出
      guard.stop()
      controller?.dispose()
      void mcp?.close().catch((e: unknown) => console.error('[MCP] 关闭服务失败：', errMsg(e)))
    })
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
