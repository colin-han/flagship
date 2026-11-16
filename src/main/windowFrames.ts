/**
 * 窗口出帧防护（TK-80）。
 *
 * 现象：macOS 上多个窗口最大化叠放在同一块屏幕（多显示器）时，Chromium 的 web contents 遮挡检测可能把
 * 前台窗口误判为"被完全遮挡"，渲染器 `document.visibilityState` 变为 hidden、requestAnimationFrame 停止，
 * 画面冻结（点击已送达、DOM 已更新，但看不到变化）。
 *
 * 实测（Electron 45.3.1，两个窗口完全叠放）：
 * - 默认：被遮挡窗口 visibilityState=hidden，rAF 0 帧；
 * - `backgroundThrottling: false`：visibilityState 保持 visible，rAF 正常（100 帧 / 秒）；
 * - 命令行 `--disable-backgrounding-occluded-windows`（Electron Framework 中确有该开关）同样有效，但属于 Chromium 内部开关，不如文档化的 webPreferences 稳妥；
 * - `--disable-renderer-backgrounding` 无效。
 * 注意 `webContents.isPainting()` 只对离屏渲染有意义，普通窗口恒为 false，不能用来判断是否冻结。
 */
import type { WebPreferences } from 'electron'

/** 所有 BrowserWindow 共用的 webPreferences：关闭后台节流，避免被误判遮挡的窗口停止出帧。 */
export function baseWebPreferences(preload: string): WebPreferences {
  return {
    preload,
    contextIsolation: true,
    nodeIntegration: false,
    backgroundThrottling: false
  }
}

export interface FrameState {
  /** 窗口自身是否可见（win.isVisible()） */
  windowVisible: boolean
  minimized: boolean
  /** 渲染器报告的 document.visibilityState；取不到（渲染器无响应）为 undefined */
  rendererVisibility: string | undefined
}

/** 窗口在屏幕上可见、渲染器却报告 hidden：说明被误判遮挡，需要恢复出帧。最小化的窗口本来就是 hidden，不算。 */
export function needsFrameRecovery(s: FrameState): boolean {
  return s.windowVisible && !s.minimized && s.rendererVisibility === 'hidden'
}

export type RecoveryStep = 'none' | 'invalidate' | 'hide-show'

/** 下一步恢复动作：先轻量的 invalidate；仍然 hidden 再做 hide() / show()（不改变位置与大小）。 */
export function nextRecoveryStep(s: FrameState, alreadyInvalidated: boolean): RecoveryStep {
  if (!needsFrameRecovery(s)) return 'none'
  return alreadyInvalidated ? 'hide-show' : 'invalidate'
}

export interface FrameRecoveryTarget {
  getState: () => Promise<FrameState>
  invalidate: () => void
  hideShow: () => void
  log: (message: string) => void
  /** 两步之间等渲染器重新出帧的时间 */
  wait?: (ms: number) => Promise<void>
}

/** 窗口获得焦点 / 显示时调用：检测到误判遮挡就按"invalidate → hide/show"逐步恢复；返回执行到的最后一步。 */
export async function recoverFrames(t: FrameRecoveryTarget): Promise<RecoveryStep> {
  const wait = t.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
  let state = await t.getState()
  if (nextRecoveryStep(state, false) === 'none') return 'none'
  t.log('窗口在前台但渲染器报告 hidden（遮挡误判），尝试 invalidate')
  t.invalidate()
  await wait(300)
  state = await t.getState()
  if (nextRecoveryStep(state, true) === 'none') return 'invalidate'
  t.log('invalidate 后仍为 hidden，执行 hide()/show()')
  t.hideShow()
  return 'hide-show'
}
