import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 总览里已关闭的项目（TK-437）：列表末尾折叠成「已关闭」分组，默认折叠；展开后每项只显示一行，没有详情；
 * 点击一行即打开该项目。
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

/** 触发菜单「窗口 → 总览」（原生 accelerator 无法被 CDP 合成按键触发，改为主进程点击同一菜单项）。 */
const triggerOverviewMenu = async (): Promise<void> => {
  await app.electronApp.evaluate(({ Menu }, label) => {
    const all = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    const item = all.find((i) => i.label === label)
    if (!item) throw new Error(`找不到菜单项 ${label}`)
    item.click()
  }, '总览')
}

const openOverview = async (): Promise<Page> => {
  const opened = app.electronApp.waitForEvent('window')
  await triggerOverviewMenu()
  const page = await opened
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  return page
}

test('创建项目 Mu 与 Nu，停止并关闭 Mu（Nu 保持打开）', async () => {
  await createProjectViaUi(app.window, { name: 'Mu', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Mu')
  // 「＋ 新项目」在新窗口打开表单（TK-299），在那个窗口里创建
  const formOpened = app.electronApp.waitForEvent('window')
  await app.window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const form = await formOpened
  await form.waitForLoadState('domcontentloaded')
  await fillNewProjectInWindow(form, { name: 'Nu', repoPath: app.env.repoPath })
  // 在 Nu 的窗口里停止 Mu：停止会关闭 Mu 自己的窗口，不能在它上面等待返回值
  await form.evaluate(() => (globalThis as unknown as { flagship: { stopProjectAndClose(slug: string): Promise<unknown> } }).flagship.stopProjectAndClose('mu'))
})

test('已关闭分组在列表末尾、默认折叠，展开后每项一行且没有详情，点击可打开项目', async () => {
  const overview = await openOverview()
  const group = overview.locator('[data-testid="overview-closed"]')
  await expect(group).toBeVisible({ timeout: 30_000 })
  await expect(group.locator('[data-testid="overview-closed-toggle"]')).toHaveAttribute('aria-expanded', 'false')
  await expect(group.locator('.overview-closed-list')).toHaveCount(0)
  // 已关闭项目不渲染详情块；未关闭的 Nu 仍有详情块
  await expect(overview.locator('[data-testid="overview-project-mu"]')).toHaveCount(0)
  await expect(overview.locator('[data-testid="overview-project-nu"]')).toBeVisible()
  await overview.screenshot({ path: screenshotPath('96-overview-closed-collapsed') })

  await group.locator('[data-testid="overview-closed-toggle"]').click()
  await expect(group.locator('[data-testid="overview-closed-toggle"]')).toHaveAttribute('aria-expanded', 'true')
  const row = group.locator('[data-testid="overview-closed-mu"]')
  await expect(row).toBeVisible()
  await expect(row.locator('.overview-closed-name')).toHaveText('Mu')
  await overview.screenshot({ path: screenshotPath('97-overview-closed-expanded') })

  // 分组位于所有项目块之后
  const blocks = overview.locator('[data-testid^="overview-project-"]')
  const lastBlockBox = await blocks.last().boundingBox()
  const groupBox = await group.boundingBox()
  expect(lastBlockBox && groupBox && groupBox.y >= lastBlockBox.y).toBe(true)

  // 展开状态被记住
  await overview.reload()
  await expect(overview.locator('[data-testid="overview-closed-toggle"]')).toHaveAttribute('aria-expanded', 'true')

  await overview.locator('[data-testid="overview-closed-mu"]').click()
  await expect.poll(() => app.electronApp.windows().filter((w) => !w.url().endsWith('#overview')).length, { timeout: 30_000 }).toBeGreaterThan(0)
})
