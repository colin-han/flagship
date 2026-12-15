import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主时间线降噪（二）（本机看板 TK-28）：时间线上只有 error（含旧的无分级 error）标红；
 * notice（warn / info）折叠进「提示」计数、同一 issueKey 的重复报告合并成一行显示累计；
 * 「已恢复」合并显示；「知道了」让该行立即变非红色。
 */

let app: AppInstance

const ev = (seq: number, kind: string, text: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ seq, ts: `2026-01-01T00:0${seq}:00.000Z`, actor: 'flagship', kind, text, ...extra })

test.beforeAll(async () => {
  app = await launchApp()
  const projectDir = join(app.env.dataDir, 'projects', 'eta')
  mkdirSync(projectDir, { recursive: true })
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
  // 项目刚创建时会话事件还在陆续到达，时间线贴底时自动滚动会触发 PopMenu 的「滚动即关闭」，右键菜单刚弹开就被关掉。
  // 两道防线：先往上滚一点停掉「贴底跟随」，新事件不再触发滚动；万一还是被打断（如时间线不够高、滚不动），
  // 「右键 → 点击」整段重试，成功一次就停，不会重复点。
  await window.locator('.timeline').evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight - 400
  })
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
