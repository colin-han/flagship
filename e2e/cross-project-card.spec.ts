import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 跨项目卡片（TK-362 / D-68）：注入两条 X-n（一条进行中、一条已结束）的话题与时间线事件，
 * 卡片显示对方项目名、X-n、类型与状态；展开能看到完整往返；「对本项目 Architect 说」把 X-n 填进输入框。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // 播种 cross-project.json（应用数据目录）与项目 xray 的时间线事件。项目在用例里通过界面创建，slug 为 xray。
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const threads = [
    {
      id: 'X-1',
      kind: 'question',
      from: 'elm-query',
      fromName: 'Demo 查询',
      to: 'xray',
      toName: 'Xray',
      status: 'active',
      createdAt: now,
      messages: [
        { n: 1, from: 'elm-query', body: '**接口**返回什么格式？\n\n请给一个样例。', at: now },
        { n: 2, from: 'xray', body: '返回 JSON 数组，样例见下。', at: now + 60_000 }
      ]
    },
    {
      id: 'X-2',
      kind: 'request',
      from: 'xray',
      fromName: 'Xray',
      to: 'elm-query',
      toName: 'Demo 查询',
      status: 'ended',
      endReason: '对方已建任务',
      endedAt: now + 120_000,
      createdAt: now + 120_000,
      messages: [{ n: 1, from: 'xray', body: '请补一个分页参数。', at: now + 120_000 }]
    }
  ]
  writeFileSync(join(app.env.dataDir, 'cross-project.json'), JSON.stringify({ counter: 2, threads }, null, 2))
  const projectDir = join(app.env.dataDir, 'projects', 'xray')
  mkdirSync(projectDir, { recursive: true })
  const events = [
    { seq: 1, ts: '2026-01-01T00:00:00.000Z', actor: 'flagship', kind: 'cross_project', ref: 'X-1', text: 'Demo 查询 → Xray：发起提问 X-1' },
    { seq: 2, ts: '2026-01-01T00:02:00.000Z', actor: 'flagship', kind: 'cross_project', ref: 'X-2', text: 'Xray → Demo 查询：发起请求 X-2' }
  ]
  writeFileSync(join(projectDir, 'events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`)
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Xray', async () => {
  await createProjectViaUi(app.window, { name: 'Xray', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Xray')
})

test('时间线显示跨项目卡片：对方项目名、X-n、类型与状态', async () => {
  const { window } = app
  const cards = window.getByTestId('cross-card')
  await expect(cards).toHaveCount(2)
  const first = window.locator('[data-testid="cross-card"][data-xid="X-1"]')
  await expect(first).toContainText('Demo 查询')
  await expect(first).toContainText('问答')
  await expect(first.getByTestId('cross-card-status')).toHaveText('进行中')
  await expect(first).toContainText('返回 JSON 数组，样例见下。')
  const second = window.locator('[data-testid="cross-card"][data-xid="X-2"]')
  await expect(second.getByTestId('cross-card-status')).toHaveText('已结束')
  await expect(second).toContainText('请求')
  await window.screenshot({ path: screenshotPath('163-cross-project-card') })
})

test('展开看到完整往返记录（markdown 渲染），收起后隐藏', async () => {
  const { window } = app
  const first = window.locator('[data-testid="cross-card"][data-xid="X-1"]')
  await expect(first.getByTestId('cross-card-thread')).toHaveCount(0)
  await first.getByTestId('cross-card-toggle').click()
  const thread = first.getByTestId('cross-card-thread')
  await expect(thread).toContainText('请给一个样例。')
  await expect(thread.locator('strong')).toHaveText('接口')
  await expect(thread.locator('.cross-card-msg')).toHaveCount(2)
  await window.screenshot({ path: screenshotPath('164-cross-project-card-expanded') })
  await first.getByTestId('cross-card-toggle').click()
  await expect(first.getByTestId('cross-card-thread')).toHaveCount(0)
})

test('「对本项目 Architect 说」把 X-n 填进主入口输入框；已结束的跨项目消息没有这个按钮', async () => {
  const { window } = app
  const first = window.locator('[data-testid="cross-card"][data-xid="X-1"]')
  await first.getByTestId('cross-card-say').click()
  await expect(window.locator('.composer textarea')).toHaveValue(/X-1 $/)
  const second = window.locator('[data-testid="cross-card"][data-xid="X-2"]')
  await expect(second.getByTestId('cross-card-say')).toHaveCount(0)
})
