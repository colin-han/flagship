import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 项目设置保存到 git 仓库（D-6 / TK-22）：设置页「仓库中的设置」分区——状态行、保存到仓库、从仓库读取。 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Olive', repoPath: app.env.repoPath })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const git = (args: string[]): string => execFileSync('git', args, { cwd: app.env.repoPath, encoding: 'utf8' }).trim()

/** 打开项目设置并进入「仓库中的设置」分区。 */
async function openRepoSection(page: Page): Promise<'missing' | 'saved'> {
  const settingsOpen = await page.locator('form.project-settings').isVisible().catch(() => false)
  if (!settingsOpen) {
    await page.getByRole('button', { name: '项目菜单' }).click()
    await page.getByText('项目设置', { exact: true }).click()
  }
  const form = page.locator('form.project-settings')
  await form.locator('[data-testid="project-nav-repo"]').click()
  const status = form.getByTestId('repo-settings-status')
  await expect(status).toBeVisible()
  await expect(status).not.toContainText('读取中')
  const saved = (await status.textContent())?.includes('一致') ?? false
  return saved ? 'saved' : 'missing'
}

test('仓库里还没有设置文件 → 保存到仓库真实提交单文件 → 状态行变为一致', async () => {
  const page = app.window
  const initial = await openRepoSection(page)
  expect(initial).toBe('missing')
  const form = page.locator('form.project-settings')
  await page.screenshot({ path: screenshotPath('110-project-settings-repo-missing') })

  // 保存到仓库：真实提交，git log -1 --stat 只含这一个文件
  await form.getByTestId('repo-settings-save').click()
  await expect(form.getByTestId('repo-settings-save-result')).toContainText('已保存到仓库，提交')
  const log = git(['log', '-1', '--stat', '--format=%s'])
  expect(log.split('\n')[0]).toBe('chore(flagship): 更新项目设置（main）')
  expect(log).toContain('.flagship/settings-main.json')
  expect(log).not.toContain('README')
  // 状态行随刷新变为一致
  await expect(form.getByTestId('repo-settings-status')).toContainText('与本地一致')
  await page.screenshot({ path: screenshotPath('111-project-settings-repo-saved') })

  // 再点一次：与仓库一致，无需保存（不产生新提交）
  const before = git(['rev-parse', 'HEAD'])
  await form.getByTestId('repo-settings-save').click()
  await expect(form.getByTestId('repo-settings-save-result')).toContainText('与仓库一致，无需保存')
  expect(git(['rev-parse', 'HEAD'])).toBe(before)
})

test('仓库里的文件被别人改过 → 状态行显示差异 → 从仓库读取确认后本地设置更新', async () => {
  const page = app.window
  // 前一个测试已保存过；这里再确认一次基线
  await openRepoSection(page)
  const form = page.locator('form.project-settings')

  // 别人改了仓库文件（改名称与主题色）
  const file = join(app.env.repoPath, '.flagship', 'settings-main.json')
  const raw = JSON.parse(await readFile(file, 'utf8')) as { settings: Record<string, unknown>; savedAt: string; version: number }
  raw.settings.name = '仓库名'
  raw.settings.themeColor = '#abcdef'
  await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
  git(['add', '.flagship/settings-main.json'])
  git(['commit', '-m', 'chore(flagship): 更新项目设置（main）'])

  // 重新进入分区（组件重新读取）
  await form.locator('[data-testid="project-nav-basic"]').click()
  await openRepoSection(page)
  await expect(form.getByTestId('repo-settings-status')).toContainText('2 处差异')
  const diff = form.getByTestId('repo-settings-diff')
  await expect(diff).toContainText('名称')
  await expect(diff).toContainText('主题色')
  await expect(diff).toContainText('#abcdef')
  await page.screenshot({ path: screenshotPath('112-project-settings-repo-diff') })

  // 从仓库读取：确认框列出会被覆盖的字段；确认后本地设置更新
  await form.getByTestId('repo-settings-apply').click()
  const confirm = form.getByTestId('repo-settings-confirm')
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText('只覆盖可移植设置，本机路径不变')
  await page.screenshot({ path: screenshotPath('113-project-settings-repo-confirm') })
  await confirm.getByTestId('repo-settings-confirm-apply').click()
  await expect(confirm).not.toBeVisible()
  // 表单各设置项随之刷新（基本信息里的名称变为仓库值）
  await form.locator('[data-testid="project-nav-basic"]').click()
  await expect(form.getByLabel('名称')).toHaveValue('仓库名')
  // 状态行回到一致
  await openRepoSection(page)
  await expect(form.getByTestId('repo-settings-status')).toContainText('与本地一致')
  await page.screenshot({ path: screenshotPath('114-project-settings-repo-applied') })
})
