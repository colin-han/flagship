import { expect, test, type Locator } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, fillNewProjectInWindow, launchApp, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目表单精简（TK-455 / 新人引导 T4，D-94）：外层只有名称、仓库路径、主工作分支、目标；
 * 标识、发布分支、模型 Profile、图标、worktree 相关与合并前检查收进「高级选项」（默认折叠）。
 * 同一仓库可以用不同的主工作分支各建一个项目（D-94 用户补充：这是常规用法）。
 */

let app: AppInstance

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

test('新建项目表单默认只显示名称、仓库路径、主工作分支、目标，高级选项默认折叠', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  // 按字段的精确标签定位（标签文字可能出现在别的字段的提示里，如「由名称自动生成」）
  const field = (label: string): Locator => form.locator(`label:has(> span:text-is("${label}"))`)
  await expect(field('名称').locator('input')).toBeVisible()
  await expect(field('仓库路径').locator('input').first()).toBeVisible()
  await expect(field('主工作分支').locator('input')).toBeVisible()
  await expect(form.locator('[data-testid="new-project-goal"]')).toBeVisible()

  const advanced = form.getByTestId('new-project-advanced')
  await expect(advanced.locator('summary').first()).toBeVisible()
  await expect(advanced).not.toHaveAttribute('open', '')
  // 折叠时标识、发布分支、模型 Profile、Worktree 根目录都看不见
  await expect(form.locator('label', { hasText: '标识（slug）' })).toBeHidden()
  await expect(form.locator('label', { hasText: '发布分支' })).toBeHidden()
  await expect(form.locator('[data-testid="new-project-model-profile"]')).toBeHidden()
  await expect(form.locator('label', { hasText: 'Worktree 根目录' })).toBeHidden()
  await page.screenshot({ path: screenshotPath('97-new-project-simplified') })
})

test('高级区有字段报错时自动展开：名称无法生成标识（slug）时展开并显示报错', async () => {
  const page = app.window
  // 上一个用例打开的表单还在就复用，否则从空态页打开
  const form = page.locator('form.new-project')
  if (!(await form.isVisible().catch(() => false))) {
    await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
    await ensureManualNewProjectForm(page)
  }
  const advanced = form.getByTestId('new-project-advanced')
  await expect(advanced).not.toHaveAttribute('open', '')
  // 纯中文名称无法自动生成 slug：高级区应自动展开并提示手动填写
  await form.locator('input[placeholder="例如 Flagship"]').fill('测试')
  await expect(advanced).toHaveAttribute('open', '')
  await expect(form.getByText('名称无法自动生成标识')).toBeVisible()
  // 名称改成能生成标识的英文后，报错消失，高级区保持展开
  await form.locator('input[placeholder="例如 Flagship"]').fill('Ceshi')
  await expect(form.getByText('名称无法自动生成标识')).toHaveCount(0)
  await expect(advanced).toHaveAttribute('open', '')
})

test('同一仓库用不同的主工作分支各建一个项目', async () => {
  // 测试仓库默认只有 main；另开一个分支给第二个项目用
  execFileSync('git', ['branch', 'feature-x'], { cwd: app.env.repoPath, stdio: 'ignore' })

  // 第一个项目：主工作分支用默认的 main（上一个用例打开的表单还在就直接用，否则从空态页打开）
  const mainForm = app.window.locator('form.new-project')
  if (!(await mainForm.isVisible().catch(() => false))) {
    await app.window.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  }
  await fillNewProjectInWindow(app.window, { name: 'Tau', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Tau')

  // 第二个项目：「＋ 新项目」在新窗口打开表单（TK-299），主工作分支改为 feature-x
  const formOpened = app.electronApp.waitForEvent('window')
  await app.window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const form = await formOpened
  await form.waitForLoadState('domcontentloaded')
  await ensureManualNewProjectForm(form)
  await form.locator('label', { hasText: '主工作分支' }).locator('input').fill('feature-x')
  await fillNewProjectInWindow(form, { name: 'Upsilon', repoPath: app.env.repoPath })

  const read = (slug: string): { mainBranch: string } =>
    JSON.parse(readFileSync(join(app.env.dataDir, 'projects', slug, 'project.json'), 'utf8')) as { mainBranch: string }
  expect(read('tau').mainBranch).toBe('main')
  expect(read('upsilon').mainBranch).toBe('feature-x')
})
