import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论表单的选填题（TK-404）：一道必答单选 + 一道选填 text 题，只答必答题就能提交；
 * 选填题题干带「（选填）」、没作答不标红；提交后的答复里选填题显示「（未作答）」，已作答表单只读回显。
 */

let app: AppInstance

const questions = [
  { id: 'q1', prompt: '选哪个方案', type: 'single', options: ['方案甲', '方案乙'] },
  { id: 'q2', prompt: '还有补充吗', type: 'text', optional: true }
]
const body = ['选哪个方案', '', `<!-- flagship-form ${JSON.stringify({ questions })} -->`, '', '## 讨论记录', ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  const projectDir = join(app.env.dataDir, 'projects', 'zeta')
  mkdirSync(join(projectDir, 'discussions'), { recursive: true })
  writeFileSync(
    join(projectDir, 'discussions', 'D-1-seed.md'),
    ['---', 'id: "D-1"', 'title: "选填题表单"', 'status: "needs-user"', 'createdBy: "e2e"', 'subscribers: ["e2e"]', 'linkedDocs: []', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', body].join('\n')
  )
  writeFileSync(join(projectDir, 'events.jsonl'), `${JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', actor: 'e2e', kind: 'question_to_user', ref: 'D-1', text: '选填题表单' })}\n`)
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Zeta', async () => {
  await createProjectViaUi(app.window, { name: 'Zeta', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Zeta')
})

test('只答必答题就能提交：选填题标「（选填）」不标红，提交后回显', async () => {
  const { window } = app
  const card = window.locator('[data-testid="question-card"]', { has: window.locator('[data-testid="discussion-form"]') }).first()
  await expect(card).toBeVisible({ timeout: 30_000 })
  const submit = card.getByRole('button', { name: /提交答复/ })
  const qs = card.locator('[data-testid="form-question"]')
  await expect(qs.nth(1)).toContainText('（选填）')
  await expect(submit).toBeDisabled()
  await expect(card).toContainText('必答题都答完才能提交')
  await expect(qs.nth(0)).toHaveAttribute('data-missing', 'true')
  await expect(qs.nth(1)).not.toHaveAttribute('data-missing', 'true')
  await window.screenshot({ path: screenshotPath('34-form-optional-before') })

  await card.locator('input[type="radio"]').first().check()
  await expect(submit).toBeEnabled()
  await expect(card).not.toContainText('必答题都答完才能提交')
  await submit.click()
  // 提交后提问卡片收起为「已回答」；答复正文里选填题显示「（未作答）」，题号对应不变
  await expect(card).toHaveCount(0, { timeout: 20_000 })
  await expect(window.locator('[data-testid="timeline"], body').first()).toContainText('已回答')
  await expect
    .poll(() => readFileSync(join(app.env.dataDir, 'projects', 'zeta', 'discussions', 'D-1-seed.md'), 'utf8'))
    .toMatch(/1\. 选哪个方案：选 A（方案甲）\n2\. 还有补充吗：（未作答）/)
  await window.screenshot({ path: screenshotPath('35-form-optional-submitted') })
})
