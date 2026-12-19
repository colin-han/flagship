import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 关闭详情面板即取消钉住（TK-363）：× 按钮、⌘W 都会把分屏状态清掉，下次打开是浮动的；
 * 钉住时切换到另一个讨论不算关闭，分屏保持。
 */

let app: AppInstance

const discussion = (id: string, title: string): string =>
  ['---', `id: ${id}`, `title: ${title}`, 'status: needs-user', 'createdBy: e2e', 'subscribers: []', 'linkedDocs: []', 'createdAt: 2026-01-01T00:00:00.000Z', 'updatedAt: 2026-01-01T00:00:00.000Z', '---', '## 问题陈述', '', 'e2e 播种。', '', '## 讨论记录', ''].join('\n')

const drawer = (page: Page) => page.getByTestId('detail-drawer')

/** 点击应用菜单里的「关闭窗口」（⌘W 在详情面板内时的行为，主进程先问渲染进程）。 */
async function pressCmdW(): Promise<void> {
  await app.electronApp.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('closeWindow')?.click()
  })
}

test.beforeAll(async () => {
  app = await launchApp()
  // 播种两条讨论（⌘1 / ⌘2 打开）；项目在用例里通过界面创建，slug 为 unpin
  const projectDir = join(app.env.dataDir, 'projects', 'unpin')
  mkdirSync(join(projectDir, 'discussions'), { recursive: true })
  writeFileSync(join(projectDir, 'discussions', 'D-1-unpin.md'), discussion('D-1', '第一条讨论'))
  writeFileSync(join(projectDir, 'discussions', 'D-2-unpin.md'), discussion('D-2', '第二条讨论'))
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Unpin，打开第一条讨论（浮动）', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Unpin', repoPath: app.env.repoPath })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Unpin')
  // 看板数据（讨论列表）在项目配置就位之后才推送到位；负载下讨论还没到就按 ⌘1 会打空（编号目标为空，什么也不做），
  // drawer 永远不出现，后面三个用例连锁超时（本机看板 TK-53）。等第一条讨论渲染出来再按（与 detail-pin 等左栏会话行同理）。
  await expect(page.locator('.discussion-item').first()).toBeVisible({ timeout: 30_000 })
  await page.keyboard.press('Meta+1')
  await expect(drawer(page)).toContainText('第一条讨论')
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'false')
})

test('钉住后点 × 关闭，再打开：是未钉住的浮动面板', async () => {
  const page = app.window
  await page.getByTestId('drawer-pin').click()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
  await expect(page.getByTestId('center-split')).toBeVisible()
  await drawer(page).getByRole('button', { name: '关闭' }).click()
  await expect(drawer(page)).toHaveCount(0)
  await expect(page.getByTestId('center-split')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('flagship.drawer.pinned'))).toBeNull()
  await page.keyboard.press('Meta+1')
  await expect(drawer(page)).toBeVisible()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'false')
  await expect(page.getByTestId('center-split')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('165-unpin-after-close') })
})

test('钉住后焦点在面板内按 ⌘W：关闭并取消钉住，窗口不关', async () => {
  const page = app.window
  await page.getByTestId('drawer-pin').click()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
  await drawer(page).getByRole('button', { name: '关闭' }).focus()
  await pressCmdW()
  await expect(drawer(page)).toHaveCount(0)
  expect(page.isClosed()).toBe(false)
  await page.keyboard.press('Meta+1')
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'false')
  await expect(page.getByTestId('center-split')).toHaveCount(0)
})

test('钉住时切换到另一条讨论：不算关闭，分屏保持', async () => {
  const page = app.window
  await page.getByTestId('drawer-pin').click()
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
  await page.keyboard.press('Meta+2')
  await expect(drawer(page)).toContainText('第二条讨论')
  await expect(drawer(page)).toHaveAttribute('data-pinned', 'true')
  await expect(page.getByTestId('center-split')).toBeVisible()
  await page.screenshot({ path: screenshotPath('166-pin-kept-on-switch') })
})
