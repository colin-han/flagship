import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 建项目助手（D-96 场景一，TK-472 / TK-478）：「＋ 新项目」默认进入助手 → 选仓库 → 聊天框立即显示开场介绍与示例
 * → 助手（stub，stream-json）经 setup_* MCP 工具写预览并回复 → 用户发消息 / 在预览里改一条任务
 * → 在对话里说「创建项目」，助手调 setup_create → 切到新项目，看板有 D-1（需求初稿）与首批话题 / 任务，助手会话文件已清理。
 * claude 是 stub（e2e/helpers/stubChat.mjs）：按助手的 MCP 配置真实调用 setup_* 工具，走的是同一条服务端路径。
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

test('建项目助手：开场介绍 → 聊天 → 改一条任务 → 在对话里创建项目，看板有首批话题与任务', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  const assistant = page.getByTestId('setup-assistant')
  await expect(assistant).toBeVisible()
  await page.getByTestId('setup-repo-input').fill(app.env.repoPath)
  await page.getByTestId('setup-start').click()

  // 开场介绍与示例立即显示（不等模型），没有终端
  const intro = page.getByTestId('setup-intro')
  await expect(intro).toBeVisible()
  await expect(intro).toContainText('创建项目')
  await expect(page.getByTestId('setup-example')).toHaveCount(3)
  await expect(page.locator('.xterm')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('150-setup-assistant-intro'), fullPage: true })

  // 助手读完仓库：写好预览，并回复一段 Markdown
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const id = (await assistant.getAttribute('data-setup-id')) ?? ''
  const replies = page.getByTestId('setup-msg-assistant')
  await expect(replies.first()).toContainText('已在右侧预览里拟好')
  await expect(replies.first().locator('strong')).toHaveText('e2e 测试仓库')
  await expect(page.getByTestId('setup-name')).toHaveValue('Chat Demo')
  await expect(page.getByTestId('setup-main-branch')).toHaveValue('main')
  const preview = page.getByTestId('setup-preview')
  await expect(preview.getByTestId('setup-discussion')).toHaveCount(1)
  const tasks = preview.getByTestId('setup-task')
  await expect(tasks).toHaveCount(1)

  // 点示例发消息：出现用户气泡与新的助手回复；Shift+Enter 换行，Enter 发送
  await page.getByTestId('setup-example').first().click()
  await expect(page.getByTestId('setup-msg-user')).toHaveCount(1)
  await expect(replies).toHaveCount(2)
  await expect(replies.nth(1)).toContainText('收到：先帮我看看这个仓库是做什么的')
  const input = page.getByTestId('setup-input')
  await input.fill('第一行')
  await input.press('Shift+Enter')
  await input.pressSequentially('第二行')
  await expect(input).toHaveValue('第一行\n第二行')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(page.getByTestId('setup-msg-user').nth(1)).toContainText('第二行')
  await expect(replies).toHaveCount(3)

  // 用户在预览里改任务：标题与级别
  await tasks.first().getByTestId('setup-item-edit').click()
  const editing = preview.locator('.setup-item.editing')
  await editing.getByTestId('setup-item-title').fill('搭项目骨架（含 CI）')
  await editing.getByTestId('setup-item-level').selectOption('3')
  await editing.getByRole('button', { name: '保存' }).click()
  await expect(tasks.first()).toContainText('搭项目骨架（含 CI）')
  await expect(tasks.first()).toContainText('P0 · L3')
  // 预览里有 worker 数量（TK-619）：改一下能写进草案，非法值不让创建
  const middle = preview.getByTestId('worker-count-M')
  await expect(middle).toHaveValue('2')
  await middle.fill('9')
  await expect(page.getByTestId('setup-create')).toBeDisabled()
  await middle.fill('1')
  await expect(page.getByTestId('setup-create')).toBeEnabled()
  await preview.getByTestId('worker-counts').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('152-setup-assistant-worker-counts'), fullPage: true })
  await middle.fill('2')
  await expect(preview.getByRole('alert')).toHaveCount(0)
  await expect(page.getByTestId('setup-create')).toBeEnabled()
  await page.screenshot({ path: screenshotPath('151-setup-assistant-chat'), fullPage: true })

  // 在对话里让助手创建：助手调 setup_create，走与按钮相同的路径，成功后切到新项目
  await input.fill('没问题，创建项目')
  await input.press('Enter')
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Chat Demo')

  // 看板：D-1 是需求初稿，D-2 是首批话题；任务是用户改过的那一条
  const board = await page.evaluate(async () => {
    const api = (globalThis as unknown as { flagship: { listDiscussions(): Promise<{ id: string; title: string; body: string }[]>; listTasks(): Promise<{ id: string; title: string; priority: string; level?: number; status: string }[]> } }).flagship
    return { discussions: await api.listDiscussions(), tasks: await api.listTasks() }
  })
  expect(board.discussions.map((d) => [d.id, d.title])).toEqual([
    ['D-1', 'requirement'],
    ['D-2', '技术选型']
  ])
  expect(board.discussions[0].body).toContain('# 需求初稿')
  expect(board.tasks.map((t) => [t.title, t.priority, t.level])).toEqual([['搭项目骨架（含 CI）', 'P0', 3]])

  // 助手会话名记进项目配置（成本归属 TK-475），助手会话文件已删除
  const cfg = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'chat-demo', 'project.json'), 'utf8')) as { setupAssistantSession?: string; goal: string }
  expect(cfg.setupAssistantSession).toMatch(/^flagship-dev-setup-/)
  expect(cfg.goal).toBe('在聊天里建的演示项目')
  await expect.poll(() => existsSync(join(app.env.dataDir, 'setup', id))).toBe(false)
  await page.screenshot({ path: screenshotPath('152-setup-assistant-created'), fullPage: true })

  // 创建对话留档（TK-520）：项目数据目录里有 setup-chat.json（只含可见文本与工具名）；主入口时间线最顶部有折叠的「项目创建对话」卡片
  const chatFile = join(app.env.dataDir, 'projects', 'chat-demo', 'setup-chat.json')
  await expect.poll(() => existsSync(chatFile)).toBe(true) // 创建流程收尾时才写（窗口切到新项目之后）
  const saved = JSON.parse(readFileSync(chatFile, 'utf8')) as { slug: string; messages: { role: string; text: string }[] }
  expect(saved.slug).toBe('chat-demo')
  expect(saved.messages.some((m) => m.role === 'user' && m.text.includes('第二行'))).toBe(true)
  expect(saved.messages.some((m) => m.role === 'tool')).toBe(true)
  const card = page.getByTestId('setup-chat-card')
  await expect(card).toBeVisible()
  await expect(card.getByTestId('setup-chat-card-toggle')).toContainText('项目创建对话 · ')
  await expect(card.getByTestId('setup-chat-card-body')).toHaveCount(0) // 默认折叠
  expect(await page.getByTestId('timeline').evaluate((el) => (el.firstElementChild as HTMLElement | null)?.getAttribute('data-testid'))).toBe('setup-chat-card') // 在最顶部
  await card.getByTestId('setup-chat-card-toggle').click()
  await expect(card.getByTestId('setup-chat-card-msg-user').filter({ hasText: '第二行' })).toBeVisible()
  await expect(card.getByTestId('setup-chat-card-msg-assistant').first()).toContainText('已在右侧预览里拟好')
  await page.screenshot({ path: screenshotPath('153-setup-chat-card'), fullPage: true })
})

