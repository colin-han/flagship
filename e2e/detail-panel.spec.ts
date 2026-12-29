import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 详情面板与讨论回复（TK-187）：详情开关与切换、讨论回复框粘贴图片、Roadmap 面板（新建 / 开始阶段）。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // 播种一个没有阶段的任务 TK-1：阶段正文提到它却没归属时，Roadmap 面板要能提示并一键归属（TK-231）
  const tasksDir = join(app.env.dataDir, 'projects', 'delta', 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  writeFileSync(
    join(tasksDir, 'TK-1-seed-task.md'),
    ['---', 'id: "TK-1"', 'title: "播种任务"', 'status: "todo"', 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', '端到端测试播种。', '', '## 进展记录', ''].join('\n')
  )
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Delta', async () => {
  await createProjectViaUi(app.window, { name: 'Delta', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Delta')
})

test('点击讨论条目打开详情，Esc 关闭', async () => {
  const { window } = app
  await window.locator('.discussion-item').first().click()
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()
  // D-1 requirement 讨论的日志
  await expect(window.locator('[data-testid="discussion-log"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('20-discussion-detail') })
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="detail-drawer"]')).toHaveCount(0)
})

test('详情面板切换：讨论 → Roadmap → 讨论', async () => {
  const { window } = app
  await window.locator('.discussion-item').first().click()
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()
  // 任务区组头右侧的 Roadmap 入口
  await window.locator('[data-testid="roadmap-entry"]').click()
  await expect(window.locator('[data-testid="roadmap-panel"]')).toBeVisible()
  // 再点一次同一讨论条目：详情切回讨论内容
  await window.locator('.discussion-item').first().click()
  await expect(window.locator('[data-testid="discussion-log"]')).toBeVisible()
  await window.keyboard.press('Escape')
})

test('讨论回复框粘贴图片：附件缩略图 + 占位符，发送后出现在讨论里', async () => {
  const { window } = app
  await window.locator('.discussion-item').first().click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  const reply = drawer.locator('.drawer-reply textarea')
  await reply.click()
  // 在页面里合成一个 paste 事件，剪贴板里带一张 1x1 PNG
  await window.evaluate(async () => {
    const PNG_1PX =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const bytes = Uint8Array.from(atob(PNG_1PX), (c) => c.charCodeAt(0))
    const file = new File([bytes], 'shot.png', { type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(file)
    const target = document.querySelector('[data-testid="detail-drawer"] .drawer-reply textarea') as HTMLTextAreaElement
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    target.dispatchEvent(ev)
  })
  // 占位符进输入框，附件条出现缩略图
  await expect(reply).toHaveValue(/\[Image #1\]/)
  await expect(drawer.locator('[data-testid="attachment-strip"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('21-paste-image') })
  // ⌘↩ 发送
  await reply.fill('看到这张截图了 [Image #1]')
  await reply.press('Meta+Enter')
  // 回复卡片出现在讨论日志里
  await expect(window.locator('[data-testid="discussion-log"]').getByText('看到这张截图了')).toBeVisible({ timeout: 20_000 })
  await window.screenshot({ path: screenshotPath('22-paste-image-sent') })
})

test('Roadmap 面板：新建阶段并开始', async () => {
  const { window } = app
  await window.locator('[data-testid="roadmap-entry"]').click()
  const panel = window.locator('[data-testid="roadmap-panel"]')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('还没有阶段')
  await panel.locator('[data-testid="phase-new"]').click()
  const form = panel.locator('[data-testid="phase-form"]')
  await expect(form).toBeVisible()
  await form.locator('input[placeholder="如：稳定性"]').fill('冒烟验证')
  await form.getByRole('button', { name: '创建' }).click()
  const card = window.locator('[data-testid="phase-P-1"]')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card.locator('[data-testid="phase-status"]')).toContainText('未来期')
  // 未来期阶段默认折叠：先展开卡片
  await card.locator('.phase-toggle').click()
  // 开始此阶段
  await card.locator('[data-testid="phase-start"]').click()
  await expect(card.locator('[data-testid="phase-status"]')).toContainText('进行中', { timeout: 20_000 })
  // 进行中的阶段没有任务：标题旁给出提示（TK-231）
  await expect(card.locator('[data-testid="phase-empty-warn"]')).toBeVisible()
  await expect(card.locator('[data-testid="phase-empty"]')).toContainText('此阶段还没有任务')
  await window.screenshot({ path: screenshotPath('23-roadmap-phase') })
})

test('Roadmap 面板：正文提到但未归属的任务，一键归属', async () => {
  const { window } = app
  const panel = window.locator('[data-testid="roadmap-panel"]')
  await panel.locator('[data-testid="phase-new"]').click()
  const form = panel.locator('[data-testid="phase-form"]')
  await form.locator('input[placeholder="如：稳定性"]').fill('归属验证')
  await form.locator('textarea').fill('阶段目标：完成 TK-1。')
  await form.getByRole('button', { name: '创建' }).click()
  const card = window.locator('[data-testid="phase-P-2"]')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await card.locator('.phase-toggle').click()
  const mentioned = card.locator('[data-testid="phase-mentioned"]')
  await expect(mentioned).toContainText('TK-1')
  await window.screenshot({ path: screenshotPath('24-roadmap-mentioned') })
  await mentioned.locator('[data-testid="assign-all"]').click()
  // 归属后：提示消失，任务出现在阶段任务里
  await expect(mentioned).toHaveCount(0, { timeout: 20_000 })
  await expect(card.locator('.phase-task', { hasText: 'TK-1' })).toBeVisible()
})

test('Roadmap 面板：自动进入开关与输入框发送（选中阶段 / 取消选中）', async () => {
  const { window } = app
  const panel = window.locator('[data-testid="roadmap-panel"]')
  await expect(panel).toBeVisible()
  // 自动进入开关：P-1（进行中）展开后打开，标题旁出现 ⏭，且持久化（刷新数据后仍在）
  const card = window.locator('[data-testid="phase-P-1"]')
  const toggle = card.locator('[data-testid="phase-auto-P-1"]')
  if (!(await toggle.isVisible().catch(() => false))) await card.locator('.phase-toggle').click()
  await toggle.click() // 受控复选框：状态在保存并刷新后才变，不能用 check()
  await expect(card.locator('[data-testid="phase-auto-tag"]')).toBeVisible({ timeout: 20_000 })
  // 输入框：默认针对整个 Roadmap
  const input = panel.locator('[data-testid="roadmap-input"]')
  await expect(input.locator('[data-testid="roadmap-target"]')).toContainText('关于 Roadmap')
  // 选中阶段 P-1：提示变成「→ 关于 P-1」，可取消
  await card.locator('[data-testid="phase-select-P-1"]').click()
  await expect(input.locator('[data-testid="roadmap-target"]')).toContainText('关于 P-1')
  await input.getByRole('button', { name: '取消选中的阶段' }).click()
  await expect(input.locator('[data-testid="roadmap-target"]')).toContainText('关于 Roadmap')
  await card.locator('[data-testid="phase-select-P-1"]').click()
  await input.locator('[data-testid="roadmap-textarea"]').fill('给 P-1 增加一个新的验证条件')
  await input.locator('[data-testid="roadmap-textarea"]').press('Meta+Enter')
  // 发送后：往来里出现这条消息（目标 P-1），等待 architect 回执
  await expect(input.locator('[data-testid="roadmap-exchanges"]')).toContainText('给 P-1 增加一个新的验证条件', { timeout: 20_000 })
  await expect(input.locator('[data-testid="roadmap-exchanges"]')).toContainText('→ P-1')
  await window.screenshot({ path: screenshotPath('25-roadmap-input') })
})


test('留言写一半任务进入 review：显示只读草稿，清除草稿后阻塞解除（TK-239）', async () => {
  const { window } = app
  const tasksDir = join(app.env.dataDir, 'projects', 'delta', 'tasks')
  const seed = (status: string): string =>
    ['---', 'id: "TK-2"', 'title: "留言草稿任务"', `status: "${status}"`, 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  // 用创建阶段触发一次看板刷新（新写的任务文件不会自己推送）
  const refresh = async (title: string): Promise<void> => {
    await window.evaluate((t) => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: t }), title)
  }
  writeFileSync(join(tasksDir, 'TK-2-draft-task.md'), seed('blocked')) // blocked：留言开放，且不会被派单引擎碰
  await refresh('刷新一')
  await window.locator('.task-item', { hasText: 'TK-2' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  const input = drawer.locator('.drawer-reply textarea')
  await input.fill('写到一半的留言')
  await expect(window.locator('[data-restart-blocking="true"]')).not.toHaveCount(0)
  // 任务进入 review：留言关闭
  writeFileSync(join(tasksDir, 'TK-2-draft-task.md'), seed('review'))
  await refresh('刷新二')
  await expect(drawer.locator('[data-testid="comment-closed"]')).toBeVisible({ timeout: 20_000 })
  // 草稿仍在（只读）、阻塞仍在，两个按钮可用
  await expect(drawer.locator('[data-testid="closed-comment-draft-text"]')).toHaveText('写到一半的留言')
  await expect(drawer.locator('[data-restart-blocking="true"]')).toHaveCount(1)
  await expect(drawer.getByRole('button', { name: '复制并清除' })).toBeVisible()
  await window.screenshot({ path: screenshotPath('26-closed-comment-draft') })
  await drawer.locator('[data-testid="closed-draft-clear"]').click()
  await expect(drawer.locator('[data-testid="closed-comment-draft"]')).toHaveCount(0)
  await expect(window.locator('[data-restart-blocking="true"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('27-closed-comment-cleared') })
})

test('任务级别：条目显示 L 标识，详情里修改并保存（D-40）', async () => {
  const { window } = app
  const tasksDir = join(app.env.dataDir, 'projects', 'delta', 'tasks')
  writeFileSync(
    join(tasksDir, 'TK-3-level-task.md'),
    ['---', 'id: "TK-3"', 'title: "级别任务"', 'status: "blocked"', 'blockedOn:', '  reason: "e2e"', 'priority: "P2"', 'level: 2', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  )
  await window.evaluate(() => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: '刷新级别' }))
  const row = window.locator('.task-item', { hasText: 'TK-3' })
  await expect(row).toContainText('L2', { timeout: 20_000 })
  await row.click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  // 编辑器收在默认折叠的「调整」里（TK-408）
  await drawer.locator('[data-testid="task-adjust-toggle"]').click()
  await expect(drawer.locator('[data-testid="dispatch-level"]')).toHaveValue('2')
  await expect(drawer.locator('[data-testid="dispatch-min-tier"]')).toContainText('H / M')
  await drawer.locator('[data-testid="dispatch-level"]').selectOption('4')
  await expect(drawer.locator('[data-testid="dispatch-min-tier"]')).toContainText('M / L')
  await window.screenshot({ path: screenshotPath('28-task-level-edit') })
  await drawer.locator('[data-testid="dispatch-save"]').click()
  await expect(row).toContainText('L4', { timeout: 20_000 })
  await window.screenshot({ path: screenshotPath('29-task-level-saved') })
})
