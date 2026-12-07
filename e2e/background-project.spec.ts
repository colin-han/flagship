import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 关窗后项目在后台继续运行（D-57 / TK-303）：关闭最后一个项目窗口 → 自动打开总览，顶部列出后台项目；
 * 项目窗口都关了时关闭总览等同 Cmd+Q（取消则保留总览）；「打开」直接挂回；「彻底关闭」停止项目。
 */

let app: AppInstance
let overview: Page

/** 原生确认框 Playwright 点不到：替换 dialog.showMessageBox，按 globalThis.__e2eDialogResponse 应答并计数。 */
const answerDialogs = async (response: number): Promise<void> => {
  await app.electronApp.evaluate(({ dialog }, r) => {
    const g = globalThis as unknown as { __e2eDialogResponse: number; __e2eDialogCount: number }
    g.__e2eDialogResponse = r
    g.__e2eDialogCount ??= 0
    dialog.showMessageBox = () => {
      g.__e2eDialogCount++
      return Promise.resolve({ response: g.__e2eDialogResponse, checkboxChecked: false })
    }
  }, response)
}
const dialogCount = (): Promise<number> => app.electronApp.evaluate(() => (globalThis as unknown as { __e2eDialogCount: number }).__e2eDialogCount)

/** 通过菜单「窗口 → 总览」打开总览并等它加载完成（TK-312：总览是过渡窗口）。 */
const openOverviewViaMenu = async (): Promise<Page> => {
  const opened = app.electronApp.waitForEvent('window')
  await app.electronApp.evaluate(({ Menu }, label) => {
    const all = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    const item = all.find((i) => i.label === label)
    if (!item) throw new Error(`找不到菜单项 ${label}`)
    item.click()
  }, '总览')
  const page = await opened
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  return page
}

/** 总览窗口数（URL 以 #overview 结尾）。 */
const overviewWindowCount = (): number => app.electronApp.windows().filter((w) => w.url().endsWith('#overview')).length

/** 在主进程关闭窗口（走 BrowserWindow 的 close 事件，与点关闭按钮 / ⌘W 一致）。overview=true 关总览，否则关项目窗口。 */
const closeWindow = async (which: 'main' | 'overview'): Promise<void> => {
  await app.electronApp.evaluate(({ BrowserWindow }, w) => {
    const win = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('#overview') === (w === 'overview'))
    if (!win) throw new Error(`找不到窗口 ${w}`)
    win.close()
  }, which)
}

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

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

test('关闭最后一个项目窗口：不确认，项目转入后台，自动打开总览并列出后台项目', async () => {
  await answerDialogs(1)
  const opened = app.electronApp.waitForEvent('window')
  await closeWindow('main')
  overview = await opened
  await expect(overview).toHaveURL(/#overview$/)
  const banner = overview.locator('[data-testid="overview-background"]')
  await expect(banner).toBeVisible({ timeout: 30_000 })
  const item = banner.locator('[data-testid="overview-background-kappa"]')
  await expect(item).toContainText('Kappa')
  // TK-395：一行摘要，没有执行中任务 / Monitor / scheduler 等计数为 0 的项不显示；休眠 / 离线会话不计入 W
  await expect(item).not.toContainText('TK')
  await expect(item).not.toContainText('休眠')
  await expect(item).not.toContainText('离线')
  await expect(overview.locator('[data-testid="overview-project-kappa"]')).toContainText('后台运行')
  expect(await dialogCount()).toBe(0) // 关窗不弹确认框
  expect(app.electronApp.windows()).toHaveLength(1)
  await overview.screenshot({ path: screenshotPath('60-overview-background') })
})

test('项目窗口都关了时关闭总览等同 Cmd+Q：弹退出确认，取消则保留总览', async () => {
  await closeWindow('overview')
  await expect.poll(dialogCount).toBe(1)
  await expect.poll(() => app.electronApp.windows().length).toBe(1)
  await expect(overview.locator('[data-testid="overview-background-kappa"]')).toBeVisible()
})

test('点击后台项目的名字：新开窗口直接挂回后台项目', async () => {
  const opened = app.electronApp.waitForEvent('window')
  await overview.locator('[data-testid="overview-background-kappa"] [data-testid="overview-open-kappa"]').click()
  const main = await opened
  await expect(main.locator('[data-testid="project-switch"]')).toContainText('Kappa', { timeout: 30_000 })
  // 总览是过渡窗口：切到项目窗口后自动关闭（TK-312）
  await expect.poll(overviewWindowCount).toBe(0)
  await main.screenshot({ path: screenshotPath('61-background-reopened') })
})

test('还有项目窗口时关闭总览只关它自己；「彻底关闭」停止后台项目', async () => {
  const before = await dialogCount()
  // 上一步切到项目窗口后总览已自动关闭：重新从菜单打开，再关它（只关总览，项目窗口仍在）
  overview = await openOverviewViaMenu()
  // TK-397：运行中（有项目窗口）的项目卡片上没有「彻底关闭」，只有后台运行的才有
  await expect(overview.locator('[data-testid="overview-project-kappa"]')).toContainText('运行中')
  await expect(overview.locator('[data-testid="overview-card-stop-kappa"]')).toHaveCount(0)
  await overview.screenshot({ path: screenshotPath('174-overview-running-no-stop') })
  await closeWindow('overview')
  await expect.poll(() => app.electronApp.windows().length).toBe(1)
  expect(await dialogCount()).toBe(before)
  // 再关项目窗口 → 后台 → 总览自动打开
  const opened = app.electronApp.waitForEvent('window')
  await closeWindow('main')
  overview = await opened
  await expect(overview.locator('[data-testid="overview-background-kappa"]')).toBeVisible({ timeout: 30_000 })
  // TK-395：项目详情卡片上也有「彻底关闭」（后台运行时显示），与后台行的 × 走同一个确认流程
  await expect(overview.locator('[data-testid="overview-card-stop-kappa"]')).toBeVisible()
  await answerDialogs(0) // 有忙碌 agent 时的确认：停止
  await overview.locator('[data-testid="overview-card-stop-kappa"]').click()
  await expect(overview.locator('[data-testid="overview-background"]')).toHaveCount(0, { timeout: 30_000 })
  // TK-437：已关闭的项目不再渲染详情块，收进末尾的「已关闭」分组（默认折叠）
  await expect(overview.locator('[data-testid="overview-project-kappa"]')).toHaveCount(0)
  await expect(overview.locator('[data-testid="overview-closed-toggle"]')).toContainText('已关闭')
  await overview.screenshot({ path: screenshotPath('62-overview-background-stopped') })
})

test('点击「已关闭」分组里的项目：从总览新开窗口打开该项目（TK-311 / TK-437）', async () => {
  const toggle = overview.locator('[data-testid="overview-closed-toggle"]')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  const opened = app.electronApp.waitForEvent('window')
  await overview.locator('[data-testid="overview-closed-kappa"]').click()
  const main = await opened
  await expect(main.locator('[data-testid="project-switch"]')).toContainText('Kappa', { timeout: 30_000 })
  await main.screenshot({ path: screenshotPath('63-overview-title-closed-opened') })
})
