import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, ensureManualNewProjectForm, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 仓库路径支持 ~、环境变量和转义（TK-595）。临时 HOME 是测试根目录下的 home，仓库是同级的 repo。 */

let app: AppInstance

const storedRepoPath = async (slug: string): Promise<string> => {
  const config = join(app.env.dataDir, 'projects', slug, 'project.json')
  await expect.poll(() => existsSync(config), { timeout: 60_000 }).toBe(true)
  return (JSON.parse(readFileSync(config, 'utf8')) as { repoPath: string }).repoPath
}

test.beforeEach(async () => {
  app = await launchApp({ beforeLaunch: async (env) => void (env.launchEnv.E2E_ROOT = env.root) })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterEach(async () => {
  await closeApp(app)
})

test('建项目助手用 ~ 写法开始，预览区手填的目录同样解析', async () => {
  const page = app.window
  const repo = app.env.repoPath
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await page.getByTestId('setup-repo-input').fill('~/../repo')
  await expect(page.getByTestId('setup-repo-resolved')).toContainText(repo)
  await page.getByTestId('setup-start').click()
  await expect(page.getByTestId('setup-repo')).toHaveText(repo, { timeout: 60_000 })

  const root = page.getByTestId('setup-worktree-root')
  await page.getByTestId('setup-advanced').locator('summary').first().click()
  await root.fill('$NOPE_DIR/wt')
  await expect(page.getByTestId('setup-worktree-root-resolved')).toContainText('NOPE_DIR')
  await root.blur()
  await expect(root).toHaveValue('$NOPE_DIR/wt')
  await root.fill('$E2E_ROOT/wt2')
  await root.blur()
  await expect(root).toHaveValue(join(app.env.root, 'wt2'))

  // 名称与分支由测试用的假助手拟好
  await expect(page.getByTestId('setup-name')).toHaveValue('Chat Demo', { timeout: 30_000 })
  const create = page.getByTestId('setup-create')
  await expect(create).toBeEnabled({ timeout: 30_000 })
  await create.click()
  expect(await storedRepoPath('chat-demo')).toBe(repo)
})

test('助手与手动表单都能用变量和 ~ 写路径，项目里存绝对路径', async () => {
  const page = app.window
  const repo = app.env.repoPath
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  const input = page.getByTestId('setup-repo-input')
  const hint = page.getByTestId('setup-repo-resolved')
  await input.fill('$NOPE_DIR/repo')
  await expect(hint).toHaveText('环境变量 NOPE_DIR 未定义或为空')
  await expect(page.getByTestId('setup-start')).toBeDisabled()
  await page.screenshot({ path: screenshotPath('595-undefined'), animations: 'disabled' })
  await input.fill('$E2E_ROOT/repo')
  await expect(hint).toContainText(repo)
  await page.screenshot({ path: screenshotPath('595-resolved'), animations: 'disabled' })

  // 切到手动表单：原文带过去
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  const field = form.getByTestId('new-project-repo')
  await expect(field).toHaveValue('$E2E_ROOT/repo')
  await expect(form.getByTestId('new-project-repo-resolved')).toContainText(repo)
  await field.fill('~/../repo')
  await expect(form.getByTestId('new-project-repo-resolved')).toContainText(repo)
  await form.getByPlaceholder('例如 Flagship').fill('Tau')
  const submit = form.getByRole('button', { name: '创建项目' })
  await expect(submit).toBeEnabled({ timeout: 30_000 })
  await submit.click()

  expect(await storedRepoPath('tau')).toBe(repo)

  // 默认打开的「合并检查」还没配置好（TK-723）：设置页写明任务先不能合并
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const settings = page.locator('form.project-settings')
  await settings.getByTestId('project-nav-merge').click()
  await expect(settings.getByTestId('check-gate')).toContainText('不能合并')
  await expect(settings.getByTestId('check-merge')).toHaveAttribute('data-stage', 'configuring')
  await page.screenshot({ path: screenshotPath('723-new-project-gate') })
})
