import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左右侧栏收起（TK-405）：⌘J 收放左栏、⌘K 收放右栏、⇧F12 同时收放两边；
 * 输入框聚焦时也生效；右栏收起时 ⌘1 仍能打开详情面板（贴窗口右边缘）；重新加载窗口后状态保持。
 */

let app: AppInstance

const discussion = (id: string, title: string): string =>
  ['---', `id: ${id}`, `title: ${title}`, 'status: needs-user', 'createdBy: e2e', 'subscribers: []', 'linkedDocs: []', 'createdAt: 2026-01-01T00:00:00.000Z', 'updatedAt: 2026-01-01T00:00:00.000Z', '---', '## 问题陈述', '', 'e2e 播种。', '', '## 讨论记录', ''].join('\n')

const sidebar = (page: Page) => page.getByTestId('sidebar')
const rightPanel = (page: Page) => page.locator('.right-panel')

async function expectState(page: Page, left: 'open' | 'collapsed', right: 'open' | 'collapsed'): Promise<void> {
  if (left === 'open') {
    await expect(sidebar(page)).toBeVisible()
    await expect(page.getByTestId('expand-left')).toHaveCount(0)
  } else {
    await expect(sidebar(page)).toBeHidden()
    await expect(page.getByTestId('expand-left')).toBeVisible()
  }
  if (right === 'open') {
    await expect(rightPanel(page)).toBeVisible()
    await expect(page.getByTestId('expand-right')).toHaveCount(0)
  } else {
    await expect(rightPanel(page)).toBeHidden()
    await expect(page.getByTestId('expand-right')).toBeVisible()
  }
}

test.beforeAll(async () => {
  app = await launchApp()
  const projectDir = join(app.env.dataDir, 'projects', 'fold')
  mkdirSync(join(projectDir, 'discussions'), { recursive: true })
  writeFileSync(join(projectDir, 'discussions', 'D-1-fold.md'), discussion('D-1', '折叠栏播种讨论'))
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('⌘J / ⌘K 分别收放左栏、右栏；栏顶部按钮与边条也能收放', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Fold', repoPath: app.env.repoPath })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Fold')
  await expect(page.locator('.discussion-item', { hasText: '折叠栏播种讨论' })).toBeVisible({ timeout: 30_000 })
  await expectState(page, 'open', 'open')
  await page.screenshot({ path: screenshotPath('70-panels-open'), fullPage: true })

  await page.keyboard.press('Meta+j')
  await expectState(page, 'collapsed', 'open')
  await page.screenshot({ path: screenshotPath('71-left-collapsed'), fullPage: true })
  await page.keyboard.press('Meta+j')
  await expectState(page, 'open', 'open')

  await page.keyboard.press('Meta+k')
  await expectState(page, 'open', 'collapsed')
  await page.screenshot({ path: screenshotPath('72-right-collapsed'), fullPage: true })
  await page.keyboard.press('Meta+k')
  await expectState(page, 'open', 'open')

  // 按钮收起、边条展开
  await page.getByTestId('collapse-left').click()
  await expectState(page, 'collapsed', 'open')
  await page.getByTestId('expand-left').click()
  await expectState(page, 'open', 'open')
  await page.getByTestId('collapse-right').click()
  await expectState(page, 'open', 'collapsed')
  await page.getByTestId('expand-right').click()
  await expectState(page, 'open', 'open')
})

test('⇧F12：一边开一边收时按一次全部收起，再按一次全部展开', async () => {
  const page = app.window
  await page.keyboard.press('Meta+j') // 左栏收起、右栏展开
  await expectState(page, 'collapsed', 'open')
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'collapsed', 'collapsed')
  await page.screenshot({ path: screenshotPath('73-both-collapsed'), fullPage: true })
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'open', 'open')
  // 两边都展开时按一次也是全部收起
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'collapsed', 'collapsed')
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'open', 'open')
})

test('输入框聚焦时快捷键照样生效，且不往输入框里插字符', async () => {
  const page = app.window
  const input = page.locator('textarea').first()
  await input.click()
  await expect(input).toBeFocused()
  await page.keyboard.press('Meta+j')
  await expectState(page, 'collapsed', 'open')
  await page.keyboard.press('Meta+k')
  await expectState(page, 'collapsed', 'collapsed')
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'open', 'open')
  await expect(input).toHaveValue('')
})

test('右栏收起时 ⌘1 仍能打开详情面板，面板贴窗口右边缘；左栏收起时 ⌘E 聚焦主入口', async () => {
  const page = app.window
  await page.keyboard.press('Shift+F12') // 两栏都收起
  await expectState(page, 'collapsed', 'collapsed')
  await page.keyboard.press('Meta+1')
  const drawer = page.getByTestId('detail-drawer')
  await expect(drawer).toContainText('折叠栏播种讨论')
  const box = await drawer.boundingBox()
  const viewport = page.viewportSize() ?? { width: 0, height: 0 }
  expect(box).not.toBeNull()
  expect(Math.round((box?.x ?? 0) + (box?.width ?? 0))).toBeGreaterThanOrEqual(viewport.width - 1) // 右边缘贴着窗口
  await page.screenshot({ path: screenshotPath('74-drawer-right-collapsed'), fullPage: true })
  await expectState(page, 'collapsed', 'collapsed') // 打开详情不会自动展开右栏
  await drawer.getByRole('button', { name: '关闭' }).click()
  await page.keyboard.press('Meta+e')
  await expect(page.locator('textarea').first()).toBeFocused()
})

test('重新加载窗口后收起状态保持', async () => {
  const page = app.window
  await page.keyboard.press('Meta+j') // 此时两栏都收起 → 左栏展开、右栏收起
  await expectState(page, 'open', 'collapsed')
  await page.reload()
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Fold', { timeout: 30_000 })
  await expectState(page, 'open', 'collapsed')
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'collapsed', 'collapsed')
  await page.reload()
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Fold', { timeout: 30_000 })
  await expectState(page, 'collapsed', 'collapsed')
  await page.screenshot({ path: screenshotPath('75-collapsed-after-reload'), fullPage: true })
  await page.keyboard.press('Shift+F12')
  await expectState(page, 'open', 'open')
})
