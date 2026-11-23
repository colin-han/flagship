import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论表单的建议项预选（TK-249）：主入口同时有两张含同一题号 q1 的提问卡片时，
 * 各自的建议项都要是选中状态，点其中一张不影响另一张（radio 的 name 不能只用题号，否则落进同一个浏览器 radio 组）。
 */

let app: AppInstance

const formBody = (question: string, recommended: number): string =>
  [
    question,
    '',
    `<!-- flagship-form ${JSON.stringify({ questions: [{ id: 'q1', prompt: question, type: 'single', options: ['选项甲', '选项乙', '选项丙'], recommended: [recommended] }] })} -->`,
    '',
    '## 讨论记录',
    ''
  ].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  // 播种两个等待用户回答的讨论（各带一张 q1 单选表单）和对应的 question_to_user 事件（主入口按事件渲染提问卡片）
  const projectDir = join(app.env.dataDir, 'projects', 'epsilon')
  mkdirSync(join(projectDir, 'discussions'), { recursive: true })
  const seeds = [
    { id: 'D-1', title: '第一张表单', recommended: 0 },
    { id: 'D-2', title: '第二张表单', recommended: 1 }
  ]
  const events: string[] = []
  seeds.forEach((s, i) => {
    writeFileSync(
      join(projectDir, 'discussions', `${s.id}-seed-${i + 1}.md`),
      ['---', `id: "${s.id}"`, `title: "${s.title}"`, 'status: "needs-user"', 'createdBy: "e2e"', 'subscribers: ["e2e"]', 'linkedDocs: []', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', formBody(s.title, s.recommended)].join('\n')
    )
    events.push(JSON.stringify({ seq: i + 1, ts: `2026-01-01T00:00:0${i}.000Z`, actor: 'e2e', kind: 'question_to_user', ref: s.id, text: s.title }))
  })
  writeFileSync(join(projectDir, 'events.jsonl'), `${events.join('\n')}\n`)
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Epsilon', async () => {
  await createProjectViaUi(app.window, { name: 'Epsilon', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Epsilon')
})

test('主入口两张同题号表单：各自的建议项都是预选，点一张不影响另一张', async () => {
  const { window } = app
  const cards = window.locator('[data-testid="question-card"]', { has: window.locator('[data-testid="discussion-form"]') })
  await expect(cards).toHaveCount(2, { timeout: 30_000 })
  const first = cards.filter({ hasText: '第一张表单' }).first()
  const second = cards.filter({ hasText: '第二张表单' }).first()
  const radios = (card: typeof first): ReturnType<typeof first.locator> => card.locator('input[type="radio"]')
  // 第一张建议项 0（选项甲），第二张建议项 1（选项乙）：两张同时可见，都应保持预选
  await expect(radios(first).nth(0)).toBeChecked()
  await expect(radios(second).nth(1)).toBeChecked()
  await window.screenshot({ path: screenshotPath('30-discussion-form-recommended') })
  // 点第一张的选项丙：第一张变化，第二张的预选不受影响
  await radios(first).nth(2).check()
  await expect(radios(first).nth(2)).toBeChecked()
  await expect(radios(first).nth(0)).not.toBeChecked()
  await expect(radios(second).nth(1)).toBeChecked()
  await window.screenshot({ path: screenshotPath('31-discussion-form-independent') })
})

/** 「其他」与其他选项一样是一行带选择框的选项，输入文字自动选中（TK-279）。 */
test('「其他」行带选择框：输入文字自动选中，替换之前所选', async () => {
  const { window } = app
  const first = window.locator('[data-testid="question-card"]', { has: window.locator('[data-testid="discussion-form"]') }).filter({ hasText: '第一张表单' }).first()
  const radios = first.locator('input[type="radio"]')
  const other = first.locator('.dform-other')
  // 自建前置：选中选项丙（不依赖上一用例的状态）；在「其他」输入 → 「其他」自动选中、选项丙取消（single 互斥）
  await expect(radios).toHaveCount(4) // 3 个选项 + 「其他」行
  await radios.nth(2).check()
  await expect(radios.nth(2)).toBeChecked()
  await other.fill('自定义方案')
  await expect(radios.nth(3)).toBeChecked()
  await expect(radios.nth(2)).not.toBeChecked()
  // 清空输入不取消「其他」的选中
  await other.fill('')
  await expect(radios.nth(3)).toBeChecked()
  await window.screenshot({ path: screenshotPath('32-discussion-form-other') })
})
