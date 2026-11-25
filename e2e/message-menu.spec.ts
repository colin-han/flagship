import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主入口时间线消息右键菜单（TK-301）：右键消息气泡弹出菜单、方向键导航、Esc 关闭、回复接线。
 * 输入框 / 选中文字的原生编辑菜单由主进程弹出，Playwright 无法驱动，由 tests/main/contextMenu.test.ts 覆盖菜单内容。
 */

let app: AppInstance | undefined

function cur(): AppInstance {
  if (!app) throw new Error('app 未启动')
  return app
}

test.beforeAll(async () => {
  app = await launchApp()
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  if (app) await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
  app = undefined
})

async function send(page: Page, text: string): Promise<void> {
  await page.locator('.composer textarea').fill(text)
  await page.locator('.composer button.btn.primary').click()
  await expect(page.locator('.event.ev-user .event-md', { hasText: text })).toBeVisible()
}

test('右键消息气泡：菜单项、方向键导航、Esc 关闭、回复', async () => {
  const page = cur().window
  await createProjectViaUi(page, { name: 'Menu', repoPath: cur().env.repoPath, goal: '消息右键菜单测试' })
  await expect(page.locator('[data-testid="timeline-skeleton"]')).toHaveCount(0)
  await send(page, '请看 TK-301 与 D-5 的进展')

  const row = page.locator('.event.ev-user', { hasText: '请看 TK-301' })
  await row.click({ button: 'right' })
  const menu = page.locator('[data-testid="pop-menu"]')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '拷贝文字' })).toBeFocused()
  await expect(menu.getByRole('menuitem', { name: '拷贝为 Markdown' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '回复' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '打开 TK-301' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '打开 D-5' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('80-message-menu') })

  // 方向键导航：↓ 到下一项，↑ 回到第一项，再 ↑ 循环到最后一项
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: '拷贝为 Markdown' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(menu.getByRole('menuitem', { name: '拷贝文字' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(menu.getByRole('menuitem', { name: '打开 D-5' })).toBeFocused()

  // Esc 关闭
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)

  // 回复：与行内「↩ 回复」一致，输入框上方出现回复条
  await row.click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '回复' }).click()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('[data-testid="reply-bar"]')).toContainText('请看 TK-301')
})
