import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 主入口输入下方的处理状态行与追问直达（D-96 M3 / M4，TK-471）。 */

let app: AppInstance

const ev = (seq: number, actor: string, kind: string, text: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ seq, ts: `2026-01-01T00:0${seq}:00.000Z`, actor, kind, text, ...extra })

test.beforeAll(async () => {
  app = await launchApp()
  const projectDir = join(app.env.dataDir, 'projects', 'zeta')
  mkdirSync(projectDir, { recursive: true })
  const events = [
    // 输入一：已转交且已回复（显式 inputSeq）
    ev(1, 'user', 'user_input', '进展如何？', { mentions: ['zeta-dev-architect'] }),
    ev(2, 'flagship-app', 'routed', '→ zeta-dev-architect: 回复直达', { inputSeq: 1 }),
    ev(3, 'zeta-dev-architect', 'message_to_user', '目前完成 80%，剩余在收尾。', { inputSeq: 1 }),
    // 输入二：已转交，还没有回应
    ev(4, 'user', 'user_input', '再查一下 TK-9', { mentions: ['zeta-dev-task-manager'] }),
    ev(5, 'flagship-app', 'routed', '→ zeta-dev-task-manager: 由 triage 转发', { inputSeq: 4 }),
    // 输入三：已转成任务
    ev(6, 'user', 'user_input', '加一个暗色主题', { mentions: ['zeta-dev-architect'] }),
    ev(7, 'flagship-app', 'routed', '→ zeta-dev-architect: 由 triage 转发', { inputSeq: 6 }),
    ev(8, 'zeta-dev-architect', 'task_created', '创建任务：暗色主题', { ref: 'TK-12', inputSeq: 6 })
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

test('输入下方显示处理状态；agent 消息上的「追问」把回复直接发给发送者', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Zeta', repoPath: app.env.repoPath })
  const rowOf = (text: string) => window.locator('.event.ev-user', { hasText: text })
  await expect(rowOf('进展如何？')).toBeVisible({ timeout: 30_000 })
  await expect(rowOf('进展如何？').locator('[data-testid="input-status"]')).toHaveAttribute('data-status', 'replied')
  await expect(rowOf('再查一下 TK-9').locator('[data-testid="input-status"]')).toHaveAttribute('data-status', /^(routed|working)$/)
  await expect(rowOf('加一个暗色主题').locator('[data-testid="input-status"]')).toContainText('已转成 TK-12')
  await window.screenshot({ path: screenshotPath('471-input-status-lines') })

  // 追问：agent 消息上的按钮文案是「追问」，点击后输入框带引用
  const msg = window.locator('.event', { hasText: '目前完成 80%' }).first()
  await msg.hover()
  const btn = msg.locator('[data-testid="reply-btn"]')
  await expect(btn).toContainText('追问')
  await btn.click()
  await window.locator('.composer textarea').fill('那剩下的什么时候好？')
  await window.locator('.composer textarea').press('Meta+Enter')
  const sent = rowOf('那剩下的什么时候好？')
  await expect(sent).toBeVisible()
  // 直达：不经分诊，不会停在「分诊中…」，时间线立即出现转发标记与状态行
  await expect(sent.locator('.route-badge')).toContainText('architect')
  await expect(sent.locator('.route-badge.pending')).toHaveCount(0)
  await expect(sent.locator('[data-testid="input-status"]')).toBeVisible()
  await window.screenshot({ path: screenshotPath('472-followup-direct') })
})
