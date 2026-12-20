import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 任务详情重排（TK-408）：元信息收成摘要条，描述在第一屏；
 * 更多信息 / 调整 / 分支改动默认折叠；打回卡片与冲突文件直接可见；摘要条以下同一个滚动容器。
 */

let app: AppInstance

const doc = (meta: Record<string, unknown>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

const NOW = '2026-01-01T00:00:00.000Z'
const LONG_BODY = ['## 背景', '', '第一段：这是任务描述的第一段正文，打开详情后必须在第一屏可见。', '', ...Array.from({ length: 40 }, (_, i) => `第 ${i + 2} 段补充说明。`).flatMap((l) => [l, '']), '## 进展记录', ''].join('\n')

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

const refresh = async (title: string): Promise<void> => {
  // 新写的任务文件不会自己推送：用创建阶段触发一次看板刷新
  await app.window.evaluate((t) => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: t }), title)
}

test('创建项目并播种：元信息齐全的任务与被打回的任务', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Zeta', repoPath: app.env.repoPath })
  const tasksDir = join(app.env.dataDir, 'projects', 'zeta', 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  // 前置任务种成 done（依赖已满足）：todo + 未完成依赖会被启动对账自动挂起（TK-159），
  // TK-2 就不再是可编辑执行时段的待派单任务，与用例断言冲突（本机看板 TK-51）
  writeFileSync(join(tasksDir, 'TK-1-dep-seed.md'), doc({ id: 'TK-1', title: '前置任务', status: 'done', priority: 'P2', createdBy: 'e2e', createdAt: NOW, updatedAt: NOW }, '## 背景\n\ne2e。\n\n## 进展记录\n'))
  writeFileSync(
    join(tasksDir, 'TK-2-full-meta.md'),
    doc(
      { id: 'TK-2', title: '元信息齐全的任务', status: 'todo', priority: 'P1', level: 3, createdBy: 'e2e', branch: 'task/TK-2-full-meta', mergeCommit: 'abcdef1234567', mergedAt: NOW, dependsOn: ['TK-1'], schedule: { window: '18:00-09:00' }, createdAt: NOW, updatedAt: NOW },
      LONG_BODY
    )
  )
  writeFileSync(
    join(tasksDir, 'TK-3-rejected.md'),
    doc(
      { id: 'TK-3', title: '被打回的任务', status: 'rejected', priority: 'P1', level: 3, createdBy: 'e2e', branch: 'task/TK-3-rejected', lastRejection: { reason: 'conflict', at: NOW, conflicts: ['src/a.ts', 'src/b.ts'], note: '请先合并 develop 再解决冲突' }, conflicts: ['src/a.ts', 'src/b.ts'], reviewNote: '审查意见全文：需求一致。', createdAt: NOW, updatedAt: NOW },
      LONG_BODY
    )
  )
  await refresh('刷新一')
  await expect(window.locator('.task-item', { hasText: 'TK-2' })).toBeVisible({ timeout: 20_000 })
})

test('元信息齐全的任务：描述第一段在视口内，更多信息 / 调整 / 分支改动默认折叠', async () => {
  const { window } = app
  await window.locator('.task-item', { hasText: 'TK-2' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  // 摘要条：状态、优先级、级别、负责人
  const summary = drawer.locator('[data-testid="task-summary"]')
  await expect(summary).toContainText('P1')
  await expect(summary.locator('[data-testid="task-level"]')).toHaveText('L3')
  await expect(summary.locator('[data-testid="dep-list"]')).toContainText('TK-1')
  // 描述第一段在视口内（默认窗口尺寸）
  const first = drawer.locator('[data-testid="task-body"]').getByText('第一段：这是任务描述的第一段正文')
  await expect(first).toBeInViewport()
  // 折叠区默认收起：内容不在 DOM 里
  await expect(drawer.locator('[data-testid="task-more"]')).toHaveAttribute('data-open', 'false')
  await expect(drawer.locator('[data-testid="task-adjust"]')).toHaveAttribute('data-open', 'false')
  await expect(drawer.locator('[data-testid="timing-window"]')).toHaveCount(0)
  await expect(drawer.locator('.task-meta-grid')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('180-task-detail-collapsed') })
})

test('展开「更多信息」「调整」：字段与编辑器可用', async () => {
  const { window } = app
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await drawer.locator('[data-testid="task-more-toggle"]').click()
  const grid = drawer.locator('.task-meta-grid')
  await expect(grid).toContainText('task/TK-2-full-meta')
  await expect(grid).toContainText('发起')
  await expect(grid).toContainText('执行时段')
  await expect(grid).toContainText('合并提交')
  await drawer.locator('[data-testid="task-adjust-toggle"]').click()
  await expect(drawer.locator('[data-testid="dispatch-level"]')).toHaveValue('3')
  await expect(drawer.locator('[data-testid="timing-window"]')).toHaveValue('18:00-09:00')
  await expect(drawer.locator('[data-testid="task-block"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('181-task-detail-expanded') })
  // 再点一次收起
  await drawer.locator('[data-testid="task-adjust-toggle"]').click()
  await expect(drawer.locator('[data-testid="timing-window"]')).toHaveCount(0)
})

test('摘要条以下同一个滚动容器；留言输入框固定在底部', async () => {
  const { window } = app
  const drawer = window.locator('[data-testid="detail-drawer"]')
  const scroll = drawer.locator('[data-testid="task-scroll"]')
  const overflow = await scroll.evaluate((el) => ({ scrollable: el.scrollHeight > el.clientHeight, y: getComputedStyle(el).overflowY }))
  expect(overflow.y).toBe('auto')
  expect(overflow.scrollable).toBe(true)
  // 摘要条与留言框都不在滚动容器里
  await expect(scroll.locator('[data-testid="task-summary"]')).toHaveCount(0)
  await expect(scroll.locator('.drawer-reply')).toHaveCount(0)
  await expect(drawer.locator('.drawer-reply textarea')).toBeInViewport()
  await scroll.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await expect(drawer.locator('[data-testid="task-summary"]')).toBeInViewport()
  await expect(drawer.locator('.drawer-reply textarea')).toBeInViewport()
})

test('未分配（todo）任务的留言框 placeholder 说明将交给 Architect 处理（TK-508）', async () => {
  const { window } = app
  const textarea = window.locator('[data-testid="detail-drawer"] .drawer-reply textarea')
  await expect(textarea).toHaveAttribute('placeholder', /任务尚未分配，将交给 .+ 处理/)
  await window.screenshot({ path: screenshotPath('508-task-comment-unassigned-placeholder') })
})

test('被打回的任务：打回卡片与冲突直接可见，审查意见折叠成一行', async () => {
  const { window } = app
  await window.locator('.task-item', { hasText: 'TK-3' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  const card = drawer.locator('[data-testid="rejection-card"]')
  await expect(card).toBeInViewport()
  await expect(card).toContainText('src/a.ts')
  await expect(card).toContainText('请先合并 develop 再解决冲突')
  const review = drawer.locator('[data-testid="task-review-note"]')
  await expect(review).toBeVisible()
  await expect(review.getByText('审查意见全文：需求一致。')).toBeHidden()
  await review.locator('summary').click()
  await expect(review.getByText('审查意见全文：需求一致。')).toBeVisible()
  await window.screenshot({ path: screenshotPath('182-task-detail-rejected') })
})
