import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { waitForStableBox } from './helpers/layout'

/**
 * 详情面板标题栏（TK-354）：Pin 图标在标题左侧；钉住与关闭图标在右上角并排；⇧⌘P 切换 Pin、⇧⌘\ 切换钉住；
 * 按住修饰键时按钮旁显示快捷键提示。
 */

let app: AppInstance
const projectDir = (): string => join(app.env.dataDir, 'projects', 'head')

const discussion = (id: string, title: string): string =>
  ['---', `id: ${id}`, `title: ${title}`, 'status: needs-user', 'createdBy: e2e', 'subscribers: []', 'linkedDocs: []', 'createdAt: 2026-01-01T00:00:00.000Z', 'updatedAt: 2026-01-01T00:00:00.000Z', '---', '## 问题陈述', '', 'e2e 播种。', '', '## 讨论记录', ''].join('\n')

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

test('创建项目 Head，并打开一条讨论的详情', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Head', repoPath: app.env.repoPath })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Head')
  mkdirSync(join(projectDir(), 'discussions'), { recursive: true })
  writeFileSync(join(projectDir(), 'discussions', 'D-1-head.md'), discussion('D-1', '标题栏播种问题'))
  // 新写的文件不会自己产生事件：建一个阶段触发项目刷新
  await page.evaluate(() => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: '触发刷新' }))
  // 等播种的讨论进入列表再按 ⌘1（与 detail-pin 同理，TK-541）
  await expect(page.locator('.discussion-item').first()).toBeVisible({ timeout: 30_000 })
  await page.keyboard.press('Meta+1')
  await expect(page.getByTestId('detail-drawer')).toBeVisible({ timeout: 20_000 })
})

test('Pin 图标在标题左侧；钉住与关闭在右上角并排；都只显示图标', async () => {
  const page = app.window
  const drawer = page.getByTestId('detail-drawer')
  const pin = drawer.getByTestId('drawer-pin-toggle')
  const title = drawer.locator('.drawer-title')
  const split = drawer.getByTestId('drawer-pin')
  const close = drawer.getByRole('button', { name: '关闭' })
  await expect(pin).toHaveAttribute('aria-label', 'Pin')
  await expect(pin.locator('text=Pin')).toHaveCount(0)
  // 抽屉有滑入动画：等各元素位置稳定后再比较（TK-366）
  const pinBox = await waitForStableBox(pin)
  const titleBox = await waitForStableBox(title)
  const splitBox = await waitForStableBox(split)
  const closeBox = await waitForStableBox(close)
  expect(pinBox.x + pinBox.width).toBeLessThanOrEqual(titleBox.x + 1)
  expect(splitBox.x + splitBox.width).toBeLessThanOrEqual(closeBox.x + 1)
  expect(Math.abs(splitBox.y - closeBox.y)).toBeLessThan(2)
  await page.screenshot({ path: screenshotPath('160-detail-head-controls') })
})

test('点击 Pin 图标切换置顶；⇧⌘P 同样切换', async () => {
  const page = app.window
  const pin = page.getByTestId('drawer-pin-toggle')
  await pin.click()
  await expect(pin).toHaveAttribute('aria-pressed', 'true')
  await expect(pin).toHaveAttribute('aria-label', '取消 Pin')
  await page.keyboard.press('Shift+Meta+KeyP')
  await expect(pin).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('Shift+Meta+KeyP')
  await expect(pin).toHaveAttribute('aria-pressed', 'true')
  await pin.click()
  await expect(pin).toHaveAttribute('aria-pressed', 'false')
})

test('⇧⌘\\ 切换钉住（分屏）；按住 ⌘ 时两个按钮旁显示快捷键提示', async () => {
  const page = app.window
  const drawer = page.getByTestId('detail-drawer')
  await expect(drawer).toHaveAttribute('data-pinned', 'false')
  await page.keyboard.press('Shift+Meta+Backslash')
  await expect(drawer).toHaveAttribute('data-pinned', 'true')
  await page.keyboard.down('Meta')
  try {
    await expect(page.getByTestId('drawer-pin-toggle').locator('[data-testid="kbd-hint"]')).toHaveClass(/show/)
    await expect(page.getByTestId('drawer-pin').locator('[data-testid="kbd-hint"]')).toHaveClass(/show/)
    await expect(page.getByTestId('drawer-pin').locator('[data-testid="kbd-hint"]')).toHaveText('⇧⌘\\')
    await page.screenshot({ path: screenshotPath('161-detail-head-hints') })
  } finally {
    await page.keyboard.up('Meta')
  }
  await page.keyboard.press('Shift+Meta+Backslash')
  await expect(drawer).toHaveAttribute('data-pinned', 'false')
})
