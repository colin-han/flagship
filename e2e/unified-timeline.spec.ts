import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { architectCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'

/** 统一时间线（TK-561）：主时间线与讨论、任务、计划任务、Monitor 的详情显示同一批消息。 */

// 建项目时自动建了 D-1，这里的讨论从 D-2 开始；后面的用例接着前面的状态做，前面失败就不用再跑
test.describe.configure({ mode: 'serial' })

let app: AppInstance
const SLUG = 'rho'
const call = (name: string, args: Record<string, unknown>): Promise<string> => architectCall(app, SLUG, name, args)
const main = (): Locator => app.window.locator('[data-testid="timeline"]')
const drawer = (): Locator => app.window.locator('[data-testid="detail-drawer"]')
const group = (object: string): Locator => main().locator(`[data-testid="object-group"][data-object="${object}"]`)
const openDiscussion = (title: string): Promise<void> => app.window.locator('.discussion-item', { hasText: title }).click()
const QUESTIONS = [{ id: 'q1', prompt: '选哪个', type: 'single', options: ['方案甲', '方案乙'] }]

/** 深色与系统浅色各一张（应用界面只有深色，浅色设置只影响代码高亮与 mermaid） */
async function shoot(name: string): Promise<void> {
  await app.window.screenshot({ path: screenshotPath(name) })
  await app.window.emulateMedia({ colorScheme: 'light' })
  await app.window.screenshot({ path: screenshotPath(`${name}-light`) })
  await app.window.emulateMedia({ colorScheme: 'dark' })
}

async function closeDrawer(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(drawer()).toHaveCount(0)
}
async function sendMain(text: string): Promise<void> {
  const ta = app.window.locator('.composer textarea')
  await ta.fill(text)
  await ta.press('Meta+Enter')
  await expect(ta).toHaveValue('')
}

test.beforeAll(async () => {
  app = await launchApp()
  await app.window.evaluate(() => {
    const w = window as unknown as { copied: string[] }
    w.copied = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void w.copied.push(t) } })
  })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('准备：项目、计划任务、Monitor、讨论与任务', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Rho', repoPath: app.env.repoPath })
  const dir = join(app.env.dataDir, 'projects', SLUG, 'schedulers')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'S-1-weekly.md'), ['---', 'id: "S-1"', 'name: "weekly"', 'title: "每周报告"', 'enabled: false', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', 'cron: "0 4 * * 0"', 'task:', '  title: "每周报告"', '  priority: "P2"', 'skipIfOpen: true', '---', '', '生成报告。', '', '## 运行记录', ''].join('\n'))
  await page.getByRole('button', { name: '新增 Monitor' }).click()
  const form = page.locator('[data-testid="new-monitor-form"]')
  await form.locator('[data-testid="monitor-name-input"]').fill('日志监视')
  await form.locator('textarea').nth(0).fill('echo hi')
  await form.locator('textarea').nth(1).fill('出现 ERROR 就建任务')
  await form.getByRole('button', { name: /创建|新增|保存/ }).first().click()
  await expect(page.locator('.monitor-row').first()).toBeVisible()
  await call('discussion_create', { title: '往返讨论', body: '主题正文', needsUser: false })
  await call('task_create', { title: '示例任务', body: '## 背景\n\n示例', priority: 'P1', level: 3, discussions: ['D-2'] })
  await expect(page.locator('.scheduler-row').first()).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.discussion-item', { hasText: '往返讨论' })).toBeVisible()
})

