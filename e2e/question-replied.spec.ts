import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 提问评论之后已有新回复的，不再算「待回答」（TK-407）：
 * 用户用文字回复后，右栏「待回答」角标消失、表单折叠成一行「已在后续回复中答复」；
 * agent 发了新提问时，旧提问折叠成「已被新的提问取代」。
 */

let app: AppInstance

const form = (id: string, prompt: string): string => `<!-- flagship-form ${JSON.stringify({ questions: [{ id, prompt, type: 'single', options: ['甲', '乙'] }] })} -->`
const entry = (at: string, who: string, body: string): string => `### ${at} · ${who}\n\n${body}\n`
const doc = (id: string, title: string, body: string): string =>
  ['---', `id: ${id}`, `title: ${JSON.stringify(title)}`, 'status: needs-user', 'createdBy: e2e', 'subscribers: []', 'linkedDocs: []', 'createdAt: 2026-12-01T01:00:00.000Z', 'updatedAt: 2026-12-01T02:00:00.000Z', '---', '', body, ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  const dir = join(app.env.dataDir, 'projects', 'replied', 'discussions')
  mkdirSync(dir, { recursive: true })
  // D-1：一条未回答的提问评论（用户随后用文字回复）
  writeFileSync(join(dir, 'D-1-reply.md'), doc('D-1', '文字回复讨论', `主题\n\n## 讨论记录\n\n${entry('2026-12-01 10:00', 'e2e-architect', `请选：\n\n${form('q1', '选哪个方案？')}`)}`))
  // D-2：两条提问评论，后一条取代前一条
  writeFileSync(join(dir, 'D-2-supersede.md'), doc('D-2', '被取代讨论', `主题\n\n## 讨论记录\n\n${entry('2026-12-01 10:00', 'e2e-architect', `第一问：\n\n${form('a', '旧问题？')}`)}\n${entry('2026-12-01 10:05', 'e2e-architect', `改问这个：\n\n${form('b', '新问题？')}`)}`))
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目并播种讨论：右栏显示待回答题数', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Replied', repoPath: app.env.repoPath })
  await window.reload()
  const d1 = window.locator('.discussion-item', { hasText: '文字回复讨论' })
  await expect(d1).toBeVisible({ timeout: 30_000 })
  await expect(d1.locator('[data-testid="pending-questions-tag"]')).toHaveText('待回答 1 题')
  // D-2：旧提问被取代，只算新提问的 1 题
  await expect(window.locator('.discussion-item', { hasText: '被取代讨论' }).locator('[data-testid="pending-questions-tag"]')).toHaveText('待回答 1 题')
  await window.screenshot({ path: screenshotPath('80-question-pending') })
})

test('用户文字回复后：待回答角标消失，表单折叠显示「已在后续回复中答复」，点开仍可补填', async () => {
  const { window } = app
  const d1 = window.locator('.discussion-item', { hasText: '文字回复讨论' })
  await d1.click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  const qc = drawer.locator('[data-testid="question-comment"]')
  await expect(qc).toHaveAttribute('data-qc', 'pending')
  await expect(drawer.locator('[data-testid="pending-banner"]')).toContainText('有 1 条待回答的提问')
  await drawer.getByPlaceholder(/^回复/).fill('我直接说：选甲')
  await drawer.getByRole('button', { name: /发送/ }).click()
  await expect(qc).toHaveAttribute('data-qc', 'replied', { timeout: 15_000 })
  await expect(qc.locator('[data-testid="question-comment-summary"]')).toHaveText('已在后续回复中答复')
  await expect(drawer.locator('[data-testid="pending-banner"]')).toHaveCount(0)
  await expect(d1.locator('[data-testid="pending-questions-tag"]')).toHaveCount(0)
  await expect(d1.locator('.tag-answered')).toBeVisible() // 讨论进入「已回答」
  await window.screenshot({ path: screenshotPath('81-question-replied') })
  // 点开后仍可补填并提交，提交后按已回答显示
  await qc.locator('[data-testid="question-comment-summary"]').click()
  await qc.locator('fieldset').nth(0).locator('input[type="radio"]').nth(0).check()
  await qc.getByRole('button', { name: /提交答复/ }).click()
  await expect(qc).toHaveAttribute('data-qc', 'answered', { timeout: 15_000 })
})

test('新提问取代旧提问：旧的折叠显示「已被新的提问取代」，新的仍待回答', async () => {
  const { window } = app
  await window.locator('[data-testid="detail-drawer"]').getByRole('button', { name: '关闭' }).click() // 上一个用例开着的详情面板
  await window.locator('.discussion-item', { hasText: '被取代讨论' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  const cards = drawer.locator('[data-testid="question-comment"]')
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0)).toHaveAttribute('data-qc', 'superseded')
  await expect(cards.nth(0).locator('[data-testid="question-comment-summary"]')).toHaveText('已被新的提问取代')
  await expect(cards.nth(1)).toHaveAttribute('data-qc', 'pending')
  await expect(drawer.locator('[data-testid="pending-banner"]')).toContainText('有 1 条待回答的提问')
  await window.screenshot({ path: screenshotPath('82-question-superseded') })
})
