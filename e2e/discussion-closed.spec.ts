import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 讨论「已关闭」（TK-469）：详情菜单选「已关闭」必须填原因；关闭后归入「已归档」组并带灰色标签；用户回复自动重新打开。 */

let app: AppInstance

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

function seed(id: string, title: string, status: string): void {
  const dir = join(app.env.dataDir, 'projects', 'omega', 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}-seed.md`),
    doc({ id, title, status, createdBy: 'omega-architect', subscribers: ['omega-architect'], linkedDocs: [], createdAt: '2026-11-26T01:00:00.000Z', updatedAt: '2026-11-26T02:00:00.000Z' }, `问题：${title}\n\n## 讨论记录\n\n### 2026-11-26 10:00 · omega-architect\n\n请回答`)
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

test('关闭必须写原因；已关闭的讨论进入已归档组并带灰色标签；用户回复自动重新打开', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Omega', repoPath: app.env.repoPath })
  seed('D-21', '过时的议题', 'needs-user')
  await window.reload()
  const card = window.locator('.discussion-item', { hasText: '过时的议题' })
  await expect(card).toBeVisible({ timeout: 30_000 })
  await card.click()
  await window.locator('[data-testid="discussion-status-menu-btn"]').click()
  await window.locator('[data-testid="discussion-status-closed"]').click()
  // 原因必填：空原因不能确认
  await expect(window.locator('[data-testid="discussion-close-confirm"]')).toBeDisabled()
  await window.locator('[data-testid="discussion-close-reason"]').fill('方向已变，不再讨论')
  await window.screenshot({ path: screenshotPath('469-discussion-close-reason') })
  await window.locator('[data-testid="discussion-close-confirm"]').click()
  await expect(window.locator('[data-testid="discussion-status"]')).toHaveText('已关闭')
  const archived = window.locator('[data-testid="archived-discussions"]')
  await expect(archived).toContainText('已归档')
  if (await archived.evaluate((el) => el.classList.contains('collapsed'))) await archived.locator('.group-head, [role="button"], button').first().click()
  await expect(archived).toContainText('过时的议题')
  await expect(archived.locator('.tag-closed')).toHaveText('已关闭')
  await window.screenshot({ path: screenshotPath('470-discussion-closed-archived') })
  // 原因作为留言写进讨论记录
  await expect(window.locator('.drawer-body, .discussion-body, body').first()).toContainText('方向已变，不再讨论')
  // 用户回复 → 自动重新打开为「已回答」，离开已归档组
  await window.locator('.drawer-reply textarea').fill('我还有意见')
  await window.locator('.drawer-reply').getByRole('button', { name: /发送/ }).click()
  await expect(window.locator('[data-testid="discussion-status"]')).toHaveText('已回答')
  await expect(window.locator('[data-testid="archived-discussions"]')).toHaveCount(0)
})
