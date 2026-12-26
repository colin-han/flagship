import { expect, test, type Locator } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 一键复制（TK-569）：代码块、mermaid、时间线消息、讨论主题与回复。
 * 剪贴板接口换成页面内的记录器，不读写系统剪贴板。
 */

let app: AppInstance

const LONG_LINE = `const endpoint = '${'segment/'.repeat(40)}'`
const CODE = `function demo() {\n\n  ${LONG_LINE}\n    return endpoint\n}`
const DIAGRAM = 'graph TD\n  A --> B'
const AGENT_TEXT = `结果如下：\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\n\`\`\`mermaid\n${DIAGRAM}\n\`\`\``
const USER_TEXT = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行需求说明`).join('\n\n')
const TOPIC = '## 要定的事\n\n- 方案 **甲**\n- 方案乙\n\n```sh\nls -la\n```'
const REPLY = ['第一段回复', '> 引用', ...Array.from({ length: 8 }, (_, i) => `第 ${i + 2} 段回复`)].join('\n\n')

const event = (seq: number, kind: string, actor: string, text: string): string => JSON.stringify({ seq, ts: `2026-01-01T00:0${seq}:00.000Z`, actor, kind, text })

const doc = (meta: Record<string, string | string[]>, body: string): string => ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

const meta = (id: string, title: string, extra: Record<string, string> = {}): Record<string, string | string[]> => ({
  id,
  title,
  status: 'discussing',
  createdBy: 'lambda-architect',
  subscribers: ['lambda-architect'],
  linkedDocs: [],
  createdAt: '2026-12-01T01:00:00.000Z',
  updatedAt: '2026-12-01T02:00:00.000Z',
  ...extra
})

function seedDiscussions(): void {
  const dir = join(app.env.dataDir, 'projects', 'lambda', 'discussions')
  mkdirSync(join(dir, 'D-32', 'topic'), { recursive: true })
  const log = ['## 讨论记录', '', '### 2026-12-01 10:00 · lambda-architect', '', REPLY, '', '### 2026-12-01 10:05 · user', '', '收到。', ''].join('\n')
  writeFileSync(join(dir, 'D-31-copy.md'), doc(meta('D-31', '复制播种讨论'), `${TOPIC}\n\n${log}`))
  writeFileSync(join(dir, 'D-32-html.md'), doc(meta('D-32', '网页主题播种讨论', { topicFormat: 'html' }), '网页主题摘要\n\n## 讨论记录\n\n'))
  writeFileSync(join(dir, 'D-32', 'topic', 'index.html'), '<!doctype html><html><head><style>h1{color:red}</style></head><body><h1>页面标题</h1><p>正文<b>内容</b></p><script>window.x = 1</script></body></html>')
}

test.beforeAll(async () => {
  app = await launchApp()
  const projectDir = join(app.env.dataDir, 'projects', 'lambda')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(
    join(projectDir, 'events.jsonl'),
    `${[event(1, 'user_input', 'user', USER_TEXT), event(2, 'message_to_user', 'lambda-architect', AGENT_TEXT), event(3, 'question_to_user', 'lambda-architect', '选哪个方案？'), event(4, 'session_start', 'flagship', '会话启动')].join('\n')}\n`
  )
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const copied = (): Promise<string[]> => app.window.evaluate(() => (window as unknown as { copied: string[] }).copied)

/** 点一下复制按钮，返回写进（替身）剪贴板的内容，并确认出现「已复制」。 */
async function copyBy(button: Locator): Promise<string> {
  const before = (await copied()).length
  await button.click()
  await expect(button).toHaveText('已复制')
  await expect.poll(async () => (await copied()).length).toBe(before + 1)
  return (await copied()).at(-1) as string
}

/** 等按钮从「已复制」恢复后截图（app 只有深色主题）。 */
async function shoot(name: string): Promise<void> {
  await expect(app.window.locator('[data-testid="copy-button"]', { hasText: '已复制' })).toHaveCount(0)
  await app.window.screenshot({ path: screenshotPath(name) })
}

test('创建项目并换掉剪贴板接口', async () => {
  await createProjectViaUi(app.window, { name: 'Lambda', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Lambda')
  seedDiscussions()
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '复制播种讨论' })).toBeVisible({ timeout: 30_000 })
  await app.window.evaluate(() => {
    const w = window as unknown as { copied: string[] }
    w.copied = []
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (t: string) => void w.copied.push(t) })
  })
})

test('时间线：消息、代码块、mermaid 各自复制原文；状态事件没有按钮', async () => {
  const { window } = app
  const agent = window.locator('#ev-2')
  expect(await copyBy(window.locator('#ev-1').getByRole('button', { name: '复制这条消息' }))).toBe(USER_TEXT)
  expect(await copyBy(agent.getByRole('button', { name: '复制这条消息' }))).toBe(AGENT_TEXT)
  expect(await copyBy(window.locator('#ev-3').getByRole('button', { name: '复制这条消息' }))).toBe('选哪个方案？')
  expect(await copyBy(agent.getByRole('button', { name: '复制代码' }))).toBe(CODE)
  expect(await copyBy(agent.getByRole('button', { name: '复制 mermaid 源码' }))).toBe(DIAGRAM)
  await expect(window.locator('[data-testid="copy-button"]').first()).toBeVisible()
  await expect(window.locator('.event', { hasText: '会话启动' }).getByRole('button', { name: '复制这条消息' })).toHaveCount(0)
  // 外层没有被触发：没有进入回复状态，也没有打开详情
  await expect(window.locator('[data-testid="reply-bar"]')).toHaveCount(0)
  await expect(window.locator('.drawer')).toHaveCount(0)

  // 长代码横向滚动时按钮位置不动
  const pre = agent.locator('.code-block > pre')
  const button = agent.getByRole('button', { name: '复制代码' })
  await pre.scrollIntoViewIfNeeded()
  const before = await button.boundingBox()
  await pre.evaluate((el) => {
    el.scrollLeft = el.scrollWidth
  })
  expect(await pre.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)
  expect(await button.boundingBox()).toEqual(before)
  await shoot('99-copy-timeline')
})

test('讨论详情：主题和回复各自复制，折叠状态不变', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '复制播种讨论' }).click()
  const log = window.locator('[data-testid="discussion-log"]')
  expect(await copyBy(log.getByRole('button', { name: '复制主题' }))).toBe(TOPIC)
  expect(await copyBy(log.getByRole('button', { name: '复制代码' }).first())).toBe('ls -la')

  const card = log.locator('[data-entry-index="0"]')
  // 长回复默认折叠：复制的仍是全文，折叠状态不变
  const toggle = card.locator('[data-testid="clamp-toggle"]')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(await copyBy(card.getByRole('button', { name: '复制这条回复' }))).toBe(REPLY)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await shoot('99-copy-discussion')

  // 换到另一种折叠状态再复制：内容仍是全文，状态不变；键盘激活同样不触发折叠
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const button = card.getByRole('button', { name: '复制这条回复' })
  const count = (await copied()).length
  await button.focus()
  await window.keyboard.press('Enter')
  await expect.poll(async () => (await copied()).length).toBe(count + 1)
  expect((await copied()).at(-1)).toBe(REPLY)
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  // 焦点停在复制按钮上时，Esc 照常收起详情
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="detail-drawer"]')).toHaveCount(0)
})

test('网页主题：复制页面上的文字，iframe 权限不变', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '网页主题播种讨论' }).click()
  const box = window.locator('[data-testid="topic-box"]')
  expect(await copyBy(box.getByRole('button', { name: '复制主题' }))).toBe('页面标题\n正文内容')
  await expect(box.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts')
})
