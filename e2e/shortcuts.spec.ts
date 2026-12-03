import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 快捷键流程（TK-187）：⌘/ 列表、⌘E、⌘数字、⌥⌘数字、修饰键提示（不挤动布局）。
 * ⌥⌘数字 需要左栏有 Monitor / scheduler：启动前给项目播种一个计划任务（scheduler markdown 文档）。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // ⌥⌘1 的目标：播种一个计划任务（enabled，触发时间设在很远的周日凌晨，测试期间不会真的触发）
  const projectDir = join(app.env.dataDir, 'projects', 'gamma')
  mkdirSync(join(projectDir, 'schedulers'), { recursive: true })
  writeFileSync(
    join(projectDir, 'schedulers', 'S-1-weekly-report.md'),
    [
      '---',
      'id: "S-1"',
      'name: "weekly-report"',
      'title: "每周报告"',
      'enabled: true',
      'createdBy: "e2e"',
      'createdAt: "2026-01-01T00:00:00.000Z"',
      'updatedAt: "2026-01-01T00:00:00.000Z"',
      'cron: "0 4 * * 0"',
      'task:',
      '  title: "生成每周报告"',
      '  priority: "P2"',
      'skipIfOpen: true',
      '---',
      '',
      '生成上周的进展报告。',
      '',
      '## 运行记录',
      ''
    ].join('\n')
  )
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Gamma', async () => {
  await createProjectViaUi(app.window, { name: 'Gamma', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Gamma')
})

test('⌘/ 打开与关闭快捷键列表', async () => {
  const { window, electronApp } = app
  // 说明：⌘/ 由主进程 before-input-event 拦截（TK-173/174），而 Playwright 的合成按键不触发
  // before-input-event 与原生菜单 accelerator，所以在主进程直接发同一条推送通道验证弹层本身。
  const toggle = 'flagship:push:toggleShortcuts'
  await electronApp.evaluate(({ BrowserWindow }, channel) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel)
  }, toggle)
  await expect(window.locator('[data-testid="shortcuts-dialog"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('10-shortcuts-dialog') })
  await electronApp.evaluate(({ BrowserWindow }, channel) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel)
  }, toggle)
  await expect(window.locator('[data-testid="shortcuts-dialog"]')).toHaveCount(0)
})

test('⌘. 打开 / 关闭当前项目的设置，快捷键列表里有这一项（TK-392）', async () => {
  const { window, electronApp } = app
  // ⌘. 由主进程 before-input-event 拦截，Playwright 合成按键不触发：直接发同一条推送通道验证渲染端行为
  const toggle = (channel: string): Promise<void> => electronApp.evaluate(({ BrowserWindow }, ch) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send(ch)), channel)
  const form = window.locator('form.project-settings')
  await toggle('flagship:push:toggleProjectSettings')
  await expect(form).toBeVisible()
  await window.screenshot({ path: screenshotPath('13-project-settings-shortcut') })
  await toggle('flagship:push:toggleProjectSettings') // 再按一次关闭
  await expect(form).toHaveCount(0)
  await toggle('flagship:push:toggleShortcuts')
  const dialog = window.locator('[data-testid="shortcuts-dialog"]')
  await expect(dialog).toContainText('⌘.')
  await expect(dialog).toContainText('打开 / 关闭当前项目的设置')
  await window.screenshot({ path: screenshotPath('14-shortcuts-project-settings') })
  await toggle('flagship:push:toggleShortcuts')
  await expect(dialog).toHaveCount(0)
})

test('⌘E 聚焦主入口（先打开别的详情再按）', async () => {
  const { window } = app
  // 先打开 D-1 讨论详情
  await window.locator('.discussion-item').first().click()
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()
  // ⌘E：回到主入口并聚焦输入框
  await window.keyboard.press('Meta+e')
  await expect(window.locator('[data-testid="detail-drawer"]')).toHaveCount(0)
  const focused = await window.evaluate(() => (document.activeElement instanceof HTMLTextAreaElement ? 'textarea' : String(document.activeElement?.tagName ?? 'none')))
  expect(focused).toBe('textarea')
})

