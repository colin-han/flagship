import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 概念 tooltip 与术语表（TK-454）：左栏「团队」组与 INFRA 副标题、任务状态图例、挂起无原因提示、讨论状态只读 + 「⋯」菜单。 */

// 用例之间有先后依赖（播种 → 左栏 → 任务 → 讨论）：串行执行，前面失败不再连带报出误导的错误
test.describe.configure({ mode: 'serial' })

let app: AppInstance

const doc = (meta: Record<string, unknown>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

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

test('创建项目并播种讨论与任务', async () => {
  await createProjectViaUi(app.window, { name: 'Glossary', repoPath: app.env.repoPath })
  const root = join(app.env.dataDir, 'projects', 'glossary')
  mkdirSync(join(root, 'discussions'), { recursive: true })
  mkdirSync(join(root, 'tasks'), { recursive: true })
  writeFileSync(
    join(root, 'discussions', 'D-9-gloss.md'),
    doc({ id: 'D-9', title: '术语讨论', status: 'discussing', createdBy: 'glossary-architect', subscribers: ['glossary-architect'], linkedDocs: [], createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T02:10:00.000Z' }, '方案是否可行？\n\n## 讨论记录\n\n### 2026-11-24 10:10 · user\n\n可行。')
  )
  writeFileSync(
    join(root, 'tasks', 'TK-7-blocked-reason.md'),
    doc({ id: 'TK-7', title: '挂起并写了原因', status: 'blocked', priority: 'P1', level: 3, createdBy: 'e2e', branch: 'task/TK-7-seed', blockedOn: { reason: '等 e2e 验收结论' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, '## 背景\n\ne2e。\n\n## 进展记录\n')
  )
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '术语讨论' })).toBeVisible({ timeout: 30_000 })
  await expect(app.window.locator('.task-item', { hasText: 'TK-7' })).toBeVisible({ timeout: 30_000 })
  // 播种后主动触发一次对账（setDiscussionStatus 末尾会 await reconcileBlocked）：有等待原因的挂起不应被解除
  await app.window.evaluate(() => window.flagship.setDiscussionStatus('D-9', 'discussing'))
  expect(readFileSync(join(root, 'tasks', 'TK-7-blocked-reason.md'), 'utf8')).toMatch(/^status: "blocked"/m)
})

test('左栏：WORKER 组改名「团队」且 Architect 在组内；INFRA 组头有副标题；W-n / 档位有 tooltip', async () => {
  const { window } = app
  const team = window.locator('[data-testid="group-head-worker"]')
  await expect(team.locator('.group-title')).toHaveText('团队')
  await expect(team.locator('.group-title')).toHaveAttribute('title', /团队：/)
  // Architect 是该组第一个会话行（不单独成组）
  const firstRow = window.locator('[data-testid="row-role"]').first()
  await expect(firstRow).toHaveAttribute('data-role', /architect/)
  await expect(window.locator('[data-testid="group-head-architect"]')).toHaveCount(0)
  await expect(window.locator('[data-testid="group-subtitle-infra"]')).toHaveText('分诊 · 合并 · 看板管理')
  await expect(window.locator('.row-role .worker-ref').first()).toHaveAttribute('title', /W-n：/)
  const tier = window.locator('[data-testid="tier-tag"]').first()
  await expect(tier).toHaveAttribute('title', /档位 H \/ M \/ L：/)
  await window.screenshot({ path: screenshotPath('183-sidebar-team-group') })
})

test('任务：状态 / 优先级 / 难度 tooltip；「？」图例；挂起没写原因时提示去哪里补', async () => {
  const { window } = app
  const row = window.locator('.task-item', { hasText: 'TK-7' })
  await expect(row.locator('[data-testid="task-status"]')).toHaveAttribute('title', /挂起：在等某件事/)
  await expect(row.locator('.prio-mark')).toHaveAttribute('title', /优先级 P1/)
  await expect(row.locator('[data-testid="blocked-reason"]')).toContainText('等 e2e 验收结论')
  await expect(row.locator('[data-testid="blocked-reason"]')).not.toContainText('等待原因未填写')
  await expect(window.locator('[data-testid="task-legend"]')).toHaveCount(0)
  await window.locator('[data-testid="task-legend-btn"]').click()
  await expect(window.locator('[data-testid="task-legend-flow"]')).toContainText('待派单 → 执行中 → 待合并 → 待发布 → 已完成')
  await window.screenshot({ path: screenshotPath('184-task-legend') })
  await window.locator('[data-testid="task-legend-btn"]').click()
  await expect(window.locator('[data-testid="task-legend"]')).toHaveCount(0)
})

test('讨论详情：状态是只读徽标，元信息默认折叠，改状态经「⋯」菜单；绑定仓库文件有说明', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '术语讨论' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  await expect(drawer.locator('[data-testid="discussion-status"]')).toHaveText('讨论中')
  await expect(drawer.locator('select')).toHaveCount(0)
  await expect(drawer.locator('[data-testid="drawer-people"]')).toHaveCount(0)
  await expect(drawer.locator('[data-testid="repo-bind-hint"]')).toContainText('同步')
  await window.screenshot({ path: screenshotPath('185-discussion-meta-folded') })
  await drawer.locator('[data-testid="discussion-meta-toggle"]').click()
  await expect(drawer.locator('[data-testid="drawer-people"]')).toBeVisible()
  await drawer.locator('[data-testid="discussion-status-menu-btn"]').click()
  const menu = window.locator('[data-testid="pop-menu"]')
  await expect(menu).toBeVisible()
  await window.screenshot({ path: screenshotPath('186-discussion-status-menu') })
  await menu.getByRole('menuitem', { name: '标为「已定论」' }).click()
  await expect(drawer.locator('[data-testid="discussion-status"]')).toHaveText('已定论')
})
