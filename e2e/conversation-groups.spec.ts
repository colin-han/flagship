import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { seedEvents } from './helpers/timeline'

/** 主入口显示方式（D-99，TK-473 / TK-511）：对话分组（默认）与时间线；有新回应时整组移到底部。 */

let app: AppInstance
let projectDir = ''

const ev = (seq: number, actor: string, kind: string, text: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ seq, ts: `2026-01-01T00:${String(seq).padStart(2, '0')}:00.000Z`, actor, kind, text, ...extra })

test.beforeAll(async () => {
  app = await launchApp()
  projectDir = join(app.env.dataDir, 'projects', 'eta')
  mkdirSync(projectDir, { recursive: true })
  const a = 'eta-dev-architect'
  const events = [
    ev(1, 'user', 'user_input', '问题甲：进展如何？', { mentions: [a] }),
    ev(2, 'flagship-app', 'routed', `→ ${a}: 由 triage 转发`, { inputSeq: 1 }),
    ev(3, 'user', 'user_input', '问题乙：发布了吗？', { mentions: [a] }),
    ev(4, 'flagship-app', 'routed', `→ ${a}: 由 triage 转发`, { inputSeq: 3 }),
    ev(5, a, 'message_to_user', '回应甲（第一条）', { inputSeq: 1 }),
    ev(6, a, 'message_to_user', '回应乙', { inputSeq: 3 }),
    ev(7, a, 'message_to_user', '主动汇报：无关联的消息')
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

const setView = (view: 'grouped' | 'timeline' | null): Promise<unknown> =>
  app.window.evaluate((v) => (window as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ mainEntryView: v }), view)

const texts = async (): Promise<string[]> =>
  (await app.window.locator('.event').allInnerTexts()).flatMap((t) => (/(问题[甲乙]|回应[甲乙]|主动汇报)/.exec(t) ? [/(问题[甲乙]|回应[甲乙]|主动汇报)/.exec(t)?.[1] ?? ''] : []))

test('对话分组（默认）：回应紧跟输入，新回应使整组移到底部；切到时间线后按时间排', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Eta', repoPath: app.env.repoPath })
  await expect(window.getByText('回应甲（第一条）')).toBeVisible({ timeout: 30_000 })
  // 新数据目录没有 mainEntryView：默认对话分组，回应紧跟各自的输入
  const order = async (): Promise<string[]> => await texts()
  expect(await order()).toEqual(['问题甲', '回应甲', '问题乙', '回应乙', '主动汇报'])
  await expect(window.locator('.event.in-conversation')).toHaveCount(2)
  await window.screenshot({ path: screenshotPath('473-grouped-default') })

  // 显式切到时间线（设置立即生效）：两个问题在前，回应在后
  await setView('timeline')
  await expect.poll(order).toEqual(['问题甲', '问题乙', '回应甲', '回应乙', '主动汇报'])
  await window.screenshot({ path: screenshotPath('474-timeline-mode') })

  // 切回默认（清空设置）：甲又有新回应时整组移到底部（在无关联的主动汇报之后）
  await setView(null)
  await expect.poll(order).toEqual(['问题甲', '回应甲', '问题乙', '回应乙', '主动汇报'])
  seedEvents(projectDir, [JSON.parse(ev(900, 'eta-dev-architect', 'message_to_user', '回应甲（新）', { inputSeq: 1 }))])
  await window.reload()
  await expect(window.getByText('回应甲（新）')).toBeVisible({ timeout: 30_000 })
  await expect.poll(order).toEqual(['问题乙', '回应乙', '主动汇报', '问题甲', '回应甲', '回应甲'])
  await window.screenshot({ path: screenshotPath('475-grouped-new-reply-moved-to-bottom') })

  // 时间线下原样按时间排
  await setView('timeline')
  await expect.poll(order).toEqual(['问题甲', '问题乙', '回应甲', '回应乙', '主动汇报', '回应甲'])
})

// 回复 / 追问并入原分组（TK-482）：回复某组里的一条回应，新输入和随后的回应出现在该组内，整组移到底部
test('对话分组：追问某组里的回应，追问与它的回应并入该组，整组移到底部', async () => {
  const { window } = app
  const a = 'eta-dev-architect'
  const order = async (): Promise<string[]> =>
    // 追问输入带「回应乙」的引用前缀，所以先按优先级找追问 / 回应追问，再找其他
    (await window.locator('.event').allInnerTexts()).flatMap((t) => {
      const hit = ['回应追问', '追问乙', '问题甲', '问题乙', '回应甲', '回应乙', '主动汇报'].find((k) => t.includes(k))
      return hit ? [hit] : []
    })
  await setView('grouped')
  await expect.poll(order).toEqual(['问题乙', '回应乙', '主动汇报', '问题甲', '回应甲', '回应甲'])
  await window.screenshot({ path: screenshotPath('482-before-followup') })
  // 用户在「回应乙」（seq 6）上追问：带 replyTo；随后 Architect 回应追问（seq 取大值，避开 app 运行中自己追加的会话事件）
  seedEvents(
    projectDir,
    [
      ev(5001, 'user', 'user_input', '追问乙：具体是哪天？', { mentions: [a], ts: '2026-01-01T01:01:00.000Z', replyTo: { seq: 6, actor: a, excerpt: '回应乙' } }),
      ev(5002, 'flagship-app', 'routed', `→ ${a}: 由 triage 转发`, { inputSeq: 5001, ts: '2026-01-01T01:01:01.000Z' }),
      ev(5003, a, 'message_to_user', '回应追问：下周三', { inputSeq: 5001, ts: '2026-01-01T01:02:00.000Z' })
    ].map((e) => JSON.parse(e))
  )
  await window.reload()
  await expect(window.getByText('回应追问：下周三')).toBeVisible({ timeout: 30_000 })
  // 追问与它的回应并入乙组（紧跟「回应乙」），乙组因有新消息移到底部；甲组留在中间
  await expect.poll(order).toEqual(['主动汇报', '问题甲', '回应甲', '回应甲', '问题乙', '回应乙', '追问乙', '回应追问'])
  await expect(window.locator('.event.follow-up')).toHaveCount(1)
  // 分组模式下并入组的追问不再显示引用摘要（原消息就在附近，TK-484）
  await expect(window.locator('.event.follow-up [data-testid="reply-quote"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('484-grouped-followup-no-quote') })
  // 切回时间线：同一条追问恢复引用摘要
  await setView('timeline')
  await expect(window.locator('.event', { hasText: '追问乙：具体是哪天？' }).locator('[data-testid="reply-quote"]')).toHaveCount(1)
})

// 接着上一条说（TK-609）：带 followUpOf 的独立消息并入上一条所在的组；右键「移出这个会话」后分开，重新加载仍然分开
test('对话分组：接着上一条说的消息并入上一组，右键可移出', async () => {
  const { window } = app
  const a = 'eta-dev-architect'
  await setView('grouped')
  seedEvents(
    projectDir,
    [
      ev(6001, 'user', 'user_input', '接着问：包括回滚吗？', { followUpOf: 5001, ts: '2026-01-01T02:00:00.000Z' }),
      ev(6002, 'flagship-app', 'routed', `→ ${a}: 由 triage 转发`, { inputSeq: 6001, ts: '2026-01-01T02:00:01.000Z' }),
      ev(6003, a, 'message_to_user', '回应接着问：包括', { inputSeq: 6001, ts: '2026-01-01T02:01:00.000Z' })
    ].map((e) => JSON.parse(e))
  )
  await window.reload()
  const row = window.locator('.event', { hasText: '接着问：包括回滚吗？' })
  await expect(row).toHaveClass(/follow-up/, { timeout: 30_000 })
  await expect(row.locator('[data-testid="reply-quote"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('609-follow-up-grouped') })

  await row.click({ button: 'right' })
  await window.screenshot({ path: screenshotPath('609-follow-up-menu') })
  await window.getByTestId('message-menu-detach-follow-up').click()
  await expect(row).not.toHaveClass(/follow-up/)
  await window.screenshot({ path: screenshotPath('609-follow-up-detached') })
  await window.reload()
  await expect(row).toBeVisible({ timeout: 30_000 })
  await expect(row).not.toHaveClass(/follow-up/)
})
