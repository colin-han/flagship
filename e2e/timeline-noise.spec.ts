import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主时间线降噪（二）（本机看板 TK-28）：时间线上只有 error（含旧的无分级 error）标红；
 * notice（warn / info）折叠进「提示」计数、同一 issueKey 的重复报告合并成一行显示累计；
 * 「已恢复」合并显示；「知道了」让该行立即变非红色。
 */

let app: AppInstance

const ev = (seq: number, kind: string, text: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ seq, ts: `2026-01-01T00:0${seq}:00.000Z`, actor: 'flagship', kind, text, ...extra })

/** 用例共用的事件集（eta 与 etafollow 两个项目同款）：折叠组 + 未确认的 error 行 */
const events = [
  // 旧的无分级 error：保持红色（不做迁移）
  ev(1, 'error', '会话启动失败：eta-worker-2 启动超时'),
  // 同一 issueKey 的三条 notice（warn 首报 + 两次重复）：合并成一行，显示累计与「已由 TK-5 跟踪」
  ev(2, 'notice', '巡检：命令长时间运行：demo 下的命令 npx server 已运行 30 分钟（已由 TK-5 跟踪）', {
    level: 'warn',
    issueKey: 'eta:longcmd',
    trackedBy: ['TK-5']
  }),
  ev(3, 'notice', '巡检：命令长时间运行：demo 下的命令 npx server 已运行 30 分钟（第 2 次，自 2026-01-01T00:02:00.000Z 起）', {
    level: 'info',
    issueKey: 'eta:longcmd',
    repeat: { count: 2, since: '2026-01-01T00:02:00.000Z' }
  }),
  ev(4, 'notice', '巡检：命令长时间运行：demo 下的命令 npx server 已运行 30 分钟（第 3 次，自 2026-01-01T00:02:00.000Z 起）', {
    level: 'info',
    issueKey: 'eta:longcmd',
    repeat: { count: 3, since: '2026-01-01T00:02:00.000Z' }
  }),
  // 之后「已恢复」：这条 error 不再告警，与恢复标记合并显示为「已恢复」
  ev(5, 'error', 'MCP 服务异常', { issueKey: 'eta:mcp' }),
  ev(6, 'notice', 'MCP 服务异常（已恢复）', { level: 'info', issueKey: 'eta:mcp' }),
  // 现在需要用户亲自处理且无人跟进的新 error：红色，右键里有「知道了，以后不提醒」
  ev(7, 'error', '会话环境自检不一致：eta-architect 的模型配置与主进程不一致', { issueKey: 'eta:env-mismatch' })
]

