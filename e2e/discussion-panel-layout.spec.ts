import { expect, test, type Locator } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论详情面板布局（TK-396）：去掉「上一个 / 下一个问题」按钮行（快捷键保留）；状态、发起、参与同一行；
 * 待回答提示条与「绑定仓库文件」按钮同一行；标题里的 D-n 只出现一次。
 */

let app: AppInstance

const form = (questions: Array<{ id: string; prompt: string; options: string[] }>): string =>
  `<!-- flagship-form ${JSON.stringify({ questions: questions.map((q) => ({ ...q, type: 'single' })) })} -->`

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

const entry = (at: string, who: string, body: string): string => `### ${at} · ${who}\n\n${body}\n`

/** 同一行：两个元素的顶边对齐（允许 2px 误差）。 */
async function sameRow(a: Locator, b: Locator): Promise<boolean> {
  const [ra, rb] = [await a.boundingBox(), await b.boundingBox()]
  return ra !== null && rb !== null && Math.abs(ra.y - rb.y) <= 2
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

test('创建项目 Theta 并播种讨论（D-1 带待回答提问、标题重复 D-n；D-2 没有待回答）', async () => {
  await createProjectViaUi(app.window, { name: 'Theta', repoPath: app.env.repoPath })
  const dir = join(app.env.dataDir, 'projects', 'theta', 'discussions')
  mkdirSync(dir, { recursive: true })
  const meta = (id: string, title: string, extra: Record<string, string | number | string[]> = {}): Record<string, string | number | string[]> => ({
    id,
    title,
    status: 'needs-user',
    createdBy: 'theta-architect',
    subscribers: ['theta-architect', 'theta-worker-1'],
    linkedDocs: [],
    createdAt: '2026-12-01T01:00:00.000Z',
    updatedAt: '2026-12-01T02:00:00.000Z',
    ...extra
  })
  const questions = [{ id: 'q1', prompt: '选哪个方案？', options: ['方案甲', '方案乙'] }]
  writeFileSync(join(dir, 'D-1-layout.md'), doc(meta('D-1', 'D-1 布局讨论', { status: 'needs-user' }), `布局讨论摘要\n\n## 讨论记录\n\n${entry('2026-12-01 10:00', 'theta-architect', `请确认：\n\n${form(questions)}`)}`))
  writeFileSync(join(dir, 'D-3-pending.md'), doc(meta('D-3', '第二条待回答讨论', { status: 'needs-user' }), `第二条讨论\n\n## 讨论记录\n\n${entry('2026-12-01 12:00', 'theta-architect', `再确认：\n\n${form(questions)}`)}`))
  writeFileSync(join(dir, 'D-2-plain.md'), doc(meta('D-2', '普通讨论', { status: 'discussing', subscribers: [] }), `普通讨论摘要\n\n## 讨论记录\n\n${entry('2026-12-01 11:00', 'theta-architect', '没有待回答的问题。')}`))
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '布局讨论' })).toBeVisible({ timeout: 30_000 })
})

test('有待回答提问：没有「上一个 / 下一个问题」行；状态与发起同一行；提示条与绑定按钮同一行；标题 D-n 只一次；⇧⌘↓ / ⇧⌘↑ 仍可切换', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '布局讨论' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  // 「切换」行与两个问题按钮已去掉（快捷键 ⇧⌘↑ / ⇧⌘↓ 仍在）
  await expect(drawer.locator('.field-label', { hasText: '切换' })).toHaveCount(0)
  await expect(drawer.getByRole('button', { name: /上一个问题|下一个问题/ })).toHaveCount(0)
  // 状态是只读徽标（TK-454），元信息默认折叠：展开后才有发起、参与
  await expect(drawer.locator('[data-testid="discussion-status"]')).toHaveText('等待回答')
  await expect(drawer.locator('select')).toHaveCount(0)
  await expect(drawer.locator('[data-testid="drawer-people"]')).toHaveCount(0)
  await drawer.locator('[data-testid="discussion-meta-toggle"]').click()
  const people = drawer.locator('[data-testid="drawer-people"]')
  const fields = people.locator('.field')
  await expect(fields).toHaveCount(2)
  // 发起与参与同一行；参与者多、面板窄时「参与」可以换行（不截断）
  await expect(people.locator('.field', { hasText: '参与' })).toContainText('theta-worker-1')
  // 待回答提示条与「绑定仓库文件…」按钮同一行
  const banner = drawer.locator('[data-testid="pending-banner"]')
  await expect(banner).toContainText('有 1 条待回答的提问')
  expect(await sameRow(banner, drawer.locator('[data-testid="repo-menu-btn"]'))).toBe(true)
  // 标题里 D-1 只出现一次
  const title = (await drawer.locator('.drawer-title').textContent()) ?? ''
  expect(title.match(/D-1/g)?.length).toBe(1)
  // 快捷键仍可在待回答的问题之间切换（⇧⌘↓ 下一个、⇧⌘↑ 上一个）
  await window.keyboard.press('Meta+Shift+ArrowDown')
  await expect(drawer.locator('.drawer-title')).not.toContainText('D-1')
  const moved = (await drawer.locator('.drawer-title').textContent()) ?? ''
  await window.screenshot({ path: screenshotPath('172-discussion-layout-pending') })
  await window.keyboard.press('Meta+Shift+ArrowUp')
  await expect(drawer.locator('.drawer-title')).toContainText('D-1')
  expect(moved).toContain('D-3')
})

test('没有待回答提问：不显示提示条，状态与发起同一行、没有参与者时不占位', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '普通讨论' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  await expect(drawer.locator('[data-testid="pending-banner"]')).toHaveCount(0)
  await drawer.locator('[data-testid="discussion-meta-toggle"]').click()
  await expect(drawer.locator('[data-testid="drawer-people"] .field')).toHaveCount(1)
  await window.screenshot({ path: screenshotPath('173-discussion-layout-none') })
})
