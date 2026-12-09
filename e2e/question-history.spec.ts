import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论问题陈述的修改记录（TK-297）：卡片上直接说明改了几次与最近原因；展开后是倒序时间线，
 * 默认显示「这次改了什么」（高亮差异）；讨论记录里的「更新了问题陈述」留言可跳到对应那次修改。
 */

let app: AppInstance

const V1 = '1. 方案 A 是否可行？\n2. 子问题 2 未解决\n3. 需要评估成本'
const V2 = '1. 方案 B 是否可行？\n2. 子问题 2 未解决\n3. 需要评估成本'
const V3 = '1. 方案 B 是否可行？\n2. 子问题 2 已解决\n3. 需要评估成本\n4. 新增：发布时间'

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
})

/** 播种一个带 3 个版本的讨论（项目创建之后写入，创建流程要求讨论目录为空）。 */
function seedDiscussion(): void {
  const dir = join(app.env.dataDir, 'projects', 'kappa', 'discussions')
  const hist = join(dir, 'history', 'D-9')
  mkdirSync(hist, { recursive: true })
  const log = [
    '## 讨论记录',
    '',
    '### 2026-11-24 09:50 · kappa-architect',
    '',
    '已修改问题陈述（v2）：方案 A 改为方案 B',
    '',
    '### 2026-11-24 10:05 · kappa-architect',
    '',
    '已修改问题陈述（v3）：子问题 2 已解决，补充发布时间',
    '',
    '### 2026-11-24 10:10 · user',
    '',
    '收到，继续。'
  ].join('\n')
  writeFileSync(
    join(dir, 'D-9-question-history-seed.md'),
    doc({ id: 'D-9', title: '修改记录播种讨论', status: 'discussing', createdBy: 'kappa-architect', subscribers: ['kappa-architect'], linkedDocs: [], questionVersion: 3, createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T02:10:00.000Z' }, `${V3}\n\n${log}`)
  )
  writeFileSync(join(hist, 'v1-20261124T014500000Z.md'), doc({ version: 1, editedAt: '2026-11-24T01:50:00.000Z', editedBy: 'kappa-architect', reason: '方案 A 改为方案 B' }, V1))
  writeFileSync(join(hist, 'v2-20261124T020500000Z.md'), doc({ version: 2, editedAt: '2026-11-24T02:05:00.000Z', editedBy: 'kappa-architect', reason: '子问题 2 已解决，补充发布时间' }, V2))
}

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
  seedDiscussion()
  await app.window.reload() // 重新加载看板，读到播种的讨论
  await expect(app.window.locator('.discussion-item', { hasText: '修改记录播种讨论' })).toBeVisible({ timeout: 30_000 })
})

test('卡片上直接说明修改次数与最近原因；展开后默认显示最近一次「这次改了什么」', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '修改记录播种讨论' }).click()
  const bar = window.locator('[data-testid="question-edited"]')
  await expect(bar).toContainText('主题已更新 2 次')
  await expect(bar).toContainText('子问题 2 已解决，补充发布时间')
  await expect(window.locator('[data-testid="question-card"] [data-testid="topic-version"]')).toHaveText('v3')
  await window.screenshot({ path: screenshotPath('90-question-edited-bar') })

  await window.locator('[data-testid="question-history-toggle"]').click()
  const list = window.locator('[data-testid="question-history-list"]')
  await expect(list).toContainText('当前版本')
  await expect(list).toContainText('第 2 次修改')
  await expect(list).toContainText('第 1 次修改')
  await expect(list).toContainText('最初版本')
  // 时间线倒序：当前版本在最上，最初版本在最下
  const titles = await list.locator('.qh-title').allTextContents()
  expect(titles).toEqual(['当前版本', '第 2 次修改', '第 1 次修改', '最初版本'])
  // 默认是最近一次修改前后两版的差异：高亮「未 → 已」与新增的第 4 行
  const diff = window.locator('[data-testid="question-diff"]')
  await expect(diff.locator('del')).toContainText(['未'])
  await expect(diff.locator('ins')).toContainText(['已', '4. 新增：发布时间'])
  await expect(diff).not.toContainText('+ ')
  await window.screenshot({ path: screenshotPath('91-question-history-diff') })
})

test('切换到第 1 次修改与「这一版全文」；最初版本与当前版本看全文', async () => {
  const { window } = app
  await window.locator('[data-testid="qh-rev-1"]').click()
  const diff = window.locator('[data-testid="question-diff"]')
  await expect(diff.locator('del')).toContainText(['A'])
  await expect(diff.locator('ins')).toContainText(['B'])
  await window.locator('[data-testid="qh-mode-full"]').click()
  await expect(window.locator('[data-testid="question-history-view"]')).toContainText('方案 B 是否可行')
  await expect(window.locator('[data-testid="question-diff"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('92-question-history-full') })
  await window.locator('[data-testid="qh-initial"]').click()
  await expect(window.locator('[data-testid="question-history-view"]')).toContainText('方案 A 是否可行')
  await window.locator('[data-testid="qh-current"]').click()
  await expect(window.locator('[data-testid="question-history-view"]')).toContainText('新增：发布时间')
})

test('Esc 先收起修改记录（详情面板保持打开）；点讨论记录里的「查看改动」跳到对应那次修改', async () => {
  const { window } = app
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="question-history"]')).toHaveCount(0)
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()

  const notes = window.locator('[data-testid="question-edit-note"]')
  await expect(notes).toHaveCount(2)
  await expect(notes.first()).toContainText('更新了主题：方案 A 改为方案 B')
  await window.screenshot({ path: screenshotPath('93-question-edit-note') })
  // 系统提示行保持一行高：时间与「查看改动」不竖排（TK-483）
  const note = notes.first()
  await expect.poll(async () => (await note.boundingBox())?.height ?? 0).toBeLessThan(30)
  await expect.poll(async () => (await note.locator('time').boundingBox())?.height ?? 0).toBeLessThan(20)
  await expect.poll(async () => (await note.locator('[data-testid="jump-to-diff"]').boundingBox())?.height ?? 0).toBeLessThan(24)
  await note.locator('[data-testid="jump-to-diff"]').click()
  await expect(window.locator('[data-testid="qh-rev-1"]')).toHaveAttribute('aria-current', 'true')
  await expect(window.locator('[data-testid="question-diff"] del')).toContainText(['A'])
  // 再按一次 Esc 收起记录，再按一次才关闭详情
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="question-history"]')).toHaveCount(0)
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="detail-drawer"]')).toHaveCount(0)
})
