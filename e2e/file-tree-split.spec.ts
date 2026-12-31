import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { gitSync } from './helpers/git'
import { screenshotPath } from './helpers/env'

/**
 * 文件页在「仓库目录与主工作目录不是同一个目录」的项目里（本机看板 TK-47）：
 * 仓库目录检出的是仓库默认分支 main，主工作分支 feature/x 检出在另一个 worktree（主工作目录）——文件树、预览都只看主工作目录；
 * 主工作目录还没创建时给出明确提示，创建后重试即恢复。
 * 第二条（本机看板 TK-48）：项目设置的「保存到仓库」提交在主工作分支上，图标只在主工作目录里找，仓库目录不被碰。
 */

let app: AppInstance

/**
 * 等项目的团队启动结束。创建项目后界面先就绪，各会话在后台逐个启动（开头有约 3 秒的在线会话确认，这时它们都还是 offline）；
 * 工作目录是主工作目录的会话（triage / task-manager，本机看板 TK-49）启动时会确保目录存在，缺了就 git worktree add 建回来。
 * 用例在那之前移除主工作目录，就会和 app 的重建抢同一个目录（全量测试 #17 的失败，本机看板 TK-66）：用例侧的 add 可能报
 * already exists 或 update_ref 失败，两个 add 也可能都失败、把目录留在「建了一半、没登记」的状态。所以等到没有会话处于
 * offline（还没轮到启动）或 starting（正在启动）再移除。
 */
async function waitTeamStarted(window: Page): Promise<void> {
  const unsettled = (): Promise<number> =>
    window.evaluate(() =>
      (globalThis as unknown as { flagship: { getSessions(): Promise<Array<{ status: string }>> } }).flagship
        .getSessions()
        .then((sessions) => sessions.filter((s) => s.status === 'offline' || s.status === 'starting').length)
    )
  await expect.poll(unsettled, { timeout: 60_000 }).toBe(0)
}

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

test('文件页：主工作分支检出在别的 worktree 时只看主工作目录；主工作目录尚未创建时有明确提示', async () => {
  const { window } = app
  const repoPath = app.env.repoPath
  const git = async (args: string[], cwd = repoPath): Promise<string> => gitSync(cwd, args)
  // 主工作分支 feature/x：先只有一个分支（没有检出），项目建好后主工作目录还不存在
  await git(['branch', 'feature/x'])
  await createProjectViaUi(window, { name: 'split', repoPath, mainBranch: 'feature/x' })
  await expect(window.getByTestId('project-switch')).toContainText('split', { timeout: 30_000 })
  const worktreeRoot: string = await window.evaluate(() => (globalThis as unknown as { flagship: { defaultWorktreeRoot(slug: string): string } }).flagship.defaultWorktreeRoot('split'))
  const integration = join(worktreeRoot, 'integration')

  // 文件页只看主工作目录：TK-49 起 triage / task-manager 的工作目录是主工作目录，创建项目时 app 就把它建出来（从主工作分支检出）
  await window.getByTestId('panel-tab-files').click()
  const tree = window.getByTestId('file-tree')
  await expect(tree).toBeVisible({ timeout: 30_000 })
  await expect(window.getByTestId('file-tree-location-branch')).toHaveText('主工作分支 feature/x')

  // 制造「主工作目录尚未创建」：移除主工作目录 worktree，文件树不报路径错误，直接说明原因；顶部的小字也标出「尚未创建」。
  // 先等团队启动结束：否则还在启动的主工作目录会话会把刚移除的目录建回来，和下面的 remove / add 抢同一个目录（见 waitTeamStarted）
  await waitTeamStarted(window)
  await git(['worktree', 'remove', '--force', integration])
  await window.getByTestId('file-tree-refresh').click()
  await expect(window.getByTestId('file-tree-error')).toContainText('主工作目录尚未创建', { timeout: 30_000 })
  await expect(window.getByTestId('file-tree-location-branch')).toContainText('主工作分支 feature/x · 主工作目录尚未创建')
  await window.screenshot({ path: screenshotPath('file-tree-split-missing') })

  // 重新检出主工作分支：feature/x 上有 v6/a.md，README.md 的内容与 main 上不同；main 上另有 only-main.txt
  // 兜底：上面已经等团队启动结束，正常不会再有 app 侧的并发重建；万一目录仍被重建（比如某个会话此时重启，
  // doStart → ensureWorktree），add 会报 already exists / update_ref 失败——app 重建的正是 feature/x 的检出，确认分支后继续。
  try {
    await git(['worktree', 'add', '-q', integration, 'feature/x'])
  } catch {
    await expect
      .poll(async () => git(['branch', '--show-current'], integration).catch(() => ''), { timeout: 30_000 })
      .toBe('feature/x')
  }
  mkdirSync(join(integration, 'v6'), { recursive: true })
  writeFileSync(join(integration, 'v6', 'a.md'), '# v6\n\n只在主工作分支上\n')
  writeFileSync(join(integration, 'README.md'), '# e2e 测试仓库\n\n主工作分支 feature/x 上的版本\n')
  writeFileSync(join(repoPath, 'only-main.txt'), 'only on main\n')
  await window.getByTestId('file-tree-refresh').click()

  await expect(tree).toBeVisible({ timeout: 30_000 })
  await expect(window.locator('[data-path="v6"]')).toBeVisible()
  // 一级目录默认展开：v6/a.md 直接可见
  await expect(tree.locator('[data-path="only-main.txt"]')).toHaveCount(0)
  await expect(window.getByTestId('file-tree-location-branch')).toHaveText('主工作分支 feature/x')
  // 目录是主进程解析的真实路径（macOS 上 /tmp 是 /private/tmp 的符号链接），悬停提示里是同一个路径，
  // 并注明项目的仓库目录（两者不同：文件页不浏览它）
  const [realIntegration, realRepo] = await Promise.all([realpath(integration), realpath(repoPath)])
  await expect(window.locator('.file-tree-location-dir')).toHaveText(realIntegration)
  await expect(window.getByTestId('file-tree-location')).toHaveAttribute('title', `主工作分支 feature/x\n${realIntegration}\n（项目的仓库目录是 ${realRepo}，文件页不浏览它）`)
  // 点开 v6/a.md（md：渲染显示）：读到的是 feature/x 上的内容
  await window.locator('[data-path="v6/a.md"]').click()
  await expect(window.getByTestId('detail-drawer').getByTestId('file-path')).toHaveText('v6/a.md')
  await expect(window.getByTestId('detail-drawer').getByTestId('file-md')).toContainText('只在主工作分支上')
  await window.screenshot({ path: screenshotPath('file-tree-split-preview') })
  // README.md 两个分支都有：预览的是 feature/x 上的内容，不是仓库目录（main）里的
  await window.locator('[data-path="README.md"]').click()
  await expect(window.getByTestId('detail-drawer').getByTestId('file-path')).toHaveText('README.md')
  await expect(window.getByTestId('detail-drawer').getByTestId('file-md')).toContainText('主工作分支 feature/x 上的版本')
  await window.screenshot({ path: screenshotPath('file-tree-split-readme') })
})

