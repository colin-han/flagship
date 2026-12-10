import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 标题栏状态徽标（TK-498）：原来占整行的顶部横幅（更新 / 发布 / 负载 / 资源…）合并成标题栏右侧的紧凑徽标，
 * 点击展开浮层看完整内容与操作；窄窗口放不下时合并成「⋯ N」；徽标与浮层不可拖动、其余标题栏仍可拖动；窗口顶部不再多出横幅行。
 * 资源徽标的细节见 resources.spec.ts，这里覆盖更新 / 发布 / 负载与布局。
 * e2e 的 app 不连真实发布分支：由 main 向窗口推送状态（与真实推送内容一致）。
 */

let app: AppInstance
const HEAD = 'd'.repeat(40)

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

async function push(channel: string, payload: unknown): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }, { channel: c, payload: p }) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send(c, p)
  }, { channel, payload })
}

test('创建项目 Tau', async () => {
  await createProjectViaUi(app.window, { name: 'Tau', repoPath: app.env.repoPath })
  await expect(app.window.getByTestId('titlebar-title')).toHaveText('- Tau', { timeout: 60_000 })
})

test('没有提示时标题栏右侧为空；更新 / 发布 / 负载出现时不增加顶部横幅行', async () => {
  const page = app.window
  await expect(page.getByTestId('titlebar-status')).toHaveCount(0)
  const sidebarTop = (): Promise<number> => page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().top)
  const before = await sidebarTop()
  expect(before).toBe(38)

  await push('flagship:push:updateStatus', { phase: 'available', branch: 'main', behind: 2, head: HEAD })
  await push('flagship:push:releaseStatus', { phase: 'available', ahead: 3, branch: 'develop', releaseBranch: 'main' })
  await push('flagship:push:systemLoad', { load: 12.3, cores: 8, minutes: 6, top: [{ pid: 1234, cpu: 91, summary: 'demo-task' }] })
  await expect(page.getByTestId('titlebar-badge-update')).toContainText('有新版本')
  await expect(page.getByTestId('titlebar-badge-release')).toContainText('待发布 3')
  await expect(page.getByTestId('titlebar-badge-overload')).toContainText('负载高 12.3')
  await expect(page.getByTestId('titlebar-badge-overload')).toHaveAttribute('data-tone', 'warn')
  await expect(page.getByTestId('titlebar-badge-update')).toHaveAttribute('data-tone', 'info')

  // 标题栏高度不变，布局仍在它下面；没有整宽横幅
  expect((await page.getByTestId('titlebar').boundingBox())?.height).toBe(38)
  expect(await sidebarTop()).toBe(before)
  await expect(page.locator('.update-banner, .release-banner, .overload-banner')).toHaveCount(0) // 浮层没打开时不渲染
  const badge = await page.getByTestId('titlebar-badge-update').boundingBox()
  expect(badge && badge.height <= 38).toBe(true)
  await page.screenshot({ path: screenshotPath('498-badges') })
})

