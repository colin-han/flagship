import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 成本面板是过渡窗口（用户 2026-11-27 要求，TK-318，复用 TK-312 机制）：成本面板加载完成后，
 * 任一项目窗口获得焦点即自动关闭，不弹确认；焦点切到总览等非项目窗口时不关闭。
 */

let app: AppInstance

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

const windowsOf = (suffix: string): number => app.electronApp.windows().filter((w) => w.url().endsWith(suffix)).length
const costWindows = (): number => windowsOf('#cost')
const overviewWindows = (): number => windowsOf('#overview')

/** 模拟 OS 的焦点事件：无打扰模式窗口不可见，OS 不会发真正的 focus，所以在主进程对窗口 emit 'focus'，走同一个监听器。 */
const focusWindow = async (kind: 'project' | 'overview' | 'cost'): Promise<void> => {
  await app.electronApp.evaluate(({ BrowserWindow }, k) => {
    const win = BrowserWindow.getAllWindows().find((x) => {
      const url = x.webContents.getURL()
      return k === 'project' ? !url.endsWith('#overview') && !url.endsWith('#cost') : url.endsWith(`#${k}`)
    })
    if (!win) throw new Error(`找不到 ${k} 窗口`)
    win.emit('focus')
  }, kind)
}

/** 从项目窗口点「成本面板」按钮打开成本面板，等它加载出内容。 */
const openCost = async (): Promise<Page> => {
  const opened = app.electronApp.waitForEvent('window')
  await app.window.getByRole('button', { name: '成本面板' }).click()
  const cost = await opened
  await cost.waitForLoadState('domcontentloaded')
  await expect(cost.locator('[data-testid="cost-total"], [data-testid="cost-skeleton"]').first()).toBeVisible({ timeout: 30_000 })
  return cost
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

test('创建项目 Mu', async () => {
  await createProjectViaUi(app.window, { name: 'Mu', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Mu')
})

test('成本面板打开后，切换到项目窗口即自动关闭，不弹确认框', async () => {
  await countDialogs()
  const cost = await openCost()
  expect(costWindows()).toBe(1)
  await cost.screenshot({ path: screenshotPath('94-cost-before-transition') })
  await focusWindow('project')
  await expect.poll(costWindows, { timeout: 15_000 }).toBe(0)
  expect(await dialogCount()).toBe(0)
  await app.window.screenshot({ path: screenshotPath('95-cost-transition-closed') })
})

test('焦点切到成本面板自己或总览时不关闭；之后切到项目窗口才关闭，且可再次打开', async () => {
  await openCost()
  await focusWindow('cost')
  expect(costWindows()).toBe(1)

  const overviewOpened = app.electronApp.waitForEvent('window')
  await app.electronApp.evaluate(({ Menu }) => {
    const all = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    all.find((i) => i.label === '总览')?.click()
  })
  const overview = await overviewOpened
  await expect(overview.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  await focusWindow('overview')
  expect(costWindows()).toBe(1)
  expect(overviewWindows()).toBe(1)

  await focusWindow('project')
  await expect.poll(costWindows, { timeout: 15_000 }).toBe(0)
  await expect.poll(overviewWindows, { timeout: 15_000 }).toBe(0)

  await openCost()
  expect(costWindows()).toBe(1)
  await focusWindow('project')
  await expect.poll(costWindows, { timeout: 15_000 }).toBe(0)
})
