import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 右栏「文件」页（TK-32）：集成目录文件树（已跟踪 + 未跟踪未忽略）、点击文件在详情面板预览、
 * 已绑定讨论的 md 点击直接打开该讨论、当前文件在树里高亮并自动定位。
 */

let app: AppInstance

const doc = (meta: Record<string, string | number | string[] | undefined>, body: string): string =>
  ['---', ...Object.entries(meta).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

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

test('文件页：文件树、点击预览、绑定讨论直开、当前文件高亮', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Files', repoPath: app.env.repoPath })
  await expect(window.getByTestId('project-switch')).toContainText('Files', { timeout: 30_000 })

  // 集成目录里造文件：未跟踪的普通文本 + 将要绑定讨论的 md（docs 一级默认展开）；再种一条绑定该文件的讨论
  writeFileSync(join(app.env.repoPath, 'notes.txt'), '普通文本内容\n')
  mkdirSync(join(app.env.repoPath, 'docs', 'guide'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'docs', 'bound.md'), '# 绑定文档\n\n正文\n')
  writeFileSync(join(app.env.repoPath, 'docs', 'guide', 'deep.md'), '# 二级目录\n')
  const dir = join(app.env.dataDir, 'projects', 'files', 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'D-11-seed.md'),
    doc({ id: 'D-11', title: '绑定文档讨论', status: 'discussing', createdBy: 'files-architect', subscribers: ['files-architect'], linkedDocs: [], createdAt: '2026-12-15T01:00:00.000Z', updatedAt: '2026-12-15T02:00:00.000Z', repoPath: 'docs/bound.md' }, '问题：绑定文档\n\n## 讨论记录\n\n### 2026-12-15 10:00 · files-architect\n\n内容')
  )
  await window.reload()
  await expect(window.getByTestId('project-switch')).toContainText('Files', { timeout: 30_000 })

  // 切到「文件」页：文件树出现（app.env.repoPath 是 git 仓库，README.md 已跟踪；notes.txt 未跟踪未忽略）
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  await expect(window.locator('[data-path="README.md"]')).toBeVisible()
  await expect(window.locator('[data-path="notes.txt"]')).toBeVisible()
  await expect(window.locator('[data-path="node_modules"]')).toHaveCount(0)

  // 一级目录 docs 默认展开（bound.md 直接可见，行尾有讨论号标记）；二级目录 docs/guide 默认折叠
  const boundRow = window.locator('[data-path="docs/bound.md"]')
  await expect(boundRow).toBeVisible()
  await expect(boundRow.locator('.file-tree-bound')).toHaveText('D-11')
  await expect(window.locator('[data-path="docs/guide/deep.md"]')).toHaveCount(0)
  await window.locator('[data-path="docs/guide"]').click()
  await expect(window.locator('[data-path="docs/guide/deep.md"]')).toBeVisible()

  // 点普通文本文件：详情面板显示只读预览
  await window.locator('[data-path="notes.txt"]').click()
  await expect(window.getByTestId('file-path')).toHaveText('notes.txt')
  await expect(window.getByTestId('file-code')).toBeVisible()
  await window.screenshot({ path: screenshotPath('file-tree-preview') })

  // 点已绑定讨论的 md：详情面板直接打开那个讨论（抽屉标题是讨论标题，不是文件预览）；文件树里该文件高亮（detailRef 是讨论 id 也能定位）
  await boundRow.click()
  await expect(window.getByTestId('discussion-meta-bar')).toBeVisible({ timeout: 15_000 })
  await expect(window.locator('.drawer-title')).toHaveText('D-11 绑定文档讨论')
  await expect(window.getByTestId('file-tree-active')).toHaveAttribute('data-path', 'docs/bound.md')
  await window.screenshot({ path: screenshotPath('file-tree-bound-open') })

  // 路径筛选：不区分大小写，显示完整相对路径与命中数
  await window.getByTestId('file-tree-filter').fill('BOUND')
  await expect(window.getByTestId('file-tree-filter-info')).toContainText('1 个路径')
  await expect(window.locator('[data-path="docs/bound.md"]')).toBeVisible()
})
