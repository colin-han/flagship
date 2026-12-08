import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 详情面板导航（TK-459）：正文里存在的对象引用显示为链接，点击在面板打开并入历史；
 * 后退 / 前进按钮与 ⌘← / ⌘→；输入框聚焦时 ⌘← / ⌘→ 保持系统默认；不存在的编号与代码里的文本不链接。
 */

let app: AppInstance

const NOW = '2026-01-01T00:00:00.000Z'
const doc = (meta: Record<string, unknown>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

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
const back = () => app.window.getByTestId('drawer-nav-back')
const forward = () => app.window.getByTestId('drawer-nav-forward')
const title = () => drawer().locator('.drawer-title')

test('创建项目并播种三个互相引用的任务', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Nav', repoPath: app.env.repoPath })
  const tasksDir = join(app.env.dataDir, 'projects', 'nav', 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  const meta = (id: string, t: string): Record<string, unknown> => ({ id, title: t, status: 'todo', priority: 'P2', createdBy: 'e2e', createdAt: NOW, updatedAt: NOW })
  writeFileSync(join(tasksDir, 'TK-1-first.md'), doc(meta('TK-1', '第一个'), '## 背景\n\n先看 TK-2，不存在的 TK-99 不链接，代码 `TK-3` 也不链接。\n\n## 进展记录\n'))
  writeFileSync(join(tasksDir, 'TK-2-second.md'), doc(meta('TK-2', '第二个'), '## 背景\n\n接着看 TK-3。\n\n## 进展记录\n'))
  writeFileSync(join(tasksDir, 'TK-3-third.md'), doc(meta('TK-3', '第三个'), '## 背景\n\n最后一个。\n\n## 进展记录\n'))
  await window.evaluate(() => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: '刷新' }))
  await expect(window.locator('.task-item', { hasText: 'TK-3' })).toBeVisible({ timeout: 20_000 })
})

test('点击链接依次打开，后退 / 前进按钮与置灰状态正确；不存在的编号与代码不链接', async () => {
  const { window } = app
  await window.locator('.task-item', { hasText: 'TK-1' }).first().click()
  await expect(title()).toContainText('TK-1')
  await expect(back()).toBeDisabled()
  await expect(forward()).toBeDisabled()

  const body = drawer().locator('.markdown').first()
  await expect(body.locator('a.ref-link')).toHaveCount(1)
  await expect(body.locator('a.ref-link')).toHaveAttribute('title', 'TK-2 第二个')
  await expect(body).toContainText('TK-99')
  await expect(body.locator('code', { hasText: 'TK-3' })).toBeVisible()
  await window.screenshot({ path: screenshotPath('459-ref-link') })

  await body.locator('a.ref-link').click()
  await expect(title()).toContainText('TK-2')
  await expect(back()).toBeEnabled()
  await expect(forward()).toBeDisabled()
  await drawer().locator('.markdown a.ref-link', { hasText: 'TK-3' }).first().click()
  await expect(title()).toContainText('TK-3')
  await window.screenshot({ path: screenshotPath('459-nav-third') })

  await back().click()
  await expect(title()).toContainText('TK-2')
  await back().click()
  await expect(title()).toContainText('TK-1')
  await expect(back()).toBeDisabled()
  await expect(forward()).toBeEnabled()
  await forward().click()
  await forward().click()
  await expect(title()).toContainText('TK-3')
  await expect(forward()).toBeDisabled()
})

test('⌘← / ⌘→ 导航；输入框聚焦时不触发导航', async () => {
  const { window } = app
  await window.locator('.drawer').focus()
  await window.keyboard.press('Meta+ArrowLeft')
  await expect(title()).toContainText('TK-2')
  await window.keyboard.press('Meta+ArrowRight')
  await expect(title()).toContainText('TK-3')
  await window.keyboard.press('Meta+ArrowLeft')
  await expect(title()).toContainText('TK-2')

  // 任务留言输入框聚焦：⌘← 只移动光标，不后退
  const input = drawer().locator('textarea').last()
  await input.fill('abc')
  await input.focus()
  await window.keyboard.press('Meta+ArrowLeft')
  await expect(title()).toContainText('TK-2')
  await expect.poll(() => input.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)).toBe(0)
  await input.fill('')
})

test('关闭面板清空历史，重新打开从头开始', async () => {
  const { window } = app
  await window.keyboard.press('Escape')
  await expect(drawer()).toHaveCount(0)
  await window.locator('.task-item', { hasText: 'TK-2' }).first().click()
  await expect(title()).toContainText('TK-2')
  await expect(back()).toBeDisabled()
  await expect(forward()).toBeDisabled()
})
