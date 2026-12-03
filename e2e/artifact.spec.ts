import { expect, test } from '@playwright/test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * Artifact 文档界面（TK-340 / D-64）：设置目录 → 右栏文档段 → 搜索 / Pin / 排序 → md 与 html 文件夹文档预览 →
 * 讨论发言（D-74 起进入绑定该文件的讨论，面板在 TK-391 移除）→ 改名 → @ 文档 → ⌘P 文档组。临时仓库里播种三份文档（notes.md 最旧、guide.md、site/ 最新）。
 */

let app: AppInstance

// 1x1 透明 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

test.beforeAll(async () => {
  app = await launchApp()
  const root = join(app.env.repoPath, 'artifacts')
  mkdirSync(join(root, 'img'), { recursive: true })
  mkdirSync(join(root, 'site'), { recursive: true })
  writeFileSync(join(root, 'notes.md'), '# 笔记\n\n这里讲缓存失效策略。\n')
  writeFileSync(join(root, 'guide.md'), '# 使用指南\n\n![logo](img/logo.png)\n\n```mermaid\ngraph TD; A-->B\n```\n')
  writeFileSync(join(root, 'img', 'logo.png'), PNG)
  writeFileSync(join(root, 'site', 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>站点原型</title><link rel="stylesheet" href="style.css"></head><body><h1>站点标题</h1><img src="pic.png" alt="pic" id="pic"></body></html>')
  writeFileSync(join(root, 'site', 'style.css'), 'h1 { color: rgb(255, 0, 0); }')
  writeFileSync(join(root, 'site', 'pic.png'), PNG)
  const t = Date.now() / 1000
  utimesSync(join(root, 'notes.md'), t - 7200, t - 7200)
  utimesSync(join(root, 'guide.md'), t - 3600, t - 3600)
  utimesSync(join(root, 'site', 'index.html'), t - 60, t - 60)
  utimesSync(join(root, 'site', 'style.css'), t - 60, t - 60)
  utimesSync(join(root, 'site', 'pic.png'), t - 60, t - 60)
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const items = () => app.window.getByTestId('artifact-item')
const titles = async (): Promise<string[]> => (await app.window.getByTestId('artifact-title').allTextContents()).map((s) => s.trim())

test('没配置 Artifact 目录：右栏没有任何 Artifact 界面；在项目设置里配置后出现', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Artifact', repoPath: app.env.repoPath })
  await expect(page.getByTestId('artifact-search')).toHaveCount(0)
  await expect(page.locator('.board-section-head', { hasText: 'Artifact' })).toHaveCount(0)
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await expect(form).toBeVisible()
  // 不存在的目录：保存时在集成目录里自动创建，并提示「已创建目录」（TK-351）
  await form.getByTestId('project-artifact-dir').fill('nope')
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.getByTestId('artifact-dir-created')).toContainText('已创建目录 nope')
  await form.screenshot({ path: screenshotPath('157-artifact-dir-created') })
  await form.getByTestId('project-artifact-dir').fill('artifacts')
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('artifact-search')).toBeVisible({ timeout: 15_000 })
  await expect(items()).toHaveCount(3)
})

test('按更新时间排序；搜索按标题与内容过滤；Pin 置顶', async () => {
  const page = app.window
  expect(await titles()).toEqual(['站点原型', '使用指南', '笔记'])
  await page.screenshot({ path: screenshotPath('150-artifact-list') })
  await page.getByTestId('artifact-search').fill('缓存')
  await expect(items()).toHaveCount(1)
  await expect(items().first()).toContainText('笔记')
  await page.getByTestId('artifact-search').fill('')
  await expect(items()).toHaveCount(3)
  await items().filter({ hasText: '笔记' }).getByTestId('artifact-pin').click({ force: true })
  await expect.poll(titles).toEqual(['笔记', '站点原型', '使用指南'])
  await page.screenshot({ path: screenshotPath('151-artifact-pinned') })
})

test('md 文档预览（相对图片走预览协议）；面板里的发言进入绑定该文件的讨论（D-74）', async () => {
  const page = app.window
  await items().filter({ hasText: '使用指南' }).click()
  await expect(page.getByTestId('detail-drawer')).toBeVisible()
  await expect(page.getByTestId('artifact-md')).toContainText('使用指南')
  const img = page.getByTestId('artifact-md-image')
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
  const input = page.getByTestId('artifact-reply-input')
  await input.fill('请补充一个目录')
  await input.press('Enter')
  const msg = page.getByTestId('artifact-message').filter({ hasText: '请补充一个目录' })
  await expect(msg).toBeVisible()
  // 不再有「未入库」的暂存：发言直接记在讨论里
  await expect(msg.getByTestId('artifact-message-pending')).toHaveCount(0)
  await expect(input).toHaveValue('')
  await expect(items().filter({ hasText: '使用指南' }).getByTestId('artifact-pending')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('152-artifact-md-detail') })
})

