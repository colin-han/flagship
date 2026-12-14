import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论组头右上角的「收藏」入口（TK-474）：Pin 的讨论最后活动满 24 小时折入收藏；
 * 入口点开列出，可打开详情或取消 Pin；取消 Pin 后回到普通规则。
 */

let app: AppInstance
const SLUG = 'favs'
const DAY_AGO = new Date(Date.now() - 2 * 24 * 3600_000).toISOString()
const NOW = new Date().toISOString()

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

const doc = (meta: Record<string, string | number | string[] | boolean>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

function seedDiscussion(id: string, title: string, status: string, updatedAt: string, pinned: boolean): void {
  const dir = join(app.env.dataDir, 'projects', SLUG, 'discussions')
  mkdirSync(dir, { recursive: true })
  const meta: Record<string, string | string[] | boolean> = {
    id,
    title,
    status,
    createdBy: `${SLUG}-architect`,
    subscribers: [`${SLUG}-architect`],
    linkedDocs: [],
    createdAt: '2026-12-01T01:00:00.000Z',
    updatedAt,
  }
  if (pinned) meta.pinned = true
  writeFileSync(join(dir, `${id}-seed.md`), doc(meta, `问题：${title}\n\n## 讨论记录\n\n### 2026-12-01 10:00 · ${SLUG}-architect\n\n请回答`))
}

test('创建项目 Favs：Pin 的讨论久未更新折入收藏，入口列出并可取消 Pin', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Favs', repoPath: app.env.repoPath })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Favs')
  await expect(page.locator('[data-testid="timeline"]')).toBeVisible()

  // D-41：Pin 且两天没更新 → 收藏；D-42：Pin、等待回答，两天没更新也留在置顶；D-43：Pin、刚更新 → 置顶
  seedDiscussion('D-41', '久未更新的置顶讨论', 'discussing', DAY_AGO, true)
  seedDiscussion('D-42', '等你回答的置顶讨论', 'needs-user', DAY_AGO, true)
  seedDiscussion('D-43', '刚更新的置顶讨论', 'discussing', NOW, true)
  await page.reload()

  const toggle = page.locator('[data-testid="favorites-toggle"]')
  await expect(toggle).toHaveText('★ 收藏 1', { timeout: 30_000 })
  await expect(page.locator('.discussion-item', { hasText: 'D-42' })).toBeVisible()
  await expect(page.locator('.discussion-item', { hasText: 'D-43' })).toBeVisible()
  await expect(page.locator('.discussion-item', { hasText: 'D-41' })).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('210-favorites-entry') })

  await toggle.click()
  const list = page.locator('[data-testid="favorites-list"]')
  await expect(list).toBeVisible()
  await expect(list.locator('.favorites-row')).toHaveCount(1)
  await expect(list).toContainText('D-41')
  await page.screenshot({ path: screenshotPath('211-favorites-list') })

  // 取消 Pin：D-41 回到普通规则（讨论中 → 活跃区），收藏入口消失
  await list.getByRole('button', { name: '取消 Pin D-41' }).click()
  await expect(toggle).toHaveCount(0, { timeout: 30_000 })
  await expect(page.locator('.discussion-item', { hasText: 'D-41' })).toBeVisible()
})
