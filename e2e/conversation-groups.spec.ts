import { expect, test } from '@playwright/test'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 主入口显示方式（D-99，TK-473）：时间线（默认）与对话分组；有新回应时整组移到底部。 */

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

const setView = (view: 'grouped' | null): Promise<unknown> =>
  app.window.evaluate((v) => (window as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ mainEntryView: v }), view)

const texts = async (): Promise<string[]> =>
  (await app.window.locator('.event').allInnerTexts()).flatMap((t) => (/(问题[甲乙]|回应[甲乙]|主动汇报)/.exec(t) ? [/(问题[甲乙]|回应[甲乙]|主动汇报)/.exec(t)?.[1] ?? ''] : []))

test('时间线（默认）按时间排；切到对话分组后回应紧跟输入，新回应使整组移到底部', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Eta', repoPath: app.env.repoPath })
  await expect(window.getByText('回应甲（第一条）')).toBeVisible({ timeout: 30_000 })
  // 默认时间线：两个问题在前，回应在后
  const order = async (): Promise<string[]> => await texts()
  expect(await order()).toEqual(['问题甲', '问题乙', '回应甲', '回应乙', '主动汇报'])
  await window.screenshot({ path: screenshotPath('473-timeline-mode') })

  // 切到对话分组（设置立即生效）
  await setView('grouped')
  await expect.poll(order).toEqual(['问题甲', '回应甲', '问题乙', '回应乙', '主动汇报'])
  await expect(window.locator('.event.in-conversation')).toHaveCount(2)
  await window.screenshot({ path: screenshotPath('474-grouped-mode') })

  // 甲又有新回应：整组移到底部（在无关联的主动汇报之后），再切回时间线恢复原样
  appendFileSync(join(projectDir, 'events.jsonl'), `${ev(900, 'eta-dev-architect', 'message_to_user', '回应甲（新）', { inputSeq: 1 })}\n`)
  await window.reload()
  await expect(window.getByText('回应甲（新）')).toBeVisible({ timeout: 30_000 })
  await expect.poll(order).toEqual(['问题乙', '回应乙', '主动汇报', '问题甲', '回应甲', '回应甲'])
  await window.screenshot({ path: screenshotPath('475-grouped-new-reply-moved-to-bottom') })
  await setView(null)
  await expect.poll(order).toEqual(['问题甲', '问题乙', '回应甲', '回应乙', '主动汇报', '回应甲'])
})
