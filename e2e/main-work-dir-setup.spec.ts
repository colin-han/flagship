import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 主工作目录的 worktree 初始化（TK-607）：项目设置里显示状态与失败原因，可手动重新运行。 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // 仓库目录切到别的分支：主工作分支的主工作目录是单独的 worktree
  execFileSync('git', ['checkout', '-q', '-b', 'scratch'], { cwd: app.env.repoPath })
  await createProjectViaUi(app.window, { name: 'Olive', repoPath: app.env.repoPath })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('配置命令后手动运行：失败显示原因与日志，改好命令后重跑成功', async () => {
  const page = app.window
  const open = async (): Promise<void> => {
    await page.getByRole('button', { name: '项目菜单' }).click()
    await page.getByText('项目设置', { exact: true }).click()
    await page.locator('[data-testid="project-nav-worktree"]').click()
  }
  const form = page.locator('form.project-settings')
  const command = form.getByPlaceholder('例如 ./scripts/bootstrap.sh')
  const save = async (value: string): Promise<void> => {
    await command.fill(value)
    await form.getByRole('button', { name: '保存', exact: true }).click()
    if (!(await form.isVisible().catch(() => false))) await open()
  }
  await open()
  const state = page.getByTestId('main-work-dir-setup-state')
  await expect(state).toHaveText('未配置命令')

  await save('echo "integration=$FLAGSHIP_MAIN_WORK_DIR"; echo "branch already checked out"; exit 3')
  await expect(state).toHaveText('未初始化')
  const row = page.getByTestId('main-work-dir-setup')
  await row.getByRole('button', { name: '重新运行' }).click()
  await expect(state).toHaveText('失败', { timeout: 30_000 })
  await expect(row).toContainText('退出码 3')
  await expect(row.locator('pre')).toContainText('integration=1')
  await expect(row.locator('pre')).toContainText('branch already checked out')
  await row.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('607-main-work-dir-setup-failed') })

  await save('echo ok')
  await row.getByRole('button', { name: '重新运行' }).click()
  await expect(state).toHaveText('成功', { timeout: 30_000 })
  await expect(row.locator('pre')).toHaveCount(0)
  await row.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('607-main-work-dir-setup-ok') })
})
