import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 自绘窗口标题栏（TK-494）：隐藏系统标题栏后，header 显示「Flagship 图标 - 项目名」；没有项目时只显示「Flagship」；
 * 整条是拖动区域；原有布局整体在 header 之下不被遮挡；成本面板窗口也有同样的 header（标题「- 成本」）。
 * 系统红黄绿按钮是原生控件，不在页面截图里，这里只断言它们留出的空白与 header 的几何关系。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('没有项目时只显示图标与「Flagship」；有项目后显示「- 项目名」，布局在 header 之下', async () => {
  const page = app.window
  const bar = page.getByTestId('titlebar')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('titlebar-title')).toHaveText('Flagship')
  await expect(bar.locator('img.titlebar-icon')).toBeVisible()
  await page.screenshot({ path: screenshotPath('494-titlebar-no-project') })

  await createProjectViaUi(page, { name: 'Nu', repoPath: app.env.repoPath })
  await expect(page.getByTestId('titlebar-title')).toHaveText('- Nu', { timeout: 60_000 })
  await page.screenshot({ path: screenshotPath('494-titlebar-project') })

  // header 是拖动区域，高度约 38px，位于窗口最顶部；侧栏 / 中栏 / 右栏都在它下面
  const box = await bar.boundingBox()
  expect(box?.y).toBe(0)
  expect(box?.height).toBe(38)
  expect(await bar.evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'))).toBe('drag')
  const sidebarTop = await page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().top)
  expect(sidebarTop).toBeGreaterThanOrEqual(38)
  const layoutBottom = await page.locator('.layout').evaluate((el) => el.getBoundingClientRect().bottom)
  expect(layoutBottom).toBeLessThanOrEqual(await page.evaluate(() => window.innerHeight))
  // 窗口标题（Dock / 窗口菜单）仍是「Flagship — 项目名」
  await expect.poll(() => app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle())).toBe('Flagship — Nu')
  // macOS：左侧给系统按钮留白；全屏时按钮隐藏，留白取消
  if (process.platform === 'darwin') {
    await expect(bar).toHaveAttribute('data-platform', 'mac')
    const iconLeft = await bar.locator('img.titlebar-icon').evaluate((el) => el.getBoundingClientRect().left)
    expect(iconLeft).toBeGreaterThanOrEqual(78)
  }
})

test('全屏时 macOS 的按钮留白取消', async () => {
  test.skip(process.platform !== 'darwin', '仅 macOS 有左侧按钮留白')
  const page = app.window
  // 隐藏窗口里系统全屏不一定真的发生（取决于桌面空间 / 显示器状态，压力段稳定失败，TK-495）：直接触发窗口的全屏事件，覆盖「主进程事件 → 推送 → header 留白」这条路径
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.emit('enter-full-screen'))
  await expect(page.getByTestId('titlebar')).toHaveAttribute('data-fullscreen', 'true', { timeout: 15_000 })
  const iconLeft = await page.locator('img.titlebar-icon').evaluate((el) => el.getBoundingClientRect().left)
  expect(iconLeft).toBeLessThan(78)
  await page.screenshot({ path: screenshotPath('494-titlebar-fullscreen') })
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.emit('leave-full-screen'))
  await expect(page.getByTestId('titlebar')).toHaveAttribute('data-fullscreen', 'false', { timeout: 15_000 })
})

test('成本面板窗口也有 header，标题为「- 成本」', async () => {
  const page = app.window
  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await expect(page.getByTestId('cost-app')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('titlebar-title')).toHaveText('- 成本')
  const box = await page.getByTestId('titlebar').boundingBox()
  expect(box?.y).toBe(0)
  await page.screenshot({ path: screenshotPath('494-titlebar-cost') })
})
