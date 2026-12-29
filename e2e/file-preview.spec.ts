import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 文件引用与预览（TK-488）：任务正文 / 主入口时间线里指向集成目录文件的引用可点击，详情面板只读预览；
 * 预览下输入即创建（或续到）与该文件关联的讨论。
 * 文本文件和 md 一样可以绑定讨论（D-7）；图片内联预览、不能绑定（预览下输入新建引用它的普通讨论）。
 */

let app: AppInstance
const SLUG = 'files'

test.beforeAll(async () => {
  app = await launchApp()
  const repo = app.env.repoPath
  mkdirSync(join(repo, 'docs'), { recursive: true })
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'docs', 'spec.md'), '# 规格说明\n\n这是**渲染后**的文档。\n')
  writeFileSync(join(repo, 'src', 'code.ts'), Array.from({ length: 30 }, (_, i) => `export const v${i + 1} = ${i + 1}`).join('\n') + '\n')
  // 1×1 的透明 PNG
  writeFileSync(join(repo, 'docs', 'diagram.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
  execFileSync('git', ['add', 'docs/spec.md', 'src/code.ts', 'docs/diagram.png'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'add spec and code'], { cwd: repo, stdio: 'ignore' })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const drawer = () => app.window.getByTestId('detail-drawer')

async function callAsArchitect(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const dir = join(app.env.dataDir, 'projects', SLUG, 'mcp')
  const candidates = [`${SLUG}-architect.json`, `${SLUG}-dev-architect.json`].map((f) => join(dir, f))
  await expect.poll(() => candidates.some((f) => existsSync(f)), { timeout: 30_000 }).toBe(true)
  const file = candidates.find((f) => existsSync(f)) as string
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: { flagship: { url: string; headers?: Record<string, string> } } }
  const { url, headers } = cfg.mcpServers.flagship
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers ?? {} } }))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean }
    return { text: r.content.map((x) => x.text).join('\n'), isError: r.isError === true }
  } finally {
    await client.close()
  }
}

test('任务正文引用 md 文件：点击打开渲染预览；不存在的路径保持纯文本', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Files', repoPath: app.env.repoPath })
  await expect(window.locator('[data-testid="project-switch"]')).toContainText('Files')
  const t = await callAsArchitect('task_create', {
    title: '看规格',
    body: '## 背景\n详见 `docs/spec.md`，代码见 [实现](src/code.ts:12)，示意图见 [图](docs/diagram.png)，不存在的 `docs/nope.md` 不该变成链接。\n\n## 要做什么\nx\n\n## 验收条件\ny',
    priority: 'P2',
    level: 4
  })
  expect(t.isError, t.text).toBe(false)
  await window.locator('.task-item', { hasText: 'TK-1' }).first().click()
  const body = drawer().getByTestId('task-body')
  await expect(body.locator('a[data-ref="file:docs/spec.md"]')).toBeVisible({ timeout: 20_000 })
  await expect(body.locator('a[data-ref="file:src/code.ts:12"]')).toBeVisible()
  await expect(body.locator('a[data-ref="file:docs/diagram.png"]')).toBeVisible()
  await expect(body.locator('a[data-ref="file:docs/nope.md"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('488-task-body-file-links') })

  await body.locator('a[data-ref="file:docs/spec.md"]').click()
  await expect(drawer().getByTestId('file-path')).toHaveText('docs/spec.md')
  await expect(drawer().getByTestId('file-md')).toContainText('渲染后')
  await expect(drawer().getByTestId('file-commit')).toContainText('add spec and code')
  await expect(drawer().getByTestId('file-bound')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('488-file-preview-md') })
})

test('其他文本文件：代码块预览并高亮指定行；点后退回到任务', async () => {
  const { window } = app
  await drawer().getByTestId('drawer-nav-back').click()
  await drawer().getByTestId('task-body').locator('a[data-ref="file:src/code.ts:12"]').click()
  await expect(drawer().getByTestId('file-code-hit')).toContainText('v12')
  await window.screenshot({ path: screenshotPath('488-file-preview-code-line') })
})

