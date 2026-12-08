import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 讨论分级（D-98，TK-470）：确认类带「确认」标签；已定论的确认立即归档，默认被归档区筛选收起，切到「确认」/「全部」才显示；筛选按项目记住。 */

let app: AppInstance

const doc = (meta: Record<string, string | boolean | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

function seed(id: string, title: string, status: string, quick: boolean): void {
  const dir = join(app.env.dataDir, 'projects', 'omega', 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}-seed.md`),
    doc(
      { id, title, status, createdBy: 'omega-architect', subscribers: ['omega-architect'], linkedDocs: [], ...(quick ? { quick: true } : {}), createdAt: '2026-11-26T01:00:00.000Z', updatedAt: '2026-11-26T02:00:00.000Z' },
      `问题：${title}\n\n## 讨论记录\n\n### 2026-11-26 10:00 · omega-architect\n\n请回答`
    )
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

test('确认类：进行中带标签；定论后进已归档但默认被筛选收起，可切换并按项目记住', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Omega', repoPath: app.env.repoPath })
  seed('D-31', '进行中的确认', 'needs-user', true)
  seed('D-32', '已定论的确认', 'settled', true)
  seed('D-33', '已定论的讨论', 'settled', false)
  await window.reload()
  const active = window.locator('.discussion-item', { hasText: '进行中的确认' })
  await expect(active).toBeVisible({ timeout: 30_000 })
  await expect(active.locator('[data-testid="discussion-kind-tag"]')).toHaveText('确认')
  const archived = window.locator('[data-testid="archived-discussions"]')
  await expect(archived).toBeVisible()
  if (await archived.evaluate((el) => el.classList.contains('collapsed'))) await archived.locator('.group-head').click()
  // 默认「文档 + 讨论」：只显示讨论，确认收起
  await expect(archived.locator('.discussion-item', { hasText: '已定论的讨论' })).toBeVisible()
  await expect(archived.locator('.discussion-item', { hasText: '已定论的确认' })).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('470-archive-filter-default') })
  await archived.locator('[data-testid="archive-filter-quick"]').click()
  await expect(archived.locator('.discussion-item', { hasText: '已定论的确认' })).toBeVisible()
  await expect(archived.locator('.discussion-item', { hasText: '已定论的讨论' })).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('470-archive-filter-quick') })
  await archived.locator('[data-testid="archive-filter-all"]').click()
  await expect(archived.locator('.discussion-item')).toHaveCount(2)
  // 刷新后仍记得「全部」
  await window.reload()
  const again = window.locator('[data-testid="archived-discussions"]')
  await expect(again).toBeVisible({ timeout: 30_000 })
  if (await again.evaluate((el) => el.classList.contains('collapsed'))) await again.locator('.group-head').click()
  await expect(again.locator('[data-testid="archive-filter-all"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(again.locator('.discussion-item')).toHaveCount(2)
})
