import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { waitForStableBox } from './helpers/layout'

/**
 * 详情面板钉住（分屏模式，TK-341）：Pin 后与主入口左右并排、点击面板外不收起；⌥⌘←/→ 在两栏间切换焦点；
 * Esc 只把焦点移回左栏；⌘W 在焦点位于面板内时取消钉住并关闭面板（不关窗口），焦点在主入口时仍是关闭窗口。
 * ⌘W 走应用菜单「关闭窗口」（主进程先问渲染进程），测试里直接点击该菜单项。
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

const composer = (page: Page) => page.locator('.composer textarea')
const drawer = (page: Page) => page.getByTestId('detail-drawer')
const focusedIs = (page: Page, selector: string): Promise<boolean> => page.evaluate((sel) => document.activeElement?.matches(sel) ?? false, selector)

/** 点击应用菜单里的「关闭窗口」（⌘W 的菜单项）。 */
async function pressCmdW(): Promise<void> {
  await app.electronApp.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('closeWindow')?.click()
  })
}

test('创建项目 Pin1，打开讨论详情（浮动）', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Pin1', repoPath: app.env.repoPath })
  await expect(page.locator('.sidebar-list .row').first()).toBeVisible({ timeout: 30_000 })
  // 讨论列表是看板数据，项目刚打开时可能还没推送到位；等第一条讨论渲染出来再按 ⌘1（见 detail-close-unpin.spec.ts，TK-541）
  await expect(page.locator('.discussion-item').first()).toBeVisible({ timeout: 30_000 })
  await page.keyboard.press('Meta+1')
  await expect(drawer(page)).toBeVisible()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'false')
  await expect(page.getByTestId('center-split')).toHaveCount(0)
})

test('点 Pin：变为分屏，面板与主入口并排；点击面板外不收起', async () => {
  const page = app.window
  await page.getByTestId('drawer-pin').click()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
  const split = page.getByTestId('center-split')
  await expect(split).toBeVisible()
  const left = await waitForStableBox(page.getByTestId('center-left'))
  const right = await waitForStableBox(drawer(page))
  expect(left.x + left.width).toBeLessThanOrEqual(right.x + 1)
  await expect(split.locator('.composer')).toBeVisible()
  await page.screenshot({ path: screenshotPath('140-detail-pinned-split') })
  // 点击面板外（左栏主入口的时间线）不收起
  await page.getByTestId('timeline').click({ position: { x: 20, y: 20 } })
  await expect(drawer(page)).toBeVisible()
  await composer(page).click()
  await expect(drawer(page)).toBeVisible()
  await expect(page.getByTestId('drawer-pin')).toHaveAttribute('aria-pressed', 'true')
})

test('⌥⌘→ / ⌥⌘← 在两栏间切换焦点；Esc 只把焦点移回左栏', async () => {
  const page = app.window
  await composer(page).click()
  await page.keyboard.press('Alt+Meta+ArrowRight')
  await expect.poll(() => focusedIs(page, '.drawer textarea')).toBe(true)
  await page.keyboard.press('Alt+Meta+ArrowLeft')
  await expect.poll(() => focusedIs(page, '.composer textarea')).toBe(true)
  await expect(drawer(page)).toBeVisible()
  await page.keyboard.press('Alt+Meta+ArrowRight')
  await expect.poll(() => focusedIs(page, '.drawer textarea')).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => focusedIs(page, '.composer textarea')).toBe(true)
  await expect(drawer(page)).toBeVisible()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
})

test('钉住时打开别的详情：替换右栏内容，保持分屏', async () => {
  const page = app.window
  await page.keyboard.press('Meta+Shift+M') // Roadmap 面板
  await expect(drawer(page)).toContainText('Roadmap')
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
  await expect(page.getByTestId('center-split')).toBeVisible()
  await page.keyboard.press('Meta+1') // 回到讨论
  await expect(drawer(page)).not.toContainText('Roadmap')
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
})

test('快捷键列表登记了 ⌥⌘←/→ 与 ⌘W', async () => {
  const page = app.window
  // ⌘/ 由主进程拦截，合成按键不触发：直接发同一条推送通道（同 shortcuts.spec）
  const toggle = (): Promise<void> => app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('flagship:push:toggleShortcuts')))
  await toggle()
  const dialog = page.getByTestId('shortcuts-dialog')
  await expect(dialog).toContainText('⌥⌘←')
  await expect(dialog).toContainText('⌥⌘→')
  await expect(dialog).toContainText('取消钉住并关闭详情面板')
  await page.screenshot({ path: screenshotPath('141-pin-shortcuts') })
  await toggle()
  await expect(dialog).toHaveCount(0)
})

test('焦点在面板内 ⌘W：取消钉住并关闭面板，窗口不关，焦点回到主入口输入框', async () => {
  const page = app.window
  await page.keyboard.press('Alt+Meta+ArrowRight')
  await expect.poll(() => focusedIs(page, '.drawer textarea')).toBe(true)
  await pressCmdW()
  await expect(drawer(page)).toHaveCount(0)
  await expect(page.getByTestId('center-split')).toHaveCount(0)
  expect(page.isClosed()).toBe(false)
  await expect.poll(() => focusedIs(page, '.composer textarea')).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem('flagship.drawer.pinned'))).toBeNull()
  // 取消钉住后再打开详情是浮动的
  await page.keyboard.press('Meta+1')
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'false')
})

test('浮动面板内 ⌘W 也是关面板；焦点在主入口时 ⌘W 仍请求关闭窗口', async () => {
  const page = app.window
  await expect(drawer(page)).toBeVisible()
  await page.locator('.drawer textarea').click()
  await pressCmdW()
  await expect(drawer(page)).toHaveCount(0)
  expect(page.isClosed()).toBe(false)

  // 焦点在主入口：窗口收到 close（测试里拦下 close 事件只计数，不真的关窗口）
  await composer(page).click()
  const closes = await app.electronApp.evaluateHandle(({ BrowserWindow }) => {
    const counter = { n: 0 }
    for (const w of BrowserWindow.getAllWindows()) {
      w.on('close', (e) => {
        counter.n++
        e.preventDefault()
      })
    }
    return counter
  })
  await pressCmdW()
  await expect.poll(() => closes.evaluate((c) => c.n)).toBeGreaterThan(0)
  expect(page.isClosed()).toBe(false)
})
