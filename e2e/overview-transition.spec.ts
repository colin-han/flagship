import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 总览是过渡窗口（用户 2026-11-26 要求，TK-312）：总览加载完成后，任一项目窗口获得焦点即自动关闭总览，
 * 且自动关闭不弹 Cmd+Q 确认（TK-303）；从总览点击项目标题跳到项目窗口同样会关闭总览。
 */

let app: AppInstance
let overview: Page | undefined

/** 原生确认框 Playwright 点不到：替换 dialog.showMessageBox 计数（任何确认框都会被记下）。 */
const countDialogs = async (): Promise<void> => {
  await app.electronApp.evaluate(({ dialog }) => {
    const g = globalThis as unknown as { __e2eDialogCount: number }
    g.__e2eDialogCount = 0
    dialog.showMessageBox = () => {
      g.__e2eDialogCount++
      return Promise.resolve({ response: 1, checkboxChecked: false })
    }
  })
}
const dialogCount = (): Promise<number> => app.electronApp.evaluate(() => (globalThis as unknown as { __e2eDialogCount: number }).__e2eDialogCount)

/** 总览窗口数（URL 以 #overview 结尾）。 */
const overviewWindows = (): number => app.electronApp.windows().filter((w) => w.url().endsWith('#overview')).length

/** 触发菜单「窗口 → 总览」（⇧⌘O 是原生 accelerator，CDP 合成按键不会触发，改为主进程点击同一菜单项）。 */
const triggerOverviewMenu = async (): Promise<void> => {
  await app.electronApp.evaluate(({ Menu }, label) => {
    const all = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    const item = all.find((i) => i.label === label)
    if (!item) throw new Error(`找不到菜单项 ${label}`)
    item.click()
  }, '总览')
}

/**
 * 模拟用户切换到项目窗口：无打扰模式下窗口不可见、应用不在前台，OS 不会发出真正的 focus 事件，
 * 所以在主进程对项目窗口 emit 'focus'，走与真实焦点事件相同的监听器（noteWindowFocus / 总览过渡）。
 */
const focusProjectWindow = async (): Promise<void> => {
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((x) => !x.webContents.getURL().endsWith('#overview'))
    if (!win) throw new Error('找不到项目窗口')
    win.emit('focus')
  })
}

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

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

test('总览打开后，切换到项目窗口即自动关闭总览，不弹确认框', async () => {
  await countDialogs()
  const opened = app.electronApp.waitForEvent('window')
  await triggerOverviewMenu()
  overview = await opened
  await overview.waitForLoadState('domcontentloaded')
  await expect(overview.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  expect(overviewWindows()).toBe(1)
  await focusProjectWindow()
  await expect.poll(overviewWindows, { timeout: 15_000 }).toBe(0)
  expect(await dialogCount()).toBe(0)
  await app.window.screenshot({ path: screenshotPath('64-overview-transition-closed') })
})

test('从总览点击项目标题跳到项目窗口，总览随之自动关闭', async () => {
  const opened = app.electronApp.waitForEvent('window')
  await triggerOverviewMenu()
  overview = await opened
  await expect(overview.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  await overview.locator('[data-testid="overview-project-kappa"] [data-testid="overview-project-title"]').click()
  await expect.poll(overviewWindows, { timeout: 15_000 }).toBe(0)
  expect(await dialogCount()).toBe(0)
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})
