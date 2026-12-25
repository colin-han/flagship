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

/** e2e 模式（FLAGSHIP_E2E=1，含 headed）：原生对话框不弹，避免无人点击时永久卡住测试（TK-445）。 */
export const isE2eMode = (env: { FLAGSHIP_E2E?: string | undefined }): boolean => env.FLAGSHIP_E2E === '1'

/** 本模块替换的 Electron `dialog` 方法（测试可传假对象）。 */
interface DialogStubTarget {
  showMessageBox: unknown
  showOpenDialog: unknown
}

/**
 * e2e 模式下给原生对话框装默认桩：窗口是隐藏的，没人点原生框会让主进程里等它的流程
 * （停止 / 关闭项目的忙碌确认、退出确认、发布确认……）永远不返回，e2e 超时且 Electron 进程残留。
 * 确认框按「第一个按钮（确认）」直接作答并记日志，选择文件 / 目录框视为取消。
 * 需要断言或控制应答的用例照旧在测试里再次替换 `dialog.showMessageBox`（覆盖这个默认桩）。
 */
export function installE2eDialogStubs(dialogApi: DialogStubTarget, env: { FLAGSHIP_E2E?: string | undefined } = process.env, log: (m: string) => void = (m) => console.log(m)): boolean {
  if (!isE2eMode(env)) return false
  dialogApi.showMessageBox = (...a: unknown[]): Promise<Electron.MessageBoxReturnValue> => {
    const options = (a.length > 1 ? a[1] : a[0]) as Electron.MessageBoxOptions
    log(`[e2e] 跳过原生确认框，自动选择第一个按钮：${options.message}`)
    return Promise.resolve({ response: 0, checkboxChecked: false })
  }
  dialogApi.showOpenDialog = (): Promise<Electron.OpenDialogReturnValue> => Promise.resolve({ canceled: true, filePaths: [] })
  return true
}

/**
 * e2e 模式的保险（本机看板 TK-575）：测试进程被中止后输出管道的另一端关闭，下一次 `console.log` 报 EPIPE，
 * 成了未捕获异常并弹出系统报错框。测试用的 app 这时直接退出；正式版不装任何处理。
 */
export function installE2ePipeGuard(streams: ReadonlyArray<{ on(event: 'error', cb: (e: NodeJS.ErrnoException) => void): unknown }>, exit: () => void, env: { FLAGSHIP_E2E?: string | undefined } = process.env): boolean {
  if (!isE2eMode(env)) return false
  for (const s of streams)
    s.on('error', (e) => {
      if (e.code !== 'EPIPE') throw e
      exit()
    })
  return true
}
