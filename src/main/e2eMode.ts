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
