import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * mermaid 语法错误不残留（TK-433）：讨论里语法有误的 mermaid 代码块回退显示源码与错误提示，
 * 窗口底部（body 直接子节点）不出现 mermaid 的错误图或临时节点。
 */

let app: AppInstance

const BAD_SOURCE = 'graph TD\n  A-->'

function seed(): void {
  const dir = join(app.env.dataDir, 'projects', 'psi', 'discussions')
  mkdirSync(dir, { recursive: true })
  const body = ['流程图讨论', '', '## 讨论记录', '', '### 2026-12-07 10:00 · psi-architect', '', '流程草稿：', '', '```mermaid', BAD_SOURCE, '```', ''].join('\n')
  const front = [
    '---',
    'id: "D-31"',
    'title: "语法有误的流程图"',
    'status: "discussing"',
    'createdBy: "psi-architect"',
    'subscribers: ["psi-architect"]',
    'linkedDocs: []',
    'createdAt: "2026-12-07T01:00:00.000Z"',
    'updatedAt: "2026-12-07T02:00:00.000Z"',
    '---',
    '',
  ].join('\n')
  writeFileSync(join(dir, 'D-31-bad-mermaid.md'), front + body + '\n')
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

test('创建项目 Psi 并播种含语法错误 mermaid 的讨论', async () => {
  await createProjectViaUi(app.window, { name: 'Psi', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Psi')
  seed()
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '语法有误的流程图' })).toBeVisible({ timeout: 30_000 })
})

test('错误 mermaid 回退显示源码与错误提示，窗口底部没有错误图残留', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '语法有误的流程图' }).click()
  const failed = window.locator('[data-testid="mermaid-failed"]')
  await expect(failed).toBeVisible({ timeout: 20_000 })
  await expect(failed).toContainText('mermaid 图渲染失败')
  await expect(failed.locator('pre')).toContainText('A-->')
  // mermaid 失败时会把错误图 / 临时节点直接挂在 body 下；这里应一个都没有
  const residue = await window.evaluate(() =>
    [...document.body.children]
      .filter((el) => el.tagName === 'svg' || /^d?mmd/.test(el.id) || el.textContent?.includes('Syntax error'))
      .map((el) => el.id || el.tagName),
  )
  expect(residue).toEqual([])
  await window.screenshot({ path: screenshotPath('95-mermaid-error-source') })
})
