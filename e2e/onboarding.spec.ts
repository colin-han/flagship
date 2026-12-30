import { expect, test } from '@playwright/test'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新人引导（TK-453）：首次启动欢迎页（跳过后不再出现、帮助菜单可重开）与各空状态的「下一步」卡片。
 * 默认 e2e 环境会预写 welcome-seen 标记，本用例启动前删掉它以模拟首次启动。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp({ beforeLaunch: async (env) => rm(join(env.dataDir, 'welcome-seen'), { force: true }) })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const sendShowWelcome = (): Promise<void> => app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.send('flagship:push:showWelcome'))

test.describe.configure({ mode: 'serial' })

test('首次启动显示欢迎页：含主工作分支提示、不提通知；跳过后重载不再出现；帮助菜单可重开', async () => {
  const { window: page } = app
  const dialog = page.locator('[data-testid="welcome-dialog"]')
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  await expect(dialog.getByTestId('mascot')).toHaveAttribute('data-pose', 'wave')
  await page.screenshot({ path: screenshotPath('onboarding-welcome-step1') })
  await page.locator('[data-testid="welcome-next"]').click()
  await expect(dialog).toContainText('确认主工作分支')
  await expect(dialog.getByTestId('mascot')).toHaveAttribute('data-pose', 'point')
  await page.screenshot({ path: screenshotPath('onboarding-welcome-step2') })
  await expect(dialog).not.toContainText('通知')
  await page.locator('[data-testid="welcome-next"]').click()
  await page.locator('[data-testid="welcome-next"]').click()
  await expect(dialog.getByTestId('mascot')).toHaveAttribute('data-pose', 'celebrate')
  await page.screenshot({ path: screenshotPath('onboarding-welcome-last') })
  await page.locator('[data-testid="welcome-skip"]').click()
  await expect(dialog).toBeHidden()
  await page.reload()
  await expect(page.locator('.empty-state')).toBeVisible({ timeout: 20_000 })
  await expect(dialog).toBeHidden()
  await sendShowWelcome()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('无项目空态有「三步开始」卡片；创建项目后主入口有「开始吧」卡片，示例只填充不发送，关闭后记住', async () => {
  const { window: page } = app
  await expect(page.locator('[data-testid="onboarding-empty"]')).toBeVisible()
  await expect(page.locator('.empty-state [data-testid="mascot"]')).toHaveAttribute('data-pose', 'point')
  await page.screenshot({ path: screenshotPath('onboarding-empty-project') })
  await createProjectViaUi(page, { name: 'Onboard', repoPath: app.env.repoPath })

  const card = page.locator('[data-testid="onboarding-start"]')
  await expect(card).toBeVisible()
  await page.screenshot({ path: screenshotPath('onboarding-start-card') })
  const textarea = page.locator('.composer textarea')
  await card.locator('[data-testid="onboarding-start-examples"] button').first().click()
  await expect(textarea).not.toHaveValue('')
  await expect(card).toBeVisible() // 只填充，不发送

  await card.locator('[data-testid="onboarding-start-close"]').click()
  await expect(card).toBeHidden()
  await page.reload()
  await expect(textarea).toBeVisible({ timeout: 30_000 })
  await expect(card).toBeHidden()
})

test('Roadmap 为空时显示引导卡片，按钮把规划请求填入输入框', async () => {
  const { window: page } = app
  await page.keyboard.press('Meta+Shift+M')
  const card = page.locator('[data-testid="onboarding-roadmap"]')
  await expect(card).toBeVisible()
  await page.screenshot({ path: screenshotPath('onboarding-roadmap-card') })
  await page.locator('[data-testid="roadmap-plan-btn"]').click()
  // Roadmap 面板有自己的输入框（草稿键 roadmap）：只预填，不发送
  await expect(page.locator('[data-testid="roadmap-input"] textarea')).toHaveValue(/阶段/)
})