test('讨论里回复 → 主时间线显示内容，只出现一次；长回复原地展开', async () => {
  const page = app.window
  await openDiscussion('往返讨论')
  await drawer().getByPlaceholder(/^回复/).fill('在讨论里说的一句')
  await drawer().getByRole('button', { name: /发送/ }).click()
  await expect(drawer().locator('[data-testid="entry-card"]', { hasText: '在讨论里说的一句' })).toBeVisible()
  await expect(drawer().locator('[data-testid="object-tag"]', { hasText: 'D-2' })).toHaveCount(0) // 面板里不显示自己的标签
  const long = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行说明`).join('\n\n')
  await call('discussion_reply', { id: 'D-2', body: long })
  await closeDrawer(page)
  await expect(main().getByText('在讨论里说的一句')).toHaveCount(1)
  const row = group('D-2').locator('.event', { hasText: '第 1 行说明' })
  await expect(row).toHaveCount(1)
  const folded = (await row.boundingBox())?.height ?? 0
  await row.locator('[data-testid="clamp-toggle"]').click()
  await expect.poll(async () => (await row.boundingBox())?.height ?? 0).toBeGreaterThan(folded * 2)
  await row.locator('[data-testid="clamp-toggle"]').click()
  await shoot('561-main-grouped')
})

test('主时间线 @D-n → 讨论里出现；正文带 @D-2，不重复成标签', async () => {
  const page = app.window
  const ta = page.locator('.composer textarea')
  await ta.click()
  await ta.pressSequentially('@D-2')
  await page.locator('.mention-item', { hasText: 'D-2' }).first().click()
  await ta.pressSequentially('主入口说的一句')
  await ta.press('Meta+Enter')
  const bubble = main().locator('.event.ev-user', { hasText: '主入口说的一句' })
  await expect(bubble.locator('.event-md')).toContainText('@D-2 主入口说的一句')
  await expect(bubble.locator('[data-testid="object-tag"]')).toHaveCount(0)
  await openDiscussion('往返讨论')
  await expect(drawer().locator('[data-testid="entry-card"]', { hasText: '主入口说的一句' })).toBeVisible()
  // 事件默认折叠；关联任务的事件也在这里，它的留言不在
  await call('task_comment', { id: 'TK-1', body: '任务里的留言' })
  await expect(drawer().locator('[data-testid="event-group"]').first()).toBeVisible()
  await expect(drawer().getByText('任务里的留言')).toHaveCount(0)
  await shoot('561-detail-discussion')
  await closeDrawer(page)
  await expect(group('TK-1')).toContainText('任务里的留言')
})

test('主时间线点「回复」讨论里的话：正文不出现 @，用标签；组内的消息也带标签', async () => {
  const page = app.window
  await call('discussion_reply', { id: 'D-2', body: '等你回复的一句' })
  const theirs = main().locator('.event', { hasText: '等你回复的一句' }).first()
  await expect(theirs.locator('[data-testid="object-tag"]', { hasText: 'D-2' })).toBeVisible()
  await theirs.hover()
  await theirs.locator('[data-testid="reply-btn"]').click()
  await sendMain('点回复发的一句')
  const mine = group('D-2').locator('.event.ev-user', { hasText: '点回复发的一句' })
  await expect(mine).toHaveCount(1)
  await expect(mine.locator('.event-md')).not.toContainText('@D-2')
  await expect(mine.locator('[data-testid="object-tag"]', { hasText: 'D-2' })).toBeVisible()
  await openDiscussion('往返讨论')
  await expect(drawer().locator('[data-testid="entry-card"]', { hasText: '点回复发的一句' })).not.toContainText('@D-2')
  await closeDrawer(page)
})

test('标签：点开所属对象并定位到这条消息', async () => {
  const page = app.window
  await sendMain('请看一下 @S-1 的时间')
  await call('question_to_user', { title: '标签来源讨论', body: '来自用户请求' })
  // 触发新对象的那条用户消息多一个所属对象标签
  const row = main().locator('.event.ev-user', { hasText: '的时间' })
  await expect(row).toHaveCount(1)
  await group('S-1').locator('.object-group-head').click()
  await expect(drawer().locator('[data-testid="scheduler-summary"]')).toBeVisible()
  await closeDrawer(page)
  await call('message_to_user', { markdown: '计划任务改好了', inputSeq: Number(await row.getAttribute('data-seq')) })
  const answer = main().locator('.event', { hasText: '计划任务改好了' })
  await expect(answer).toHaveCount(1)
  await page.locator('[data-testid="timeline-filter-object-toggle"]').click()
  await page.locator('[data-testid="timeline-object-search"]').fill('S-1')
  await page.locator('[data-testid="timeline-object-option"]').first().click()
  await page.keyboard.press('Escape')
  // 只看某个对象时没有分组，标签直接在消息角落
  await expect(main().getByText('在讨论里说的一句')).toHaveCount(0)
  const seq = await answer.getAttribute('data-seq')
  await answer.locator('[data-testid="object-tag"]', { hasText: 'S-1' }).click()
  await expect(drawer().locator(`[data-seq="${seq}"]`)).toBeInViewport()
  await expect(drawer().locator(`[data-seq="${seq}"]`)).toHaveClass(/reply-highlight/)
  await closeDrawer(page)
  await page.locator('[data-testid="timeline-filter-clear"]').click()
})

test('计划任务、Monitor、任务详情：发消息与回复往返，都能复制', async () => {
  const page = app.window
  const roundTrip = async (object: string, open: () => Promise<void>, shot: string): Promise<void> => {
    await open()
    await drawer().getByRole('tab', { name: '讨论' }).click()
    const ta = drawer().locator('[data-testid="object-message-input"]')
    await ta.fill(`给 ${object} 的消息`)
    await ta.press('Enter')
    const mine = drawer().locator('[data-testid="entry-card"]', { hasText: `给 ${object} 的消息` })
    await expect(mine).toBeVisible()
    await call('message_to_user', { markdown: `关于 ${object} 的回复`, inputSeq: Number(await mine.getAttribute('data-seq')) })
    const answer = drawer().locator('[data-testid="entry-card"]', { hasText: `关于 ${object} 的回复` })
    await expect(answer).toBeVisible()
    await answer.getByRole('button', { name: '复制这条回复' }).click()
    await expect.poll(() => page.evaluate(() => (window as unknown as { copied: string[] }).copied.at(-1))).toBe(`关于 ${object} 的回复`)
    await shoot(shot)
    await closeDrawer(page)
    await expect(group(object)).toContainText(`给 ${object} 的消息`)
    await expect(group(object)).toContainText(`关于 ${object} 的回复`)
  }
  await roundTrip('S-1', () => page.locator('.scheduler-row').first().click(), '561-detail-scheduler')
  await roundTrip('M-1', () => page.locator('.monitor-row').first().click(), '561-detail-monitor')

  await page.locator('.task-item', { hasText: 'TK-1' }).click()
  const box = drawer().getByPlaceholder(/^留言/)
  await box.fill('用户的留言')
  await box.press('Enter')
  const mine = drawer().locator('[data-testid="entry-card"]', { hasText: '用户的留言' })
  await expect(mine).toBeVisible()
  await mine.getByRole('button', { name: '复制这条回复' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied: string[] }).copied.at(-1))).toBe('用户的留言')
  await mine.scrollIntoViewIfNeeded()
  await shoot('561-detail-task')
  await closeDrawer(page)
  await expect(group('TK-1')).toContainText('用户的留言')
})

test('主时间线答题 → 讨论同步；另一边不能再答一次', async () => {
  const page = app.window
  await call('question_to_user', { title: '选方案', body: '请选择', questions: QUESTIONS })
  const card = main().locator('[data-testid="question-card"]', { hasText: '选方案' })
  await card.getByLabel('方案乙').check()
  await openDiscussion('选方案')
  // 没提交的选择两边一致
  await expect(drawer().getByLabel('方案乙')).toBeChecked()
  await closeDrawer(page)
  await card.getByRole('button', { name: /提交答复/ }).click()
  await expect(card.locator('[data-testid="discussion-form"]')).toHaveCount(0)
  await openDiscussion('选方案')
  await expect(drawer().getByText(/已回答 1 题/)).toBeVisible()
  await closeDrawer(page)
})

test('答题、往上看时来了新消息：草稿和画面都不动', async () => {
  const page = app.window
  for (let i = 0; i < 12; i++) await call('message_to_user', { markdown: `铺垫 ${i}\n\n第二段\n\n第三段` })
  await call('discussion_reply', { id: 'D-2', body: '请再选一次', questions: QUESTIONS, status: 'needs-user' })
  const form = group('D-2').locator('[data-testid="discussion-form"]')
  await form.getByLabel('方案甲').check()
  await form.locator('textarea').fill('写到一半')
  const top = async (l: Locator): Promise<number> => Math.round((await l.boundingBox())?.y ?? -1)
  const before = await top(form)
  for (let i = 0; i < 4; i++) await call('message_to_user', { markdown: `打扰 ${i}\n\n第二段` })
  await call('discussion_reply', { id: 'D-2', body: '又补充一句' })
  await expect(group('D-2')).toContainText('又补充一句')
  await expect(page.locator('[data-testid="timeline-fresh"]')).toBeVisible()
  expect(Math.abs((await top(form)) - before)).toBeLessThanOrEqual(1)
  await expect(form.locator('textarea')).toHaveValue('写到一半')
  await expect(form.locator('textarea')).toBeFocused()

  // 往上翻着看：同样不动，点「新消息」才回到底部
  await page.locator('.composer textarea').focus()
  const old = main().locator('.event', { hasText: '铺垫 2' })
  await old.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const at = await top(old)
  await call('discussion_reply', { id: 'D-2', body: '第三次补充' })
  await expect(page.locator('[data-testid="timeline-fresh"]')).toContainText('条新消息')
  await expect(group('D-2')).toContainText('第三次补充')
  expect(Math.abs((await top(old)) - at)).toBeLessThanOrEqual(1)
  await page.locator('[data-testid="timeline-fresh"]').click()
  await expect(group('D-2').locator('.event', { hasText: '第三次补充' })).toBeInViewport()
  await expect(page.locator('[data-testid="timeline-fresh"]')).toHaveCount(0)
})

test('带选择题的长回复：正文折叠，题目完整显示；展开收起不动草稿和画面', async () => {
  const body = Array.from({ length: 30 }, (_, i) => `背景 ${i + 1}`).join('\n\n')
  await call('discussion_reply', { id: 'D-2', body, questions: QUESTIONS, status: 'needs-user' })
  const row = group('D-2').locator('.event', { hasText: '背景 30' })
  const form = row.locator('[data-testid="discussion-form"]')
  const toggle = row.locator('[data-testid="clamp-toggle"]')
  await expect(toggle).toHaveText('展开全文')
  await form.getByLabel('方案乙').check()
  await form.locator('textarea').fill('还没提交')
  await expect(form.getByRole('button', { name: /提交答复/ })).toBeVisible()
  await row.evaluate((el) => el.scrollIntoView({ block: 'start' }))
  const top = async (): Promise<number> => Math.round((await row.boundingBox())?.y ?? -1)
  const height = async (): Promise<number> => (await row.boundingBox())?.height ?? 0
  const at = await top()
  const folded = await height()
  await shoot('580-question-folded')
  await toggle.click()
  await expect(toggle).toHaveText('收起')
  await expect.poll(height).toBeGreaterThan(folded + 200)
  expect(Math.abs((await top()) - at)).toBeLessThanOrEqual(1)
  await expect(form.getByLabel('方案乙')).toBeChecked()
  await expect(form.locator('textarea')).toHaveValue('还没提交')
  await toggle.click()
  await expect(toggle).toHaveText('展开全文')
  await expect.poll(height).toBeLessThan(folded + 2)
  await expect(form.getByLabel('方案乙')).toBeChecked()
  await expect(form.locator('textarea')).toHaveValue('还没提交')
})

test('按需加载：组内更早的消息、搜索没读到的消息', async () => {
  const page = app.window
  for (let i = 0; i < 6; i++) await call('discussion_reply', { id: 'D-2', body: `追加记录 ${i}` })
  const more = group('D-2').locator('[data-testid="object-group-more"]')
  await expect(more).toContainText(/前面还有 \d+ 条/)
  await more.click()
  await expect(group('D-2')).toContainText('追加记录 0')
  for (let i = 0; i < 160; i++) await call('message_to_user', { markdown: `填充消息 ${i}` })
  await page.reload()
  await expect(main().getByText('填充消息 159', { exact: true })).toBeInViewport({ timeout: 30_000 })
  await expect(main().getByText('铺垫 3')).toHaveCount(0)
  await expect(page.locator('[data-testid="timeline-more"]')).toBeAttached()
  await page.locator('[data-testid="timeline-search"]').fill('铺垫 3')
  await expect(page.locator('[data-testid="timeline-hit-count"]')).toHaveText('1 条结果')
  await page.locator('[data-testid="timeline-search"]').press('Enter')
  await expect(main().locator('.event.search-current', { hasText: '铺垫 3' })).toBeInViewport()
})

test('时间线模式：没有对象组，所属对象用标签', async () => {
  const page = app.window
  const setView = (view: 'timeline' | null): Promise<unknown> =>
    page.evaluate((v) => (window as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ mainEntryView: v }), view)
  await page.locator('[data-testid="timeline-search"]').fill('')
  await setView('timeline')
  await expect(main().locator('[data-testid="object-group"]')).toHaveCount(0)
  await call('discussion_reply', { id: 'D-2', body: '时间线模式里的一句' })
  const row = main().locator('.event', { hasText: '时间线模式里的一句' })
  await expect(row.locator('[data-testid="object-tag"]', { hasText: 'D-2' })).toBeVisible()
  await page.locator('[data-testid="timeline-fresh"]').click()
  await expect(row).toBeInViewport()
  await shoot('561-main-timeline')
  await setView(null)
  await expect(group('D-2')).toContainText('时间线模式里的一句')
})
