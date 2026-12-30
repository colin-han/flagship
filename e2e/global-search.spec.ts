import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * ⌘P 全局搜索（TK-320 / D-59）：打开浮层、编号模式、中文与拼音首字母、↩ / ⇧↩、最近访问、预览跟随高亮、Esc 关闭。
 * 启动前给项目播种几个任务。
 */

let app: AppInstance

const seedTask = (dir: string, n: number, title: string, status = 'todo'): void => {
  writeFileSync(
    join(dir, `TK-${n}-seed.md`),
    ['---', `id: "TK-${n}"`, `title: "${title}"`, `status: "${status}"`, 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', `updatedAt: "2026-01-0${(n % 9) + 1}T00:00:00.000Z"`, '---', '', '## 背景', '', `${title}的正文。`, '', '## 进展记录', ''].join('\n')
  )
}

test.beforeAll(async () => {
  app = await launchApp()
  const tasksDir = join(app.env.dataDir, 'projects', 'sigma', 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  seedTask(tasksDir, 1, '关闭窗口后台运行', 'merged')
  seedTask(tasksDir, 2, '全局搜索浮层')
  seedTask(tasksDir, 3, '任务三')
  seedTask(tasksDir, 30, '任务三十')
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const palette = () => app.window.locator('[data-testid="search-palette"]')
const input = () => app.window.locator('[data-testid="search-input"]')
const rows = () => app.window.locator('[data-testid="search-row"]')

/**
 * ⌘P 由主进程 before-input-event 拦截后推送 openSearch；Playwright 的合成按键不触发 before-input-event，
 * 所以在主进程直接发同一条推送通道（同 shortcuts.spec 的 ⌘/）。
 */
const pressCmdP = async (): Promise<void> => {
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('flagship:push:openSearch')
  })
  await expect(palette()).toBeVisible()
  await expect(input()).toBeFocused()
}

test('创建项目 Sigma', async () => {
  await createProjectViaUi(app.window, { name: 'Sigma', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Sigma')
})

test('⌘P 打开浮层；Esc 关闭', async () => {
  await pressCmdP()
  await expect(app.window.locator('[data-testid="search-tab-all"]')).toHaveAttribute('aria-selected', 'true')
  await input().press('Escape')
  await expect(palette()).toHaveCount(0)
})

test('t3：编号模式列出任务，精确命中在前；预览跟随高亮', async () => {
  await pressCmdP()
  await input().fill('t3')
  await expect(rows()).toHaveCount(2)
  await expect(rows().nth(0)).toHaveAttribute('data-key', 'TK-3:detail')
  await expect(rows().nth(1)).toHaveAttribute('data-key', 'TK-30:detail')
  const previewId = app.window.locator('[data-testid="search-preview-id"]')
  await expect(previewId).toHaveText('TK-3')
  await app.window.screenshot({ path: screenshotPath('97-search-id-mode') })
  await input().press('ArrowDown')
  await expect(previewId).toHaveText('TK-30')
  await expect(app.window.locator('[data-testid="search-preview"]')).toContainText('任务三十')
  await input().press('ArrowUp')
  await expect(previewId).toHaveText('TK-3')
  // ↩ 打开详情并关闭浮层
  await input().press('Enter')
  await expect(palette()).toHaveCount(0)
  await expect(app.window.locator('[data-testid="detail-drawer"]')).toContainText('任务三')
  await app.window.keyboard.press('Escape')
})

test('中文与拼音首字母都能找到标题', async () => {
  await pressCmdP()
  await input().fill('后台运行')
  await expect(rows().first()).toHaveAttribute('data-key', 'TK-1:detail')
  // 正文命中：结果行带高亮片段
  await input().fill('的正文')
  await expect(rows().first().locator('.search-row-snippet mark').first()).toHaveText('的正文')
  await input().fill('qjss')
  await expect(rows().first()).toHaveAttribute('data-key', 'TK-2:detail')
  await expect(app.window.locator('[data-testid="search-preview"]')).toContainText('全局搜索浮层')
  await app.window.screenshot({ path: screenshotPath('98-search-pinyin') })
  await input().press('Escape')
})

test('w1：↩ 打开终端，⇧↩ 打开设置', async () => {
  await pressCmdP()
  await input().fill('w1')
  await expect(rows().nth(0)).toHaveAttribute('data-key', 'W-1:terminal')
  await expect(rows().nth(1)).toHaveAttribute('data-key', 'W-1:detail')
  await input().press('Enter')
  await expect(palette()).toHaveCount(0)
  const row = app.window.locator('.session-row').filter({ has: app.window.locator('[data-role="worker-1"]') })
  await expect(row).toHaveClass(/active/)

  await pressCmdP()
  await input().fill('w1')
  await expect(rows().nth(0)).toHaveAttribute('data-key', 'W-1:terminal')
  await input().press('Shift+Enter')
  await expect(palette()).toHaveCount(0)
  await expect(app.window.locator('[data-testid="detail-drawer"] [data-testid="worker-ref"]')).toHaveText('W-1')
  await app.window.keyboard.press('Escape')
})

test('空输入显示最近访问（最近打开的在前）', async () => {
  await pressCmdP()
  await expect(palette()).toContainText('最近访问')
  // 最近：W-1（终端与设置算同一对象）、TK-3
  await expect(rows().nth(0)).toHaveAttribute('data-key', 'W-1:terminal')
  await expect(rows().nth(2)).toHaveAttribute('data-key', 'TK-3:detail')
  await app.window.screenshot({ path: screenshotPath('99-search-recent') })
  await input().press('Escape')
})

test('「已完成」组头的 🔍 打开浮层并预选「任务」页签', async () => {
  await app.window.locator('[data-testid="done-search"]').click()
  await expect(palette()).toBeVisible()
  await expect(app.window.locator('[data-testid="search-tab-task"]')).toHaveAttribute('aria-selected', 'true')
  await input().press('Escape')
  await expect(palette()).toHaveCount(0)
})

test('搜设置并定位、搜操作并执行', async () => {
  const flashed = app.window.locator('.settings-flash')
  const pick = async (query: string, title: string): Promise<void> => {
    await pressCmdP()
    await input().fill(query)
    await expect(rows().first()).toContainText(title)
    await input().press('Enter')
    await expect(palette()).toBeHidden()
  }

  await pick('命令行工具', '命令行工具与外部消息来源')
  await expect(app.window.locator('[data-setting-id="external"].settings-flash')).toBeVisible()
  await pick('上下文', '模型')
  await expect(flashed.first()).toBeVisible()
  await pick('发布分支', '发布分支')
  await expect(app.window.locator('.project-settings [data-setting-id="releaseBranch"].settings-flash')).toBeVisible()
  await app.window.screenshot({ path: screenshotPath('637-search-setting') })
  await pick('memory', '附加提示词')
  await expect(app.window.locator('.project-settings [data-setting-id="extraPrompts"].settings-flash')).toBeVisible()
  await pick('协调者', '协调者')
  await expect(app.window.locator('[data-setting-id="coordinator"].settings-flash')).toBeVisible()

  await pressCmdP()
  await input().fill('删除项目')
  await expect(app.window.locator('[data-testid="search-row"][data-key="操作:detail"]')).toHaveCount(0)
  await input().fill('tzxm')
  await expect(rows().first()).toContainText('停止项目')
  await app.window.screenshot({ path: screenshotPath('637-search-command') })
  const closed = app.window.waitForEvent('close')
  await input().press('Enter')
  await closed
})
