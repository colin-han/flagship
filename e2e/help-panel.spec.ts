import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 帮助面板（TK-458）：左栏「帮助」按钮与应用菜单「帮助 → 帮助面板」都能打开；术语表可搜索；流程图渲染；
 * 任务图例的「了解更多」定位到术语表对应条目；FAQ 里能重新打开欢迎页。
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

const drawer = () => app.window.getByTestId('detail-drawer')
const panel = () => app.window.getByTestId('help-panel')

test('创建项目；左栏「帮助」按钮打开帮助面板：流程图渲染、术语表与 FAQ 齐全', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Helpy', repoPath: app.env.repoPath })
  await window.getByTestId('open-help').click()
  await expect(drawer()).toContainText('帮助')
  await expect(panel()).toBeVisible()
  await expect(panel().getByTestId('mermaid-block')).toBeVisible({ timeout: 30_000 })
  await expect(panel().getByTestId('help-faq')).toContainText('会话需要登录怎么办')
  await expect(panel().getByTestId('help-faq')).toContainText('worker 为什么没动')
  await expect(panel().getByTestId('help-glossary')).toContainText('主工作分支')
  await window.screenshot({ path: screenshotPath('458-help-panel') })
})

test('搜索术语：只显示匹配项，无匹配有提示', async () => {
  const { window } = app
  await window.getByTestId('help-search').fill('等待中')
  await expect(panel().getByTestId('help-term-waiting')).toBeVisible()
  await expect(panel().getByTestId('help-term-mainBranch')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('458-help-search') })
  await window.getByTestId('help-search').fill('这个词不存在zzz')
  await expect(window.getByTestId('help-empty')).toBeVisible()
  await window.getByTestId('help-search').fill('')
  await expect(panel().getByTestId('help-term-mainBranch')).toBeVisible()
})

test('应用菜单「帮助 → 帮助面板」也能打开', async () => {
  const { window, electronApp } = app
  await window.keyboard.press('Escape')
  await expect(drawer()).toHaveCount(0)
  await electronApp.evaluate(({ Menu }) => {
    const help = Menu.getApplicationMenu()?.items.find((i) => i.role === 'help')
    help?.submenu?.items.find((i) => i.label === '帮助面板')?.click()
  })
  await expect(panel()).toBeVisible()
})

test('任务图例的「了解更多」定位到术语表对应条目', async () => {
  const { window } = app
  await window.keyboard.press('Escape')
  await window.locator('.legend-btn').first().click()
  await window.getByTestId('legend-more-waiting').click()
  const term = panel().getByTestId('help-term-waiting')
  await expect(term).toBeVisible()
  await expect(term).toHaveClass(/help-target/)
  await window.screenshot({ path: screenshotPath('458-help-anchor') })
})

test('FAQ「怎么重新打开欢迎页」里的按钮重新打开欢迎页', async () => {
  const { window } = app
  await panel().getByTestId('help-faq-welcome').locator('summary').click()
  await window.getByTestId('help-open-welcome').click()
  await expect(window.getByTestId('welcome-dialog')).toBeVisible()
})