test('md 文件预览下输入：新建绑定该文件的讨论并切过去；再打开预览显示「已关联 D-n」', async () => {
  const { window } = app
  await drawer().getByTestId('drawer-nav-back').click()
  await drawer().getByTestId('task-body').locator('a[data-ref="file:docs/spec.md"]').click()
  const input = drawer().getByTestId('file-reply-input')
  await input.fill('这份规格还缺验收标准')
  await input.press('Enter')
  await expect(drawer().locator('.drawer-title')).toContainText(/D-\d+/, { timeout: 20_000 })
  const id = /D-\d+/.exec((await drawer().locator('.drawer-title').innerText()) ?? '')?.[0] ?? ''
  await expect(drawer().getByTestId('discussion-meta-bar')).toBeVisible()
  await window.screenshot({ path: screenshotPath('488-switched-to-discussion') })

  await drawer().getByTestId('drawer-nav-back').click()
  await expect(drawer().getByTestId('file-path')).toHaveText('docs/spec.md')
  await expect(drawer().getByTestId('file-bound')).toContainText(`已关联 ${id}`)
  await window.screenshot({ path: screenshotPath('488-file-preview-bound') })
})

test('文本文件预览下输入：和 md 一样新建绑定该文件的讨论并切过去（D-7）；详情里主题是只读代码视图（TK-37）', async () => {
  const { window } = app
  await drawer().getByTestId('drawer-nav-back').click()
  await drawer().getByTestId('task-body').locator('a[data-ref="file:src/code.ts:12"]').click()
  const input = drawer().getByTestId('file-reply-input')
  await input.fill('这里为什么这样写')
  await input.press('Enter')
  await expect(drawer().locator('.drawer-title')).toContainText(/D-\d+/, { timeout: 20_000 })
  await expect(drawer().getByTestId('discussion-meta-bar')).toBeVisible()
  await expect(drawer().getByTestId('repo-path')).toHaveText('📄 src/code.ts')
  // 主题位置是只读代码视图（TK-37）：标题写绑定路径与行数，正文是带行号的原文
  await expect(drawer().getByTestId('text-topic-box')).toContainText('src/code.ts')
  await expect(drawer().getByTestId('text-topic-code')).toBeVisible()
  await expect(drawer().getByTestId('repo-error')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('488-text-file-bound-discussion') })
})

test('图片预览内联显示；图片预览下输入：新建引用它的普通讨论（图片不能绑定）', async () => {
  const { window } = app
  await drawer().getByTestId('drawer-nav-back').click()
  await drawer().getByTestId('drawer-nav-back').click()
  await drawer().getByTestId('task-body').locator('a[data-ref="file:docs/diagram.png"]').click()
  await expect(drawer().getByTestId('file-image')).toBeVisible()
  await expect(drawer().getByTestId('file-bound')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('488-file-preview-image') })
  const input = drawer().getByTestId('file-reply-input')
  await input.fill('这张图要不要更新')
  await input.press('Enter')
  await expect(drawer().locator('.drawer-title')).toContainText('这张图要不要更新', { timeout: 20_000 })
  await expect(drawer()).toContainText('用户在预览文件 docs/diagram.png') // 主题引用图片路径（markdown 渲染后的行内代码）
  await expect(drawer().getByTestId('repo-bar')).toHaveAttribute('data-bound', 'false')
  await window.screenshot({ path: screenshotPath('488-plain-discussion-created') })
})

test('主入口时间线：agent 消息里的文件引用可点击；文件已绑定讨论时直接打开该讨论（TK-489）', async () => {
  const { window } = app
  const m = await callAsArchitect('message_to_user', { markdown: '规格在 `docs/spec.md`，请看。' })
  expect(m.isError, m.text).toBe(false)
  const link = window.getByTestId('timeline').locator('a[data-ref="file:docs/spec.md"]').last()
  await expect(link).toBeVisible({ timeout: 20_000 })
  await window.screenshot({ path: screenshotPath('488-timeline-file-link') })
  // 上一个用例已把 docs/spec.md 绑定到讨论：点击直接打开讨论，不经过文件预览
  await link.click()
  await expect(drawer().getByTestId('discussion-meta-bar')).toBeVisible()
  await expect(drawer().locator('.drawer-title')).toContainText(/D-\d+/)
  await expect(drawer().getByTestId('file-path')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('489-bound-file-opens-discussion') })
})