test('html 文件夹文档：沙箱 iframe 加载相对 css / 图片', async () => {
  const page = app.window
  await items().filter({ hasText: '站点原型' }).click()
  const frameEl = page.getByTestId('artifact-html-frame')
  await expect(frameEl).toBeVisible()
  const sandbox = await frameEl.getAttribute('sandbox')
  expect(sandbox).toContain('allow-scripts')
  expect(sandbox).not.toContain('allow-same-origin')
  const frame = page.frameLocator('[data-testid="artifact-html-frame"]')
  await expect(frame.locator('h1')).toHaveText('站点标题')
  await expect(frame.locator('h1')).toHaveCSS('color', 'rgb(255, 0, 0)')
  await expect.poll(() => frame.locator('#pic').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
  await page.screenshot({ path: screenshotPath('153-artifact-html-detail') })
})

test('改名：对话框改路径，列表与面板同步', async () => {
  const page = app.window
  await items().filter({ hasText: '使用指南' }).click()
  await page.getByTestId('artifact-rename-btn').click()
  const input = page.getByTestId('artifact-rename-input')
  await expect(input).toHaveValue('guide.md')
  await input.fill('manual.md')
  await page.getByTestId('artifact-rename-ok').click()
  await expect(page.getByTestId('artifact-rename-dialog')).toHaveCount(0, { timeout: 30_000 })
  await expect(items().filter({ hasText: 'manual.md' })).toHaveCount(1)
  await expect(items().filter({ hasText: 'guide.md' })).toHaveCount(0)
  await expect(page.getByTestId('artifact-detail-path')).toHaveText('manual.md')
  // 讨论记录随文档迁移
  await expect(page.getByTestId('artifact-message').filter({ hasText: '请补充一个目录' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('154-artifact-renamed') })
})

test('主入口 @ 文档：候选带「文档」分组，选中后显示目标标签', async () => {
  const page = app.window
  await page.keyboard.press('Escape')
  await page.locator('.sidebar-list .row').first().click()
  const composer = page.locator('.composer textarea')
  await composer.click()
  await composer.fill('@站点')
  const group = page.locator('.mention-group', { hasText: '文档' })
  await expect(group).toBeVisible()
  await page.locator('.mention-item', { hasText: '站点原型' }).click()
  await expect(page.getByTestId('target-bar')).toContainText('关于文档')
  await expect(page.getByTestId('target-bar')).toContainText('站点原型')
  await page.screenshot({ path: screenshotPath('155-artifact-mention') })
  await page.getByRole('button', { name: '取消目标对象' }).click()
  await composer.fill('')
})

test('⌘P：文档组按标题与内容命中，回车打开详情面板', async () => {
  const page = app.window
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('flagship:push:openSearch')
  })
  const input = page.getByTestId('search-input')
  await expect(input).toBeFocused()
  await input.fill('缓存失效')
  const row = page.getByTestId('search-row').first()
  await expect(row).toContainText('笔记')
  await page.screenshot({ path: screenshotPath('156-artifact-search') })
  await input.press('Enter')
  await expect(page.getByTestId('detail-drawer')).toBeVisible()
  await expect(page.getByTestId('artifact-md')).toContainText('缓存失效策略')
})
