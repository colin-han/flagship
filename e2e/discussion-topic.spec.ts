import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论主题增强（D-73，TK-383）：html 主题渲染（流式自动高度 / *.slide.html 固定 16:9 钉顶）、
 * 提问评论回答后自动收起、待回答提示与列表卡片「待回答 N 题」。
 */

let app: AppInstance

const form = (questions: Array<{ id: string; prompt: string; options: string[] }>): string =>
  `<!-- flagship-form ${JSON.stringify({ questions: questions.map((q) => ({ ...q, type: 'single' })) })} -->`

const QS = [
  { id: 'q1', prompt: '选哪个方案？', options: ['方案甲', '方案乙'] },
  { id: 'q2', prompt: '何时发布？', options: ['本周', '下周'] }
]

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

const FLOW_HTML = '<!doctype html><html><head><title>流式</title></head><body style="margin:0"><h1>流式主题</h1><div id="tall" style="height:900px;background:#def">内容很高</div></body></html>'
const SLIDE_HTML = '<!doctype html><html><head><title>幻灯片</title></head><body style="margin:0;background:#fed"><h1>固定 16:9 主题</h1></body></html>'

function seed(): void {
  const dir = join(app.env.dataDir, 'projects', 'omega', 'discussions')
  mkdirSync(dir, { recursive: true })
  const meta = (id: string, title: string, extra: Record<string, string | number> = {}): Record<string, string | number | string[]> => ({
    id,
    title,
    status: 'needs-user',
    createdBy: 'omega-architect',
    subscribers: ['omega-architect'],
    linkedDocs: [],
    createdAt: '2026-12-01T01:00:00.000Z',
    updatedAt: '2026-12-01T02:00:00.000Z',
    ...extra
  })
  const entry = (at: string, who: string, body: string): string => `### ${at} · ${who}\n\n${body}\n`
  // D-21：流式 html 主题 + 一条未回答的提问评论（2 题）
  writeFileSync(join(dir, 'D-21-flow.md'), doc(meta('D-21', '流式 html 主题', { topicFormat: 'html' }), `流式主题摘要\n\n## 讨论记录\n\n${entry('2026-12-01 10:00', 'omega-architect', `请确认：\n\n${form(QS)}`)}`))
  mkdirSync(join(dir, 'D-21', 'topic'), { recursive: true })
  writeFileSync(join(dir, 'D-21', 'topic', 'index.html'), FLOW_HTML)
  // D-22：固定 16:9 主题（index.slide.html）+ 很长的讨论记录
  const many = Array.from({ length: 14 }, (_, i) => entry(`2026-12-01 11:${String(10 + i)}`, 'omega-architect', `第 ${i + 1} 条留言\n\n${'内容 '.repeat(60)}`)).join('\n')
  writeFileSync(join(dir, 'D-22-slide.md'), doc(meta('D-22', '固定比例 html 主题', { topicFormat: 'html', status: 'discussing' }), `幻灯片摘要\n\n## 讨论记录\n\n${many}`))
  mkdirSync(join(dir, 'D-22', 'topic'), { recursive: true })
  writeFileSync(join(dir, 'D-22', 'topic', 'index.slide.html'), SLIDE_HTML)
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

test('创建项目 Omega 并播种讨论', async () => {
  await createProjectViaUi(app.window, { name: 'Omega', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Omega')
  seed()
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '流式 html 主题' })).toBeVisible({ timeout: 30_000 })
})

test('列表卡片显示「待回答 N 题」；流式 html 主题渲染且高度随内容变化；有待回答提示', async () => {
  const { window } = app
  const item = window.locator('.discussion-item', { hasText: '流式 html 主题' })
  await expect(item.locator('[data-testid="pending-questions-tag"]')).toHaveText('待回答 2 题')
  await item.click()
  const frame = window.locator('[data-testid="topic-frame-flow"]')
  await expect(frame).toBeVisible()
  await expect(window.locator('[data-testid="topic-box"]')).toHaveAttribute('data-layout', 'flow')
  // 内容高 900px：iframe 高度收到上报后至少接近内容高度（没有内部滚动条）
  await expect.poll(async () => (await frame.boundingBox())?.height ?? 0, { timeout: 15_000 }).toBeGreaterThan(850)
  await expect(window.frameLocator('[data-testid="topic-frame-flow"]').locator('h1')).toHaveText('流式主题')
  await expect(window.locator('[data-testid="pending-banner"]')).toContainText('有 1 条待回答的提问')
  await window.screenshot({ path: screenshotPath('92-topic-html-flow') })
})

test('提问评论回答后自动收起成一行摘要，待回答提示消失', async () => {
  const { window } = app
  const qc = window.locator('[data-testid="question-comment"]')
  await expect(qc).toHaveAttribute('data-qc', 'pending')
  await expect(qc.locator('[data-testid="discussion-form"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('93-question-comment-pending') })
  await qc.locator('fieldset').nth(0).locator('input[type="radio"]').nth(0).check()
  await qc.locator('fieldset').nth(1).locator('input[type="radio"]').nth(1).check()
  await qc.getByRole('button', { name: /提交答复/ }).click()
  await expect(qc).toHaveAttribute('data-qc', 'answered', { timeout: 15_000 })
  await expect(qc.locator('[data-testid="question-comment-summary"]')).toContainText('✓ 已回答 2 题：q1 A · q2 B')
  await expect(window.locator('[data-testid="pending-banner"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('94-question-comment-collapsed') })
  // 点开后显示原题与答案
  await qc.locator('[data-testid="question-comment-summary"]').click()
  await expect(qc.locator('[data-testid="discussion-form"]')).toHaveAttribute('data-answered', 'true')
})

test('*.slide.html 主题固定 16:9 钉在详情顶部，讨论区单独滚动；分隔条可拖动', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '固定比例 html 主题' }).click()
  const box = window.locator('[data-testid="topic-box"]')
  await expect(box).toHaveAttribute('data-layout', 'fixed-16:9')
  const frame = window.locator('[data-testid="topic-frame-fixed"]')
  await expect(frame).toBeVisible()
  const fb = await frame.boundingBox()
  expect(fb).not.toBeNull()
  expect(Math.abs((fb as { width: number }).width / (fb as { height: number }).height - 16 / 9)).toBeLessThan(0.05)
  const before = await box.boundingBox()
  // 讨论区自己滚动，主题位置不变
  await window.locator('.drawer-scroll').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect.poll(async () => window.locator('.drawer-scroll').evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  const after = await box.boundingBox()
  expect(after?.y).toBe(before?.y)
  await window.screenshot({ path: screenshotPath('95-topic-html-fixed-pinned') })
  // 拖动分隔条：上限变小，主题高度随之缩小
  const divider = window.locator('[data-testid="topic-divider"]')
  const db = (await divider.boundingBox()) as { x: number; y: number; width: number; height: number }
  await window.mouse.move(db.x + db.width / 2, db.y + db.height / 2)
  await window.mouse.down()
  await window.mouse.move(db.x + db.width / 2, db.y - 150, { steps: 5 })
  await window.mouse.up()
  await expect.poll(async () => ((await frame.boundingBox())?.height ?? 0) < ((fb as { height: number }).height - 40)).toBe(true)
})