test('CSV：默认显示表格，可切到源文本；行号引用定位到未渲染批次里的记录（TK-605）', async () => {
  const { window } = app
  const rows = Array.from({ length: 1500 }, (_, i) => `${i + 1},item-${i + 1},${i % 7}`)
  rows[0] = '1,"多行\n内容, 带逗号",0'
  writeFileSync(join(app.env.repoPath, 'docs', 'data.csv'), `id,name,score\n${rows.join('\n')}\n`)
  execFileSync('git', ['add', 'docs/data.csv'], { cwd: app.env.repoPath, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'add data.csv'], { cwd: app.env.repoPath, stdio: 'ignore' })
  const t = await callAsArchitect('task_create', { title: '看数据', body: '## 背景\n见 `docs/data.csv:1300`。\n\n## 要做什么\nx\n\n## 验收条件\ny', priority: 'P2', level: 4 })
  expect(t.isError, t.text).toBe(false)
  await window.keyboard.press('Escape')
  await window.getByTestId('panel-tab-board').click()
  await window.locator('.task-item', { hasText: '看数据' }).first().click()
  await drawer().getByTestId('task-body').locator('a[data-ref="file:docs/data.csv:1300"]').click()

  // 第 1300 行 = 第 1298 条数据（第一条占两行）：在第二批里，直接渲染到并高亮
  await expect(drawer().getByTestId('csv-hit')).toContainText('item-1298')
  await expect(drawer().getByTestId('csv-hit')).toBeInViewport()
  await expect(drawer().getByTestId('csv-size')).toHaveText('1500 行数据 · 3 列')
  await expect(drawer().getByTestId('csv-more')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('605-csv-line-hit') })

  // 过滤与排序作用于全部 1500 行（TK-614）：源文件行号不变；高亮跟着那一行
  const table = drawer().getByTestId('csv-table')
  const firstRow = table.locator('tbody tr').first()
  await table.getByTestId('csv-sort').first().click()
  await table.getByTestId('csv-sort').first().click()
  await expect(table.locator('thead th[aria-sort="descending"]')).toContainText('id')
  await expect(firstRow).toContainText('item-1500')
  await expect(firstRow.locator('.csv-line')).toHaveText('1502')
  await expect(drawer().getByTestId('csv-more')).toHaveText('再显示 500 行（还有 500 行）')
  await drawer().getByTestId('csv-filters-toggle').click()
  await table.getByTestId('csv-filter').nth(0).fill('>1200')
  await table.getByTestId('csv-filter').nth(2).fill('=2')
  await expect(drawer().getByTestId('csv-size')).toHaveText('匹配 42 / 1500 行 · 3 列')
  await expect(drawer().getByTestId('csv-hit')).toContainText('item-1298')
  await window.screenshot({ path: screenshotPath('614-csv-filter-sort') })
  await drawer().getByTestId('csv-mode-source').click()
  await drawer().getByTestId('csv-mode-table').click()
  await expect(drawer().getByTestId('csv-size')).toHaveText('匹配 42 / 1500 行 · 3 列')
  await drawer().getByTestId('csv-search').fill('没有这样的内容')
  await expect(drawer().getByTestId('csv-no-match')).toBeVisible()
  await expect(table.getByTestId('csv-filter')).toHaveCount(3)
  await drawer().getByTestId('csv-clear').click()
  await expect(drawer().getByTestId('csv-size')).toHaveText('1500 行数据 · 3 列')
  await expect(firstRow).toContainText('多行')

  // 从可选值里勾选两个（TK-617）：同列是「或」；Esc 只关面板
  const values = window.getByTestId('csv-values')
  await table.getByTestId('csv-filter').nth(2).click()
  await expect(values.getByTestId('csv-value')).toHaveCount(7)
  await values.getByTestId('csv-value').nth(1).click()
  await values.getByTestId('csv-value').nth(2).click()
  await expect(drawer().getByTestId('csv-size')).toHaveText('匹配 429 / 1500 行 · 3 列')
  await expect(table.getByTestId('csv-picked')).toHaveText('已选 2')
  await window.screenshot({ path: screenshotPath('617-csv-values') })
  await window.keyboard.press('Escape')
  await expect(values).toHaveCount(0)
  await expect(table.getByTestId('csv-picked')).toHaveText('已选 2')
  await drawer().getByTestId('csv-clear').click()
  await expect(drawer().getByTestId('csv-size')).toHaveText('1500 行数据 · 3 列')
  await expect(table.getByTestId('csv-picked')).toHaveCount(0)
  await drawer().getByTestId('csv-filters-toggle').click()

  await drawer().getByTestId('csv-mode-source').click()
  await expect(drawer().getByTestId('file-code')).toContainText('id,name,score')
  await expect(drawer().getByTestId('csv-table')).toHaveCount(0)
  await drawer().getByTestId('csv-mode-table').click()
  await expect(drawer().getByTestId('csv-table').locator('thead')).toContainText('score')

  // 绑定讨论后，讨论详情的主题区同样默认表格、可切源文本
  await drawer().getByTestId('file-reply-input').fill('这份数据的含义')
  await drawer().getByTestId('file-reply-input').press('Enter')
  const topic = drawer().getByTestId('text-topic-box')
  await expect(topic.getByTestId('csv-table')).toBeVisible({ timeout: 30_000 })
  await expect(topic.getByTestId('csv-more')).toHaveText('再显示 500 行（还有 500 行）')
  await window.screenshot({ path: screenshotPath('605-csv-topic') })
  await topic.getByTestId('csv-search').fill('item-149')
  await expect(topic.getByTestId('csv-size')).toHaveText('匹配 11 / 1500 行 · 3 列')
  await window.screenshot({ path: screenshotPath('614-csv-topic-search') })
  await topic.getByTestId('csv-clear').click()
  await topic.getByTestId('csv-mode-source').click()
  await expect(topic.getByTestId('text-topic-code')).toContainText('id,name,score')

  // 主题更新一版：表格里切到源文本能看到改动标记；停在表格时点「查看改动」自动切到源文本
  await topic.getByTestId('csv-mode-table').click()
  const id = /D-\d+/.exec(await drawer().locator('.drawer-title').innerText())?.[0] ?? ''
  const content = readFileSync(join(app.env.repoPath, 'docs', 'data.csv'), 'utf8').replace('2,item-2,1', '2,item-2,99')
  const u = await callAsArchitect('discussion_update_topic', { id, reason: '改一个分数', content, format: 'text' })
  expect(u.isError, u.text).toBe(false)
  await expect(topic.getByTestId('text-topic-version')).not.toHaveText('v1')
  await expect(topic.getByTestId('csv-table')).toContainText('99')
  await drawer().getByTestId('jump-to-diff').last().click()
  await expect(topic.getByTestId('csv-mode-source')).toHaveAttribute('aria-pressed', 'true')
  await expect(topic.locator('[data-testid="topic-mark"][data-kind="modified"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('605-csv-topic-marks') })
  await window.keyboard.press('Escape')
})

test('含不可见字符的文件：只显示原因与信息，没有输入框（TK-37）', async () => {
  const { window } = app
  writeFileSync(join(app.env.repoPath, 'src', 'blob.ts'), 'const ok = 1\x00binary\n')
  await window.reload()
  await expect(window.locator('.composer textarea')).toBeVisible({ timeout: 30_000 })
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  await window.locator('[data-path="src/blob.ts"]').click()
  await expect(window.getByTestId('file-info-only')).toContainText('不可见字符')
  await expect(window.getByTestId('file-reply-input')).toHaveCount(0)
  // 绑定条不会出现「发起讨论」相关输入；meta 区仍显示文件名与大小
  await expect(window.getByTestId('file-path')).toHaveText('src/blob.ts')
  await window.screenshot({ path: screenshotPath('488-binary-no-preview') })
})

test('超过上限的文件只显示信息、没有输入框：文本 1MB、图片 10MB（TK-37）', async () => {
  const { window } = app
  writeFileSync(join(app.env.repoPath, 'big.txt'), `x${'x'.repeat(1024 * 1024)}`)
  writeFileSync(join(app.env.repoPath, 'docs', 'huge.png'), Buffer.alloc(10 * 1024 * 1024 + 16, 7))
  await window.reload()
  await expect(window.locator('.composer textarea')).toBeVisible({ timeout: 30_000 })
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  await window.locator('[data-path="big.txt"]').click()
  await expect(window.getByTestId('file-info-only')).toContainText('超过文本预览上限')
  await expect(window.getByTestId('file-reply-input')).toHaveCount(0)
  await window.locator('[data-path="docs/huge.png"]').click()
  await expect(window.getByTestId('file-info-only')).toContainText('超过图片预览上限')
  await expect(window.getByTestId('file-reply-input')).toHaveCount(0)
})

test('源码文件预览输入新建绑定讨论：详情切过去，主题区是只读代码视图；@ 补全列出源码文件并区分类型（TK-37）', async () => {
  const { window } = app
  // 未绑定过讨论的源码文件（src/code.ts 已被上面的用例绑定，点击会直接进讨论）；须提交到主工作分支，绑定后主题才直接显示文件内容
  writeFileSync(join(app.env.repoPath, 'src', 'more.ts'), 'export const flag = true\n')
  execFileSync('git', ['add', 'src/more.ts'], { cwd: app.env.repoPath, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'add more.ts'], { cwd: app.env.repoPath, stdio: 'ignore' })
  await window.reload()
  await expect(window.locator('.composer textarea')).toBeVisible({ timeout: 30_000 })
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  await expect(window.getByTestId('file-tree-error')).toHaveCount(0)
  await window.locator('[data-path="src/more.ts"]').click()
  await expect(window.getByTestId('file-code')).toBeVisible()
  await expect(window.getByTestId('file-reply-input')).toBeVisible()
  await window.getByTestId('file-reply-input').fill('看一下这个文件的结构')
  await window.getByTestId('file-reply-send').click()
  // 详情切到新建的讨论；topicFormat=text 的主题槽位是只读代码视图（不再是过渡期的自动摘要）
  await expect(window.getByTestId('discussion-meta-bar')).toBeVisible({ timeout: 30_000 })
  await expect(window.getByTestId('text-topic-box')).toBeVisible()
  await expect(window.getByTestId('text-topic-box')).toContainText('src/more.ts')
  await expect(window.getByTestId('text-topic-code')).toBeVisible()
  await window.screenshot({ path: screenshotPath('488-text-topic-code-view') })

  // 主入口 @ 补全：源码文件列出并带「文本」类型标签；「新建文件」项对非 md / html 路径
  await window.keyboard.press('Escape') // 关掉详情抽屉，别挡住主入口输入框
  await expect(window.getByTestId('detail-drawer')).toHaveCount(0)
  const input = window.locator('.composer textarea')
  await input.click()
  await input.pressSequentially('@src/')
  const picker = window.locator('.mention-picker')
  await expect(picker).toBeVisible()
  const item = picker.locator('.mention-item', { hasText: 'src/code.ts' })
  await expect(item).toContainText('文本')
  await input.pressSequentially('new.ts')
  await expect(picker).toContainText('新建文件 src/new.ts')
  await input.fill('')
})

test('CSV：接近 1MB 的文件过滤、排序的耗时（TK-614）', async () => {
  const { window } = app
  const rows = Array.from({ length: 45_000 }, (_, i) => `${i + 1},item-${i + 1},${(i * 7919) % 100_003}`)
  writeFileSync(join(app.env.repoPath, 'docs', 'big.csv'), `id,name,score\n${rows.join('\n')}\n`)
  execFileSync('git', ['add', 'docs/big.csv'], { cwd: app.env.repoPath, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'add big.csv'], { cwd: app.env.repoPath, stdio: 'ignore' })
  const t = await callAsArchitect('task_create', { title: '看大表', body: '## 背景\n见 `docs/big.csv`。\n\n## 要做什么\nx\n\n## 验收条件\ny', priority: 'P2', level: 4 })
  expect(t.isError, t.text).toBe(false)
  await window.keyboard.press('Escape')
  await window.getByTestId('panel-tab-board').click()
  await window.locator('.task-item', { hasText: '看大表' }).first().click()
  await drawer().getByTestId('task-body').locator('a[data-ref="file:docs/big.csv"]').click()
  const size = drawer().getByTestId('csv-size')
  await expect(size).toHaveText('45000 行数据 · 3 列')
  const timed = async (label: string, act: () => Promise<unknown>, done: () => Promise<unknown>): Promise<void> => {
    const from = Date.now()
    await act()
    await done()
    console.log(`[614] ${label}：${Date.now() - from} ms`)
  }
  const first = drawer().getByTestId('csv-table').locator('tbody tr').first()
  await timed('按数字列排序', () => drawer().getByTestId('csv-sort').nth(2).click(), () => expect(first.locator('td').nth(2)).toHaveText('0'))
  await timed('按文本列排序', () => drawer().getByTestId('csv-sort').nth(1).click(), () => expect(first.locator('td').nth(1)).toHaveText('item-1'))
  await timed('全表搜索', () => drawer().getByTestId('csv-search').fill('item-2999'), () => expect(size).toHaveText('匹配 11 / 45000 行 · 3 列'))
})
