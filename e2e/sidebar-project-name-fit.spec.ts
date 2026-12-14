import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左上角项目名自动缩字号（TK-416）：长名字逐级缩小到能完整显示；到 12px 仍放不下时省略号截断。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const LONG_NAME = 'Sigma 超长项目名称用于验证左上角自动缩小字号的效果 ABCDEFGHIJKLMNOPQRSTUVWXYZ'

test('长项目名缩小字号以尽量完整显示，仍放不下时省略', async () => {
  await createProjectViaUi(app.window, { name: LONG_NAME, repoPath: app.env.repoPath })
  const name = app.window.locator('[data-testid="project-switch"] .project-switch-name')
  await expect(name).toContainText('Sigma')
  const measure = (): Promise<{ px: number; overflow: boolean }> =>
    name.evaluate((el) => ({
      px: parseFloat(getComputedStyle(el).fontSize),
      overflow: el.scrollWidth > el.clientWidth,
    }))
  await expect.poll(async () => (await measure()).px).toBeLessThan(15)
  const { px, overflow } = await measure()
  expect(px).toBeGreaterThanOrEqual(12)
  // 缩到 12px 仍放不下时保留省略号；否则必须完整显示
  if (px === 12) {
    await expect(name).toHaveAttribute('title', LONG_NAME)
  } else {
    expect(overflow).toBe(false)
  }
  await app.window.screenshot({ path: screenshotPath('71-sidebar-project-name-fit') })
})