test('更新徽标：浮层里有完整文字与「安装」；构建失败为红色，带日志与重试', async () => {
  const page = app.window
  await page.getByTestId('titlebar-badge-update').click()
  const pop = page.getByTestId('titlebar-popover')
  await expect(pop).toContainText('main 有 2 个新提交，可安装新版本')
  await expect(pop.getByRole('button', { name: '安装' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('498-popover-update') })
  // 点外面关闭
  await page.getByTestId('titlebar-title').click({ force: true })
  await expect(pop).toHaveCount(0)

  await push('flagship:push:updateStatus', { phase: 'failed', head: HEAD, error: '检查未通过', logFile: '/tmp/demo.log' })
  const badge = page.getByTestId('titlebar-badge-update')
  await expect(badge).toHaveAttribute('data-tone', 'error')
  await expect(badge).toContainText('构建失败')
  await badge.click()
  await expect(pop).toContainText('构建失败：检查未通过')
  await expect(pop).toContainText('/tmp/demo.log')
  await expect(pop.getByRole('button', { name: '重试' })).toBeVisible()
  await expect(pop.getByRole('button', { name: '知道了' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('498-popover-update-failed') })
  // 「知道了」：状态消失后徽标与浮层一起消失
  await push('flagship:push:updateStatus', { phase: 'idle' })
  await expect(badge).toHaveCount(0)
  await expect(pop).toHaveCount(0)
})

test('发布徽标：浮层里有版本级别、查看、发布；Esc 关闭', async () => {
  const page = app.window
  await page.getByTestId('titlebar-badge-release').click()
  const pop = page.getByTestId('titlebar-popover')
  await expect(pop).toContainText('develop 比 main 多 3 个提交，可发布')
  await expect(pop.locator('select[aria-label="版本级别"]')).toBeVisible()
  await expect(pop.getByRole('button', { name: '发布' })).toBeVisible()
  await pop.getByRole('button', { name: '查看' }).click()
  await page.screenshot({ path: screenshotPath('498-popover-release') })
  await page.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)

  await push('flagship:push:releaseStatus', { phase: 'failed', error: '合并冲突', logFile: '/tmp/release.log' })
  await expect(page.getByTestId('titlebar-badge-release')).toHaveAttribute('data-tone', 'error')
  await page.getByTestId('titlebar-badge-release').click()
  await expect(pop).toContainText('发布失败（发布分支未改动）：合并冲突')
  await expect(pop.getByRole('button', { name: '重试' })).toBeVisible()
  await page.keyboard.press('Escape')
})

test('标题栏仍可拖动；徽标与浮层不可拖动；负载浮层列出进程', async () => {
  const page = app.window
  const region = (testId: string): Promise<string> => page.getByTestId(testId).evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'))
  expect(await region('titlebar')).toBe('drag')
  expect(await region('titlebar-badge-overload')).toBe('no-drag')
  await page.getByTestId('titlebar-badge-overload').click()
  const pop = page.getByTestId('titlebar-popover')
  expect(await region('titlebar-popover')).toBe('no-drag')
  await expect(pop).toContainText('系统负载过高')
  await expect(pop).toContainText('demo-task（pid 1234，CPU 91%）')
  await page.screenshot({ path: screenshotPath('498-popover-overload') })
  await page.keyboard.press('Escape')
})

test('窄窗口：放不下的徽标合并成「⋯ N」，点开列出全部', async () => {
  const page = app.window
  await push('flagship:push:updateStatus', { phase: 'failed', head: HEAD, error: '检查未通过', logFile: '/tmp/demo.log' })
  await expect(page.getByTestId('titlebar-badge-update')).toBeVisible()
  await expect(page.getByTestId('titlebar-badge-more')).toHaveCount(0) // 宽窗口：三个都直接显示
  const original = await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getSize() ?? [0, 0])
  try {
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      w?.setMinimumSize(300, 300)
      w?.setSize(560, 700)
    })
    const more = page.getByTestId('titlebar-badge-more')
    await expect(more).toBeVisible({ timeout: 20_000 })
    await expect(more).toContainText('⋯')
    await page.screenshot({ path: screenshotPath('498-narrow-more') })
    // 严重的在前：构建失败（error）留在直接显示的位置，其余合并
    await expect(page.getByTestId('titlebar-badge-update')).toBeVisible()
    const hidden = Number((await more.innerText()).replace(/\D/g, ''))
    expect(hidden).toBeGreaterThanOrEqual(1)
    await more.click()
    const pop = page.getByTestId('titlebar-popover')
    await expect(pop.locator('.titlebar-popover-item')).toHaveCount(hidden)
    await page.screenshot({ path: screenshotPath('498-narrow-more-open') })
    await page.keyboard.press('Escape')
    // 标题栏仍是单行 38px，徽标不超出
    expect((await page.getByTestId('titlebar').boundingBox())?.height).toBe(38)
  } finally {
    await app.electronApp.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size[0] ?? 1280, size[1] ?? 800), original)
  }
  await expect(page.getByTestId('titlebar-badge-more')).toHaveCount(0, { timeout: 20_000 })
  await push('flagship:push:updateStatus', { phase: 'idle' })
  await push('flagship:push:releaseStatus', { phase: 'idle' })
  await push('flagship:push:systemLoad', null)
  await expect(page.getByTestId('titlebar-status')).toHaveCount(0)
})
