import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 「＋ 新项目」按钮上的 ⇧⌘N 快捷键提示（TK-319）：空态页大按钮与左栏按钮都挂 KbdHint，按住修饰键时显示。
 */

let app: AppInstance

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

test('空态页的「＋ 新项目」按住修饰键时显示 ⇧⌘N', async () => {
  const { window } = app
  const hint = window.locator('.empty-state button', { hasText: '新项目' }).locator('[data-testid="kbd-hint"]')
  await expect(hint).toHaveText('⇧⌘N')
  await window.keyboard.down('Meta')
  try {
    await expect(hint).toHaveClass(/show/)
    await window.screenshot({ path: screenshotPath('86-new-project-hint-empty') })
  } finally {
    await window.keyboard.up('Meta')
  }
  await expect(hint).not.toHaveClass(/show/, { timeout: 15_000 })
})

test('左栏「＋ 新项目」按住修饰键时显示 ⇧⌘N', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Nu', repoPath: app.env.repoPath })
  const button = window.locator('.sidebar-footer button', { hasText: '新项目' })
  const hint = button.locator('[data-testid="kbd-hint"]')
  await expect(hint).toHaveText('⇧⌘N')
  await expect(button).toHaveAttribute('title', '在新窗口中新建项目（⇧⌘N）')
  await window.keyboard.down('Meta')
  try {
    await expect(hint).toHaveClass(/show/)
    await window.locator('.sidebar-footer').screenshot({ path: screenshotPath('87-new-project-hint-sidebar') })
  } finally {
    await window.keyboard.up('Meta')
  }
})
