import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 发布后的重启提示框带「取消」（TK-444）：倒计时 / 被输入阻塞两种状态都有「取消」；
 * 点击后提示框消失，顶部横幅保留「立即重启」。
 * e2e 的 app 不连真实发布分支：由 main 向窗口推送闸门 / 更新状态（与 SelfUpdater 实际推送的内容一致），
 * 取消的主进程行为（状态机、定时器、时间线、手动重启仍走回滚守护）由单测与 appController 集成测试覆盖。
 */

let app: AppInstance
const HEAD = 'c'.repeat(40)

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.beforeAll(async () => {
  app = await launchApp()
})

test.afterAll(async () => {
  await closeApp(app)
})

/** main 向所有窗口推送一条 push 消息（模拟 SelfUpdater / RestartGate 的广播）。 */
async function push(channel: string, payload: unknown): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }, { channel: c, payload: p }) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send(c, p)
  }, { channel, payload })
}

test('创建项目 Sigma', async () => {
  await createProjectViaUi(app.window, { name: 'Sigma', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Sigma')
})

test('倒计时与被输入阻塞时提示框都有「取消」；取消后提示框消失，顶部横幅保留「立即重启」', async () => {
  const page = app.window
  const notice = page.locator('[data-testid="restart-notice"]')
  // 更新状态在标题栏徽标里，点开浮层才是完整文字与按钮（TK-498）
  const badge = page.getByTestId('titlebar-badge-update')
  const banner = page.locator('[data-testid="update-banner"]')
  const cancel = notice.locator('[data-testid="restart-cancel"]')

  // 被输入阻塞
  await push('flagship:push:updateStatus', { phase: 'installed', head: HEAD, logFile: '/tmp/demo.log', autoRestart: true })
  await push('flagship:push:restartGate', { gate: { kind: 'blocked' }, head: HEAD })
  await expect(notice).toBeVisible()
  await expect(cancel).toBeVisible()

  // 倒计时（远期到点，避免测试期间真的走到 restart）
  await push('flagship:push:restartGate', { gate: { kind: 'countdown', endsAt: Date.now() + 600_000 }, head: HEAD })
  await expect(notice).toContainText('秒后重启')
  await expect(notice.getByRole('button', { name: '立即重启' })).toBeVisible()
  await expect(cancel).toBeVisible()
  await page.screenshot({ path: screenshotPath('178-restart-notice-cancel') })

  // 点「取消」：main 取消自动重启（此处 main 没有待重启的更新，调用为空操作），随后推送的状态与真实取消后一致
  await cancel.click()
  await push('flagship:push:updateStatus', { phase: 'installed', head: HEAD, logFile: '/tmp/demo.log' })
  await push('flagship:push:restartGate', { gate: { kind: 'idle' } })
  await expect(notice).toBeHidden()
  await expect(badge).toContainText('待重启')
  await badge.click()
  await expect(banner).toContainText('重启 app 生效')
  await expect(banner.getByRole('button', { name: '立即重启' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('179-restart-cancelled-banner') })
})