test('建项目助手：随时切到手动表单并带上仓库；取消即清理助手', async () => {
  const page = app.window
  // 左栏「＋ 新项目」在新窗口打开（TK-299）
  const opened = app.electronApp.waitForEvent('window')
  await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const win = await opened
  await win.waitForLoadState('domcontentloaded')
  const assistant = win.getByTestId('setup-assistant')
  await expect(assistant).toBeVisible({ timeout: 30_000 })
  await win.getByTestId('setup-repo-input').fill(app.env.repoPath)
  await win.getByTestId('setup-start').click()
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const id = (await assistant.getAttribute('data-setup-id')) ?? ''
  expect(existsSync(join(app.env.dataDir, 'setup', id))).toBe(true)

  await win.getByTestId('setup-manual').click()
  const form = win.locator('form.new-project')
  await expect(form).toBeVisible()
  await expect(form.locator('input[placeholder="~/projects/demo"]')).toHaveValue(app.env.repoPath)
  // 切走即结束助手、删除会话文件
  await expect.poll(() => existsSync(join(app.env.dataDir, 'setup', id))).toBe(false)

  // 手动表单可以切回助手，仓库一并带回
  await win.getByTestId('new-project-use-assistant').click()
  await expect(win.getByTestId('setup-repo-input')).toHaveValue(app.env.repoPath)
  await win.getByTestId('setup-start').click()
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const id2 = (await assistant.getAttribute('data-setup-id')) ?? ''
  await win.getByTestId('setup-cancel').click()
  await expect(assistant).toHaveCount(0)
  await expect.poll(() => existsSync(join(app.env.dataDir, 'setup', id2))).toBe(false)
})
