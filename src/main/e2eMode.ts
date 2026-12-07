/**
 * 端到端测试的无打扰模式（TK-187）。
 *
 * `FLAGSHIP_E2E=1` 时 app 在后台运行：窗口不显示（show:false，仍正常渲染与响应 Playwright 合成事件）、
 * 不抢焦点、Dock 隐藏、不发系统通知；这样在开发者电脑上跑 e2e 不会打断其他操作。
 * 需要看窗口调试时再设 `E2E_HEADED=1`（`volta run yarn e2e:headed`）。
 */
export function isE2eHeadless(env: { FLAGSHIP_E2E?: string | undefined; E2E_HEADED?: string | undefined }): boolean {
  return env.FLAGSHIP_E2E === '1' && env.E2E_HEADED !== '1'
}

/** e2e 模式（FLAGSHIP_E2E=1，含 headed）：原生对话框一律不弹，避免无人点击时永久卡住测试（TK-445）。 */
export const isE2eMode = (env: { FLAGSHIP_E2E?: string | undefined }): boolean => env.FLAGSHIP_E2E === '1'

/** Electron `dialog` 里本模块用到的两个方法（重载签名；测试可传假实现）。 */
interface MessageBoxApi {
  showMessageBox(window: Electron.BaseWindow, options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue>
  showMessageBox(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue>
}
interface OpenDialogApi {
  showOpenDialog(window: Electron.BaseWindow, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue>
  showOpenDialog(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue>
}

/**
 * 原生确认框的统一入口。e2e 模式下不弹窗，直接按「第一个按钮（确认）」作答并记日志：
 * 窗口是隐藏的，原生框没人点会让主进程里等待它的流程（停止项目、退出确认、发布确认……）永远不返回。
 * 其余情况原样调用 dialog.showMessageBox。
 */
export function showMessageBox(
  dialogApi: MessageBoxApi,
  win: Electron.BrowserWindow | undefined,
  options: Electron.MessageBoxOptions,
  env: { FLAGSHIP_E2E?: string | undefined } = process.env,
  log: (m: string) => void = (m) => console.log(m)
): Promise<Electron.MessageBoxReturnValue> {
  if (isE2eMode(env)) {
    log(`[e2e] 跳过原生确认框，自动选择第一个按钮：${options.message}`)
    return Promise.resolve({ response: 0, checkboxChecked: false })
  }
  return win && !win.isDestroyed() ? dialogApi.showMessageBox(win, options) : dialogApi.showMessageBox(options)
}

/** 原生选择文件 / 目录框：e2e 模式下视为用户取消（没人能选）；其余情况原样调用。 */
export function showOpenDialog(
  dialogApi: OpenDialogApi,
  win: Electron.BrowserWindow | undefined | null,
  options: Electron.OpenDialogOptions,
  env: { FLAGSHIP_E2E?: string | undefined } = process.env
): Promise<Electron.OpenDialogReturnValue> {
  if (isE2eMode(env)) return Promise.resolve({ canceled: true, filePaths: [] })
  return win ? dialogApi.showOpenDialog(win, options) : dialogApi.showOpenDialog(options)
}
