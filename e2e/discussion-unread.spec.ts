import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论已读状态（TK-306）：讨论区组头数字只计「最新 agent 消息未读」的讨论，卡片显示未读标记；
 * 打开讨论自动已读，右键「标为未读」恢复；用户自己的回复不产生未读。
 */

let app: AppInstance

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

function seed(id: string, title: string, status: string, log: string[]): void {
  const dir = join(app.env.dataDir, 'projects', 'lambda', 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}-seed.md`),
    doc({ id, title, status, createdBy: 'lambda-architect', subscribers: ['lambda-architect'], linkedDocs: [], createdAt: '2026-11-26T01:00:00.000Z', updatedAt: '2026-11-26T02:00:00.000Z' }, `问题：${title}\n\n## 讨论记录\n\n${log.join('\n')}`)
  )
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

test('未读标记与组头数字：自动已读、右键标为未读、用户回复不产生未读', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Lambda', repoPath: app.env.repoPath })
  await expect(window.locator('[data-testid="project-switch"]')).toContainText('Lambda')
  seed('D-11', '未读讨论甲', 'discussing', ['### 2026-11-26 10:00 · lambda-architect', '', 'agent 的最新消息'])
  seed('D-12', '待回答讨论乙', 'needs-user', ['### 2026-11-26 10:05 · lambda-architect', '', '请回答'])
  seed('D-13', '用户已回复讨论丙', 'discussing', ['### 2026-11-26 10:00 · lambda-architect', '', 'agent 提问', '', '### 2026-11-26 10:10 · user', '', '用户回复'])
  await window.reload()
  const cardA = window.locator('.discussion-item', { hasText: '未读讨论甲' })
  const cardB = window.locator('.discussion-item', { hasText: '待回答讨论乙' })
  const cardC = window.locator('.discussion-item', { hasText: '用户已回复讨论丙' })
  await expect(cardA).toBeVisible({ timeout: 30_000 })
  const badge = window.locator('.right-panel .section-head .badge, .right-panel .badge').first()

  // 三个讨论里 agent 最新消息都没读过（丙：最新 agent 消息在用户回复之前，也未读）：数字 3，卡片有蓝点
  await expect(cardA.locator('[data-testid="discussion-unread"]')).toBeVisible()
  await expect(cardB.locator('[data-testid="discussion-unread"]')).toBeVisible()
  await expect(badge).toHaveText('3')
  await window.screenshot({ path: screenshotPath('91-discussion-unread') })

  // 打开丙：自动已读，数字 -1；用户自己的回复不产生未读
  await cardC.click()
  await expect(cardC.locator('[data-testid="discussion-unread"]')).toHaveCount(0)
  await expect(badge).toHaveText('2')
  await window.screenshot({ path: screenshotPath('92-discussion-read') })

  // 打开甲：已读；已读的 needs-user 讨论乙也不计入数字
  await cardA.click()
  await expect(cardA.locator('[data-testid="discussion-unread"]')).toHaveCount(0)
  await cardB.click()
  await expect(cardB.locator('[data-testid="discussion-unread"]')).toHaveCount(0)
  await expect(window.locator('.right-panel .badge').first()).toHaveCount(0)

  // 右键「标为未读」：标记和数字恢复（打开着的讨论会先收起详情）
  await cardA.click({ button: 'right' })
  await window.locator('[data-testid="board-menu-mark-read"]').click()
  await expect(cardA.locator('[data-testid="discussion-unread"]')).toBeVisible()
  await expect(badge).toHaveText('1')
  await cardA.click({ button: 'right' })
  await expect(window.locator('[data-testid="board-menu-mark-read"]')).toHaveText('标为已读')
  await window.screenshot({ path: screenshotPath('93-discussion-mark-unread') })
  await window.locator('[data-testid="board-menu-mark-read"]').click()
  await expect(cardA.locator('[data-testid="discussion-unread"]')).toHaveCount(0)
})
