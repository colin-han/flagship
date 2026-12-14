import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 左栏底部单行工具栏（TK-465）：默认宽度一行放下；拖窄后出现「⋯」，被收起的按钮能在子菜单里点到。 */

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

test('默认宽度下按钮只占一行；拖窄后收进「⋯」，从子菜单打开设置', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Toolbar', repoPath: app.env.repoPath })
  const toolbar = page.locator('[data-testid="sidebar-toolbar"]')
  await expect(toolbar).toBeVisible()
  // 默认宽度：4 个图标按钮 + 新项目都在，没有「⋯」，整个工具栏只有一行高
  await expect(page.locator('[data-testid="open-settings"]')).toBeVisible()
  await expect(page.locator('[data-testid="sidebar-toolbar-more"]')).toHaveCount(0)
  const box = await toolbar.boundingBox()
  expect(box?.height ?? 99).toBeLessThan(40)
  await page.locator('.sidebar-footer').screenshot({ path: screenshotPath('189-sidebar-toolbar-default') })

  // 拖到最窄（220px）
  const handle = await page.locator('[data-testid="sidebar-resizer"]').boundingBox()
  if (!handle) throw new Error('找不到左栏拖拽条')
  const y = handle.y + handle.height / 2
  await page.mouse.move(handle.x + handle.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(handle.x - 100, y, { steps: 5 })
  await page.mouse.up()

  const more = page.locator('[data-testid="sidebar-toolbar-more"]')
  await expect(more).toBeVisible()
  // 设置被收起；工具栏仍然只有一行
  await expect(page.locator('.sidebar-toolbar [data-testid="open-settings"]')).toHaveCount(0)
  const narrow = await toolbar.boundingBox()
  expect(narrow?.height ?? 99).toBeLessThan(40)
  await page.locator('.sidebar-footer').screenshot({ path: screenshotPath('190-sidebar-toolbar-narrow') })

  await more.click()
  const item = page.locator('[data-testid="pop-menu"] [data-testid="open-settings"]')
  await expect(item).toBeVisible()
  await expect(item).toContainText('设置')
  await page.screenshot({ path: screenshotPath('191-sidebar-toolbar-more-menu') })
  await item.click()
  await expect(page.locator('.settings-panel')).toBeVisible()
})
