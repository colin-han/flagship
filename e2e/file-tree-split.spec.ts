import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 文件页在「仓库目录与集成目录不是同一个目录」的项目里（本机看板 TK-47）：
 * 仓库目录检出的是仓库默认分支 main，主工作分支 feature/x 检出在另一个 worktree（集成目录）——文件树、预览都只看集成目录；
 * 集成目录还没创建时给出明确提示，创建后重试即恢复。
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

test('文件页：主工作分支检出在别的 worktree 时只看集成目录；集成目录尚未创建时有明确提示', async () => {
  const { window } = app
  const repoPath = app.env.repoPath
  const git = (args: string[], cwd = repoPath): void => {
    execFileSync('git', args, { cwd, stdio: 'ignore' })
  }
  // 主工作分支 feature/x：先只有一个分支（没有检出），项目建好后集成目录还不存在
  git(['branch', 'feature/x'])
  await createProjectViaUi(window, { name: 'split', repoPath, mainBranch: 'feature/x' })
  await expect(window.getByTestId('project-switch')).toContainText('split', { timeout: 30_000 })
  const worktreeRoot: string = await window.evaluate(() => (globalThis as unknown as { flagship: { defaultWorktreeRoot(slug: string): string } }).flagship.defaultWorktreeRoot('split'))
  const integration = join(worktreeRoot, 'integration')

  // 集成目录尚未创建：文件树不报路径错误，直接说明原因；顶部的小字也标出「尚未创建」
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree-error')).toContainText('集成目录尚未创建', { timeout: 30_000 })
  await expect(window.getByTestId('file-tree-location-branch')).toContainText('主工作分支 feature/x · 集成目录尚未创建')
  await window.screenshot({ path: screenshotPath('file-tree-split-missing') })

  // 把主工作分支检出到另一个 worktree：feature/x 上有 v6/a.md，README.md 的内容与 main 上不同；main 上另有 only-main.txt
  git(['worktree', 'add', '-q', integration, 'feature/x'])
  mkdirSync(join(integration, 'v6'), { recursive: true })
  writeFileSync(join(integration, 'v6', 'a.md'), '# v6\n\n只在主工作分支上\n')
  writeFileSync(join(integration, 'README.md'), '# e2e 测试仓库\n\n主工作分支 feature/x 上的版本\n')
  writeFileSync(join(repoPath, 'only-main.txt'), 'only on main\n')
  await window.getByTestId('file-tree-retry').click()

  // 文件树列出的是集成目录（feature/x）的文件
  const tree = window.getByTestId('file-tree')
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
