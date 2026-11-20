import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 跨项目总览（TK-211）：⇧⌘O 打开；按项目列出等你回答 / 执行中 / 异常；点击条目跳到详情；看板变化后自动更新（推送，不轮询）。
 */

let app: AppInstance
const projectDir = (): string => join(app.env.dataDir, 'projects', 'kappa')

const discussion = (id: string, title: string): string =>
  ['---', `id: ${id}`, `title: ${title}`, 'status: needs-user', 'createdBy: e2e', 'subscribers: []', 'linkedDocs: []', 'createdAt: 2026-01-01T00:00:00.000Z', 'updatedAt: 2026-01-01T00:00:00.000Z', '---', '## 问题陈述', '', 'e2e 播种。', '', '## 讨论记录', ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  // 讨论在项目创建后再播种（创建项目会建 D-1）；任务可以提前播种
  mkdirSync(join(projectDir(), 'tasks'), { recursive: true })
  // review 状态：不会被派单引擎碰；updatedAt 很早 → 同时算停滞
  writeFileSync(
    join(projectDir(), 'tasks', 'TK-1-seed.md'),
    ['---', 'id: "TK-1"', 'title: "总览播种任务"', 'status: "review"', 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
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

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

/** 新写的看板文件不会自己产生事件：建一个阶段触发项目事件 → 主进程推送 overviewChanged。 */
const poke = async (title: string): Promise<void> => {
  await app.window.evaluate((t) => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: t }), title)
}

test('⇧⌘O 打开总览：列出等你回答、执行中与停滞任务', async () => {
  const page = app.window
  writeFileSync(join(projectDir(), 'discussions', 'D-9-seed.md'), discussion('D-9', '总览播种问题'))
  await poke('触发刷新一')
  await page.keyboard.press('Meta+Shift+KeyO')
  const block = page.locator('[data-testid="overview-project-kappa"]')
  await expect(block).toBeVisible()
  await expect(block).toContainText('运行中')
  await expect(block.locator('.overview-group.tone-attention')).toContainText('总览播种问题')
  await expect(block.locator('.overview-group', { hasText: '执行中' })).toContainText('总览播种任务')
  await expect(block.locator('.overview-group.tone-warn')).toContainText('停滞')
  await page.screenshot({ path: screenshotPath('50-overview'), fullPage: true })
})

test('看板变化后总览自动更新（推送）', async () => {
  const page = app.window
  writeFileSync(join(projectDir(), 'discussions', 'D-30-later.md'), discussion('D-30', '后来出现的问题'))
  await poke('触发刷新二')
  await expect(page.locator('[data-testid="overview-project-kappa"] .overview-group.tone-attention')).toContainText('后来出现的问题')
})

test('点击条目跳到详情并关闭总览；左栏"总览"按钮可再次打开', async () => {
  const page = app.window
  await page.locator('[data-testid="overview-project-kappa"] .overview-row', { hasText: '总览播种问题' }).click()
  await expect(page.locator('[data-testid="overview"]')).toHaveCount(0)
  const drawer = page.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText('总览播种问题')
  await page.screenshot({ path: screenshotPath('51-overview-jump'), fullPage: true })
  await page.keyboard.press('Escape')
  await page.locator('[data-testid="open-overview"]').click()
  await expect(page.locator('[data-testid="overview"]')).toBeVisible()
  await page.keyboard.press('Meta+Shift+KeyO')
  await expect(page.locator('[data-testid="overview"]')).toHaveCount(0)
})
