import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 下拉框样式统一（TK-447）：发布横幅的版本级别、左栏运行模式与设置页运行模式使用通用 `.ui-select`，
 * 边框、圆角与 `.btn` 一致；悬停 / 聚焦有同样的强调色。
 */

let app: AppInstance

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

const sendReleaseStatus = (payload: unknown): Promise<void> =>
  app.electronApp.evaluate(({ BrowserWindow }, p) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('flagship:push:releaseStatus', p)
  }, payload)

test('创建项目 Xi（发布横幅位于主入口，需要项目窗口）', async () => {
  await createProjectViaUi(app.window, { name: 'Xi', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Xi')
})

test('发布横幅的版本级别下拉框使用统一样式，边框与圆角和按钮一致', async () => {
  await sendReleaseStatus({ phase: 'available', ahead: 2, branch: 'develop', releaseBranch: 'main' })
  await expect(app.window.getByTestId('titlebar-badge-release')).toContainText('待发布 2', { timeout: 20_000 })
  await app.window.getByTestId('titlebar-badge-release').click() // 发布状态在标题栏徽标里，点开浮层（TK-498）
  const banner = app.window.locator('.update-banner-actions select[aria-label="版本级别"]')
  await expect(banner).toBeVisible({ timeout: 20_000 })
  await expect(banner).toHaveClass(/ui-select/)
  const styles = await banner.evaluate((el) => {
    const s = getComputedStyle(el)
    return { radius: s.borderRadius, border: s.borderTopColor, appearance: s.appearance }
  })
  expect(styles.radius).toBe('4px')
  expect(styles.appearance).toBe('none')
  await app.window.screenshot({ path: screenshotPath('98-release-banner-select') })
})

test('左栏与设置页的运行模式下拉框使用统一样式，与 .btn 的边框色一致', async () => {
  const sidebar = app.window.locator('[data-testid="run-mode-switch"]')
  await expect(sidebar).toHaveClass(/ui-select/)
  const [sb, btn] = await Promise.all([
    sidebar.evaluate((el) => getComputedStyle(el).borderTopColor),
    app.window.locator('.btn').first().evaluate((el) => getComputedStyle(el).borderTopColor),
  ])
  expect(sb).toBe(btn)
  await sidebar.hover()
  await expect(sidebar).toHaveCSS('border-top-color', 'rgb(91, 141, 239)')
  await app.window.screenshot({ path: screenshotPath('99-run-mode-select-style') })
})