test('不同目录布局：项目设置「保存到仓库」提交在主工作分支；图标只在主工作目录里找（本机看板 TK-48）', async () => {
  const { window } = app
  const repoPath = app.env.repoPath
  const git = async (args: string[], cwd = repoPath): Promise<string> => gitSync(cwd, args)
  const worktreeRoot: string = await window.evaluate(() => (globalThis as unknown as { flagship: { defaultWorktreeRoot(slug: string): string } }).flagship.defaultWorktreeRoot('split'))
  const integration = join(worktreeRoot, 'integration')
  const mainHead = await git(['rev-parse', 'HEAD'])
  const mainStatus = await git(['status', '--porcelain'])
  // 图标：logo 只在主工作分支的 worktree（主工作目录）里有；仓库目录（main）里另有一个只在 main 上的 logo
  mkdirSync(join(integration, 'resources'), { recursive: true })
  writeFileSync(join(integration, 'resources', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#4a6"/></svg>\n')
  writeFileSync(join(repoPath, 'only-main-logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>\n')

  await window.getByRole('button', { name: '项目菜单' }).click()
  await window.getByText('项目设置', { exact: true }).click()
  const form = window.locator('form.project-settings')

  // 「保存到仓库」：提交落在 feature/x（主工作目录检出的分支），仓库目录的 HEAD 与工作区不变
  await form.getByTestId('project-nav-repo').click()
  await form.getByTestId('repo-settings-save').click()
  await expect(form.getByTestId('repo-settings-save-result')).toContainText('已保存到仓库，提交', { timeout: 30_000 })
  expect(await git(['branch', '--show-current'], integration)).toBe('feature/x')
  expect(await git(['log', '-1', '--format=%s'], integration)).toBe('chore(flagship): 更新项目设置（feature/x）')
  expect(existsSync(join(integration, '.flagship', 'settings-feature_x.json'))).toBe(true)
  expect(await git(['rev-parse', 'HEAD'])).toBe(mainHead)
  // 仓库目录的工作区只多了本用例自己放进去的那个 logo，别无变化
  expect((await git(['status', '--porcelain'])).split('\n').sort()).toEqual([...mainStatus.split('\n').filter((l) => l !== ''), '?? only-main-logo.svg'].sort())
  expect(existsSync(join(repoPath, '.flagship'))).toBe(false)

  // 图标「仓库文件」页签：常见图标候选来自主工作目录——有 resources/logo.svg，没有只在 main 上的那个；点它能在主工作目录里读到并预览
  // （图标选择器在「基本信息」分区）
  await form.getByTestId('project-nav-basic').click()
  await form.getByTestId('icon-picker').getByRole('tab', { name: '仓库文件' }).click()
  const candidates = form.locator('.icon-candidate')
  await expect(candidates).toHaveCount(1, { timeout: 30_000 })
  await expect(candidates).toHaveAttribute('title', 'resources/logo.svg')
  await candidates.click()
  await expect(form.locator('.icon-file-preview img').first()).toBeVisible()
  await window.screenshot({ path: screenshotPath('integration-dir-icon-picker') })
  // 手填一个只在 main 上有的路径：对主工作分支来说这个文件不存在
  await form.getByLabel('仓库内图片路径').fill('only-main-logo.svg')
  await expect(form.getByTestId('icon-file-reason')).toContainText('文件不存在：only-main-logo.svg')
})
