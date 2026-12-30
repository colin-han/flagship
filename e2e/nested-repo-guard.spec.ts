import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, waitForBoardReady, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** TK-665：删除项目前列出子仓库里会丢的改动，逐项确认后才能删。 */

let app: AppInstance

test.beforeEach(async () => {
  app = await launchApp()
})
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
  await closeApp(app)
})

test('删除项目：子仓库有未提交改动时逐项确认后才能删', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Nested', repoPath: app.env.repoPath })
  await waitForBoardReady(page)

  const roster = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: app.env.repoPath, encoding: 'utf8' })
  const worktree = roster.split('\n').find((l) => l.startsWith('worktree ') && l.includes('worker-1'))?.slice('worktree '.length)
  expect(worktree).toBeTruthy()
  // 子仓库通常是被忽略的：worktree 本身看起来干净
  await appendFile(join(app.env.repoPath, '.git', 'info', 'exclude'), 'libs/\n')
  const sub = join(worktree as string, 'libs', 'sub')
  await mkdir(sub, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: sub })
  await writeFile(join(sub, 'notes.txt'), '还没提交\n')

  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByTestId('project-delete').click()
  const dialog = page.getByTestId('delete-project-dialog')
  await dialog.getByLabel('删除各 agent 的 worktree').check()
  await dialog.getByTestId('delete-project-name').fill('Nested')
  const risks = dialog.getByTestId('nested-risks')
  await expect(risks).toContainText('未提交的改动 1 个文件')
  await expect(dialog.getByTestId('delete-project-confirm')).toBeDisabled()
  await page.screenshot({ path: screenshotPath('nested-repo-guard') })
  await risks.getByRole('checkbox').check()
  await dialog.getByTestId('delete-project-confirm').click()
  await expect(page.getByTestId('delete-project-result')).toBeVisible()
  expect(existsSync(sub)).toBe(false)
})
