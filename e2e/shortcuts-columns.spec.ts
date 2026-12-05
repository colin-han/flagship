import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 快捷键列表两列（TK-364）：窗口宽（≥1200px）时弹层两列、分组不拆列、所有快捷键都在视口内、不横向滚动；
 * 窄窗口保持单列。
 */

let app: AppInstance

// Playwright 要求第一个参数必须是对象解构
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

/** 调整窗口内容区尺寸（不改变其他窗口状态）。 */
async function resizeWindow(width: number, height: number): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height)
  }, { width, height })
}

/** 打开快捷键列表（⌘/ 由主进程拦截，合成按键不触发，直接发同一条推送通道）。 */
async function openShortcuts(page: Page): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('flagship:push:toggleShortcuts')))
  await expect(page.getByTestId('shortcuts-dialog')).toBeVisible()
}

async function closeShortcuts(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('shortcuts-dialog')).toHaveCount(0)
}

test('宽窗口：两列显示，分组不拆列，全部快捷键在视口内且无横向滚动', async () => {
  const page = app.window
  await resizeWindow(1600, 1100)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThanOrEqual(1200)
  await openShortcuts(page)
  const columns = page.locator('.shortcut-columns')
  await expect.poll(() => columns.evaluate((el) => getComputedStyle(el).columnCount)).toBe('2')
  // 分组不拆列：每个分组的顶部与底部落在同一列（x 相同）
  const groups = await page.locator('.shortcut-group').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
    })
  )
  expect(groups.length).toBeGreaterThan(0)
  const lefts = new Set(groups.map((g) => Math.round(g.left)))
  expect(lefts.size).toBe(2)
  const viewport = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  for (const g of groups) {
    expect(g.left).toBeGreaterThanOrEqual(0)
    expect(g.right).toBeLessThanOrEqual(viewport.w)
    expect(g.bottom).toBeLessThanOrEqual(viewport.h)
  }
  // 弹层内没有横向滚动，所有快捷键行都在视口内
  const dialog = page.getByTestId('shortcuts-dialog')
  const overflowX = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflowX).toBeLessThanOrEqual(1)
  const rows = await page.locator('[data-shortcut-id]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right))
  expect(rows.every((r) => r <= viewport.w)).toBe(true)
  await page.screenshot({ path: screenshotPath('167-shortcuts-wide') })
  await closeShortcuts(page)
})

test('窄窗口：保持单列', async () => {
  const page = app.window
  await resizeWindow(900, 800)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(1200)
  await openShortcuts(page)
  const columns = page.locator('.shortcut-columns')
  await expect.poll(() => columns.evaluate((el) => getComputedStyle(el).columnCount)).toBe('auto')
  const groups = await page.locator('.shortcut-group').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)))
  expect(new Set(groups).size).toBe(1)
  await page.screenshot({ path: screenshotPath('168-shortcuts-narrow') })
  await closeShortcuts(page)
  await resizeWindow(1280, 800)
})
