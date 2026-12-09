import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, openNewProjectAdvanced, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目表单的默认 worktree 根目录（TK-359）：按项目标识落在 `~/.flagship/worktrees/<slug>`（HOME 为临时目录），
 * 改动标识时默认值跟随；手动改过 worktree 根目录后不再跟随。
 */

let app: AppInstance
/** e2e 跑的是 dev 版，默认目录为 worktrees-dev。 */
const rootOf = (slug: string): string => join(app.env.home, '.flagship', 'worktrees-dev', slug)

// Playwright 要求第一个参数必须是对象解构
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

test('新建项目表单的 worktree 根目录默认为 ~/.flagship/worktrees/<slug>，并随标识变化', async () => {
  const page = app.window
  const emptyStateBtn = page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' })
  if (await emptyStateBtn.isVisible().catch(() => false)) {
    await emptyStateBtn.click()
  } else {
    await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  }
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  await openNewProjectAdvanced(form)
  const slug = form.locator('label', { hasText: '标识（slug）' }).locator('input')
  const root = form.locator('label', { hasText: 'Worktree 根目录' }).locator('input')

  await form.locator('input[placeholder="例如 Flagship"]').fill('Root Demo')
  await expect(slug).toHaveValue('root-demo')
  await expect(root).toHaveValue(rootOf('root-demo'))

  // 标识默认只读，点「修改」才能编辑（新人引导 T4）
  await expect(slug).toHaveAttribute('readonly', '')
  await form.locator('label', { hasText: '标识（slug）' }).getByRole('button', { name: '修改' }).click()
  await expect(slug).not.toHaveAttribute('readonly', '')
  await slug.fill('root-two')
  await expect(root).toHaveValue(rootOf('root-two'))

  await page.screenshot({ path: screenshotPath('162-worktree-root-default') })

  // 手动改过之后不再跟随标识
  await root.fill(join(app.env.home, 'custom-root'))
  await slug.fill('root-three')
  await expect(root).toHaveValue(join(app.env.home, 'custom-root'))
})