test.beforeAll(async () => {
  app = await launchApp()
  const projectDir = join(app.env.dataDir, 'projects', 'eta')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'events.jsonl'), `${events.join('\n')}\n`)
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('红色只剩 error；notice 折叠计数、重复合并、「已恢复」不醒目；「知道了」点击后立即变非红', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Eta', repoPath: app.env.repoPath })
  const group = window.locator('[data-testid="event-group"]', { hasText: '会话启动失败' })
  await expect(group.locator('.event-group-head')).toBeVisible({ timeout: 30_000 })

  // 展开折叠组（行只在展开后渲染）
  await group.locator('.event-group-head').click()

  // 红色只剩两条 error（旧 error + 未恢复的新 error）；MCP 的 error 已「已恢复」不再红
  await expect(group.locator('.event.ev-error')).toHaveCount(2)
  // 组摘要：错误与提示分开计数，提示不是告警样式
  const head = group.locator('.event-group-summary')
  await expect(head).toContainText('✖ 错误 2')
  await expect(head).toContainText('提示 ×4')

  // 同一 issueKey 的三条 notice 合并成一行：warn 样式（非红非橙告警文字），显示累计次数与每次时间
  const merged = group.locator('.event.ev-notice-warn', { hasText: '命令长时间运行' })
  await expect(merged).toHaveCount(1)
  await expect(merged.locator('[data-testid="notice-repeat"]')).toContainText('第 3 次')
  await expect(merged.locator('[data-testid="tracked-by"]')).toHaveCount(1)

  // 「已恢复」行：不再醒目（次要色），原文摘要保留
  const recovered = group.locator('.event.ev-recovered', { hasText: '已恢复' })
  await expect(recovered).toHaveCount(1)
  await expect(recovered).toContainText('MCP 服务异常')

  await window.screenshot({ path: screenshotPath('tk28-timeline-noise') })

  // 「知道了，以后不提醒」：右键新 error → 点击后该行立即变非红，红色只剩旧 error。
  // 贴底状态下直接右键：项目刚创建时会话事件还在陆续到达，修复前自动贴底滚动会触发
  // PopMenu 的「滚动即关闭」，菜单刚弹开就被关掉（TK-33 全量测试抓到的偶发）。
  // 修复后（本机看板 TK-35）菜单打开期间的程序滚动从源头暂停，「右键前先往上滚」防线已去掉；
  // 万一还是被打断（如时间线不够高、滚不动），「右键 → 点击」整段重试的 toPass() 兜底保留。
  const errRow = group.locator('.event.ev-error', { hasText: '环境自检不一致' })
  const ackItem = window.locator('[data-testid="message-menu-ack-issue"]')
  await expect(async () => {
    await errRow.click({ button: 'right' })
    await expect(ackItem).toContainText('知道了，以后不提醒', { timeout: 2_000 })
    await ackItem.click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  const ackedRow = group.locator('.event', { hasText: '环境自检不一致' })
  await expect(ackedRow).not.toHaveClass(/ev-error/)
  await expect(ackedRow).toContainText('环境自检不一致') // 文案保留
  await expect(group.locator('.event.ev-error')).toHaveCount(1)
  await window.screenshot({ path: screenshotPath('tk28-timeline-acked') })
})

/** 菜单相对所在行的 y 偏移（验证「菜单贴着那一行」：修复后行怎么动菜单跟着动，偏移不变） */
async function menuOffsetFromRow(page: Page, row: Locator): Promise<number> {
  const rowBox = await row.boundingBox()
  const menuBox = await page.locator('[data-testid="pop-menu"]').boundingBox()
  if (!rowBox || !menuBox) throw new Error('所在行或菜单不可见')
  return rowBox.y - menuBox.y
}

test('贴底状态下右键，期间新事件到达：菜单不被关闭、仍贴着所在行、能点到；关闭后滚到最新（本机看板 TK-35）', async () => {
  const { window } = app
  // 与 eta 同款的事件集：创建项目前写好，创建后折叠组与未确认的 error 行立即可用
  const projectDir = join(app.env.dataDir, 'projects', 'etafollow')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'events.jsonl'), `${events.join('\n')}\n`)

  // 建项目：空态（单独跑本用例时）在本窗口建；已有项目打开（TK-465）则在「＋ 新项目」弹出的新窗口里建
  let win2: Page = window
  if (await window.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).isVisible().catch(() => false)) {
    await createProjectViaUi(window, { name: 'etafollow', repoPath: app.env.repoPath })
  } else {
    const winPromise = app.electronApp.waitForEvent('window')
    await window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
    win2 = await winPromise
    await win2.waitForLoadState('domcontentloaded')
    await fillNewProjectInWindow(win2, { name: 'etafollow', repoPath: app.env.repoPath })
  }

  const group = win2.locator('[data-testid="event-group"]', { hasText: '会话启动失败' })
  await expect(group.locator('.event-group-head')).toBeVisible({ timeout: 30_000 })
  await group.locator('.event-group-head').click()

  // 右键前先把草稿填好（发送用键盘，不产生 mousedown——点击输入框会触发 PopMenu 的「点外面关闭」）
  const ta = win2.locator('.composer textarea')
  await ta.fill('贴底跟随测试消息')

  // 贴底状态下直接右键（不预先往上滚——修复后菜单打开期间程序触发的贴底滚动被暂停）
  const errRow = group.locator('.event.ev-error', { hasText: '环境自检不一致' })
  const ackItem = win2.locator('[data-testid="message-menu-ack-issue"]')
  // 负载下右键可能落空（本机看板 TK-53）：从展开分组到右键之间看板事件仍在陆续渲染，点击点与行错位时
  // 菜单开在别的行上（没有「知道了」项）。轮询重试右键直到菜单出现。
  await expect
    .poll(
      async () => {
        if (await ackItem.isVisible().catch(() => false)) return true
        await errRow.click({ button: 'right' })
        return await ackItem.isVisible().catch(() => false)
      },
      { timeout: 20_000 }
    )
    .toBe(true)
  const relBefore = await menuOffsetFromRow(win2, errRow)

  // 菜单打开期间发送一条消息（焦点移回输入框后按 Enter，全程无 mousedown）：
  // app 自己 append user_input / routed 事件并实时推送到界面——与真实场景（别的会话陆续产生事件）
  // 完全同一条路径。修复前自动贴底滚动会立即关掉菜单；修复后新事件只渲染、不自动滚，菜单存活。
  await ta.focus()
  await win2.keyboard.press('Enter')
  const newMsg = win2.locator('.event', { hasText: '贴底跟随测试消息' })
  await expect(newMsg).toBeVisible() // 新事件已渲染进时间线（经实时推送）
  await expect(ackItem).toBeVisible() // 菜单没有被程序滚动关掉
  // 菜单仍贴着那一行：新事件前后「行顶 - 菜单顶」差值不变（±3px 容差，覆盖 rAF 同步与亚像素误差）
  await expect
    .poll(async () => {
      const rel = await menuOffsetFromRow(win2, errRow)
      return Math.abs(rel - relBefore)
    }, { timeout: 5_000 })
    .toBeLessThan(3)

  // 菜单项真的能点到（「知道了」点击后该行立即变非红：不能用带 ev-error 过滤的定位器断言）
  await ackItem.click()
  await expect(group.locator('.event', { hasText: '环境自检不一致' })).not.toHaveClass(/ev-error/)

  // 菜单关闭后恢复贴底：滚到最新，刚发送的消息（时间线最后一行）在视口内
  await expect(newMsg).toBeInViewport()
  await win2.screenshot({ path: screenshotPath('tk35-menu-follow') })
})
