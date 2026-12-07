import { expect, test, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论入库界面（TK-391 / D-74）：右栏讨论列表（TK-449 起不再有「文档」分组）、草稿标记与「与仓库文件对比」、@ 文件补全
 * （未绑定的文件新建讨论、已绑定的追加留言）、⌘P 文档组。临时仓库里提交两份文档，播种两个绑定讨论。
 */

let app: AppInstance

const doc = (meta: Record<string, string | number | boolean | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

const git = (...args: string[]): string => execFileSync('git', args, { cwd: app.env.repoPath, encoding: 'utf8' }).trim()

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

/** 右栏讨论列表里的某一项（按标题；项目自带的讨论也占用了 D-1，不能按编号找）。 */
function discussionItem(page: Page, title: string): Locator {
  return page.locator('.discussion-item', { has: page.locator('.item-text', { hasText: title }) })
}

/** 关掉详情抽屉（覆盖在输入框上时点不到输入框）。 */
async function closeDrawer(): Promise<void> {
  const drawer = app.window.getByTestId('detail-drawer')
  if ((await drawer.count()) > 0) {
    await app.window.keyboard.press('Escape')
    await expect(drawer).toHaveCount(0)
  }
}

test('创建项目并播种两个绑定讨论（一个已入库、一个草稿）', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Docrepo', repoPath: app.env.repoPath })
  mkdirSync(join(app.env.repoPath, 'docs'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'docs', 'plan.md'), '# 计划\n\n仓库里的版本\n')
  writeFileSync(join(app.env.repoPath, 'docs', 'guide.md'), '# 指南\n\n指南正文\n')
  git('add', 'docs/plan.md', 'docs/guide.md')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'docs')
  const planHash = git('hash-object', 'docs/plan.md')
  const guideHash = git('hash-object', 'docs/guide.md')
  const dir = join(app.env.dataDir, 'projects', 'docrepo', 'discussions')
  const base = { status: 'discussing', createdBy: 'docrepo-architect', subscribers: ['docrepo-architect'], linkedDocs: [], questionVersion: 1, createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T02:00:00.000Z' }
  writeFileSync(join(dir, 'D-1-plan.md'), doc({ ...base, id: 'D-1', title: '发布计划', repoPath: 'docs/plan.md', repoDraft: true, repoBase: planHash, repoSeen: planHash }, '# 计划\n\n草稿里的新版本\n'))
  writeFileSync(join(dir, 'D-2-guide.md'), doc({ ...base, id: 'D-2', title: '使用指南', status: 'settled', updatedAt: '2026-11-24T01:30:00.000Z', repoPath: 'docs/guide.md', repoBase: guideHash, repoSeen: guideHash }, '# 指南\n\n指南正文\n'))
  await page.reload()
  await expect(discussionItem(page, '发布计划')).toBeVisible({ timeout: 30_000 })
})

test('右栏没有「文档」分组；绑定讨论仍在「讨论」分组里（已定论的在「已归档」里）', async () => {
  const page = app.window
  await expect(page.locator('.board-section-title', { hasText: /^文档$/ })).toHaveCount(0)
  await expect(page.getByTestId('doc-item')).toHaveCount(0)
  await expect(discussionItem(page, '发布计划')).toContainText('发布计划')
  await expect(discussionItem(page, '使用指南')).toHaveCount(0)
  await page.getByTestId('archived-discussions').locator('.group-head').click()
  await expect(discussionItem(page, '使用指南')).toContainText('使用指南')
  await page.screenshot({ path: screenshotPath('180-no-doc-group') })
})

test('草稿讨论：路径与「草稿，未入库」标记；与仓库文件对比显示差异', async () => {
  const page = app.window
  await discussionItem(page, '发布计划').click()
  await expect(page.getByTestId('repo-path')).toContainText('docs/plan.md')
  await expect(page.getByTestId('repo-badge-draft')).toContainText('草稿，未入库')
  await page.getByTestId('repo-compare-btn').click()
  await expect(page.getByTestId('repo-compare')).toBeVisible()
  await expect(page.getByTestId('repo-compare')).toContainText('草稿里的新版本')
  await expect(page.getByTestId('repo-compare')).toContainText('仓库文件 → 当前草稿')
  await page.screenshot({ path: screenshotPath('181-repo-compare') })
})

test('@ 已绑定的文件：列表带 D-n；发送后追加到该讨论的留言', async () => {
  const page = app.window
  const input = page.locator('.composer textarea')
  await closeDrawer()
  await input.click()
  await input.pressSequentially('@docs/guide')
  const picker = page.locator('.mention-picker')
  await expect(picker).toContainText('docs/guide.md')
  await expect(picker).toContainText('D-2')
  await picker.locator('.mention-item', { hasText: 'docs/guide.md' }).click()
  await expect(page.getByText('关于文件 docs/guide.md')).toBeVisible()
  await input.pressSequentially('补充一节常见问题')
  await input.press('Meta+Enter')
  await discussionItem(page, '使用指南').click()
  await expect(page.locator('.drawer')).toContainText('补充一节常见问题', { timeout: 30_000 })
})

test('@ 不存在的路径：出现「新建文档」，发送后新建绑定讨论', async () => {
  const page = app.window
  const input = page.locator('.composer textarea')
  await closeDrawer()
  await input.click()
  await input.pressSequentially('@docs/new-topic.md')
  const picker = page.locator('.mention-picker')
  await expect(picker).toContainText('新建文档 docs/new-topic.md')
  await picker.locator('.mention-item', { hasText: '新建文档' }).click()
  await input.pressSequentially('请起草这份文档')
  await input.press('Meta+Enter')
  await expect(discussionItem(page, 'new-topic')).toBeVisible({ timeout: 30_000 })
  await page.screenshot({ path: screenshotPath('182-at-file-new-doc') })
})

test('⌘P：「文档」组按路径命中绑定讨论', async () => {
  const page = app.window
  await closeDrawer()
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('flagship:push:openSearch')
  })
  const search = page.getByTestId('search-palette')
  await expect(search).toBeVisible()
  await page.getByTestId('search-input').fill('f docs/plan')
  await expect(search).toContainText('发布计划')
})