test('⌘1 打开第 1 个讨论详情并聚焦回复框', async () => {
  const { window } = app
  await window.keyboard.press('Meta+1')
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()
  const focused = await window.evaluate(() => (document.activeElement instanceof HTMLTextAreaElement ? 'textarea' : String(document.activeElement?.tagName ?? 'none')))
  expect(focused).toBe('textarea')
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="detail-drawer"]')).toHaveCount(0)
})

test('⌥⌘1 打开左栏第 1 个 scheduler 详情', async () => {
  const { window } = app
  await window.keyboard.press('Alt+Meta+1')
  await expect(window.locator('[data-testid="scheduler-detail"]')).toBeVisible({ timeout: 15_000 })
  await window.screenshot({ path: screenshotPath('11-aux-shortcut-scheduler') })
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="scheduler-detail"]')).toHaveCount(0)
})

test('按住修饰键显示快捷键提示，且不挤动布局', async () => {
  const { window } = app
  const ta = window.locator('.composer textarea')
  const before = await ta.boundingBox()
  expect(before).not.toBeNull()
  await window.keyboard.down('Meta')
  // 提示出现（kbd-hint 元素可见）
  await expect(window.locator('[data-testid="kbd-hint"]').first()).toBeVisible()
  const during = await ta.boundingBox()
  expect(during).not.toBeNull()
  // 提示不得挤动主入口输入框的布局
  expect(during?.y).toBeCloseTo((before as { y: number }).y, 0)
  expect(during?.height).toBeCloseTo((before as { height: number }).height, 0)
  await window.screenshot({ path: screenshotPath('12-modifier-hints') })
  await window.keyboard.up('Meta')
  // 提示用 opacity 控制显隐（不挤动布局）：以 show class 为准断言
  await expect(window.locator('[data-testid="kbd-hint"]').first()).not.toHaveClass(/show/, { timeout: 15_000 })
})

test('scheduler 行右键菜单（打开 / 运行 / 危险 三组）与设置分区（TK-282）', async () => {
  const { window } = app
  const row = window.locator('.scheduler-row').first()
  await expect(row).toBeVisible({ timeout: 15_000 })
  // 左栏可滚动（默认 5 个 worker 之外再多一行时，计划任务行会压在页脚下）：先滚到底并等滚动事件派发完，
  // 否则 Playwright 为了点击而做的自动滚动会在菜单打开后触发 scroll，PopMenu 随即关闭。
  await window.locator('.sidebar-list').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await window.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await row.click({ button: 'right' })
  const menu = window.locator('[data-testid="pop-menu"]')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '设置…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '立即运行' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '停用' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '归档…' })).toHaveClass(/danger/)
  await window.screenshot({ path: screenshotPath('13-scheduler-menu') })
  // ⋯ 按钮打开同一套菜单（右键与 ⋯ 结构一致）
  await window.keyboard.press('Escape')
  await row.getByRole('button', { name: 'weekly-report 的操作菜单' }).click()
  await expect(menu.getByRole('menuitem', { name: '立即运行' })).toBeVisible()
  await window.keyboard.press('Escape')
  // 设置…：抽屉内顶部分区标签切换
  await row.click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '设置…' }).click()
  const detail = window.locator('[data-testid="scheduler-detail"]')
  await expect(detail).toBeVisible()
  for (const name of ['概览', '触发规则', '任务模板', '运行记录', '危险操作']) {
    await expect(detail.getByRole('tab', { name })).toBeVisible()
  }
  await window.screenshot({ path: screenshotPath('14-scheduler-settings-tabs') })
  // 触发规则可编辑：改 cron 保存后下次触发刷新（D-52 q3）
  await detail.getByRole('tab', { name: '触发规则' }).click()
  await detail.locator('input.mono').fill('0 5 * * 0')
  await detail.getByRole('button', { name: '保存触发规则' }).click()
  await expect(detail).toContainText('已保存，下次触发')
  await window.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
})
