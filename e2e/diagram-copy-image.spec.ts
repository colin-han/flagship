import { expect, test, type Locator } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * mermaid 图右键「复制图片」（TK-738）：放大预览、时间线消息、话题里的图。
 * 主进程的剪贴板写入换成记录器，不读写系统剪贴板；复制出的 PNG 另存为截图供人查看。
 */

let app: AppInstance

const FLOW = 'flowchart LR\n  A["开始处理<br/>第二行：较长的中文说明文字"] -->|连线上的中文| B{是否通过？}\n  B -->|通过| C[合并到主工作分支]\n  B -->|打回| D["退回修改 and fix"]\n  subgraph 验收阶段\n    C\n  end'
const SEQ = 'sequenceDiagram\n  participant U as 用户\n  participant A as 架构师\n  U->>A: 提出需求：复制图片\n  Note over U,A: 这是一段跨两列的中文备注<br/>第二行\n  A-->>U: 已建任务'
const block = (s: string): string => ['```mermaid', s, '```'].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  const dir = join(app.env.dataDir, 'projects', 'lambda')
  mkdirSync(join(dir, 'discussions'), { recursive: true })
  const event = { seq: 1, ts: '2026-01-01T00:01:00.000Z', actor: 'lambda-architect', kind: 'message_to_user', text: `流程如下：\n\n${block(FLOW)}` }
  writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`)
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

interface Copied {
  png: string
  width: number
  height: number
}

const copied = (): Promise<Copied[]> => app.electronApp.evaluate(() => (globalThis as unknown as { copiedImages: Copied[] }).copiedImages)

/** 右键图、点「复制图片」，返回写进（替身）剪贴板的图片并存成文件。 */
async function copyImage(diagram: Locator, file: string): Promise<Copied> {
  const before = (await copied()).length
  await expect(app.window.locator('.diagram-copied')).toHaveCount(0)
  await diagram.click({ button: 'right' })
  await app.window.getByTestId('diagram-copy-image').click()
  await expect(app.window.locator('.diagram-copied')).toBeVisible()
  await expect.poll(async () => (await copied()).length).toBe(before + 1)
  const image = (await copied()).at(-1) as Copied
  writeFileSync(screenshotPath(file), Buffer.from(image.png, 'base64'))
  return image
}

test('创建项目并换掉剪贴板写入', async () => {
  await createProjectViaUi(app.window, { name: 'Lambda', repoPath: app.env.repoPath })
  const body = ['时序讨论', '', block(SEQ), '', '## 讨论记录', '', '### 2026-12-01 10:00 · lambda-architect', '', block('graph TD\n  A --> B'), '', ''].join('\n')
  const meta = { id: 'D-31', title: '时序图讨论', status: 'discussing', createdBy: 'lambda-architect', subscribers: [], linkedDocs: [], createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' }
  const front = ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', ''].join('\n')
  writeFileSync(join(app.env.dataDir, 'projects', 'lambda', 'discussions', 'D-31-seq.md'), front + body)
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '时序图讨论' })).toBeVisible({ timeout: 30_000 })
  await app.electronApp.evaluate(({ clipboard }) => {
    const g = globalThis as unknown as { copiedImages: unknown[] }
    g.copiedImages = []
    clipboard.write = async (items) => {
      const blob = (await items[0]?.getType('image/png')) as Blob
      const bytes = Buffer.from(await blob.arrayBuffer())
      // PNG 的宽高在文件头里
      g.copiedImages.push({ png: bytes.toString('base64'), width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) })
    }
  })
})

test('时间线消息里的图：消息菜单最前面多「复制图片」，原有项目不变；图外右键没有它', async () => {
  const row = app.window.locator('#ev-1')
  const svg = row.locator('.mermaid-svg svg')
  await expect(svg).toBeVisible({ timeout: 30_000 })
  const items = app.window.getByTestId('pop-menu').getByRole('menuitem')
  await row.locator('.event-head').click({ button: 'right' })
  const plain = await items.allTextContents()
  expect(plain).not.toContain('复制图片')
  await app.window.keyboard.press('Escape')
  await svg.click({ button: 'right' })
  expect(await items.allTextContents()).toEqual(['复制图片', ...plain])
  await app.window.screenshot({ path: screenshotPath('738-row-menu') })
  await app.window.keyboard.press('Escape')
  const natural = await svg.evaluate((el) => (el as unknown as SVGSVGElement).viewBox.baseVal.width)
  const image = await copyImage(svg, '738-flowchart')
  // 整张图、2 倍、四周留边，与窗口里缩放后的大小无关
  expect(Math.abs(image.width - (natural + 32) * 2)).toBeLessThanOrEqual(1)
})

test('放大预览：菜单在遮罩之上，Esc 先关菜单，点菜单和关菜单都不关预览', async () => {
  const { window } = app
  await window.locator('#ev-1 .mermaid-svg svg').click()
  const lightbox = window.getByTestId('lightbox')
  const svg = lightbox.locator('svg').first()
  await expect(svg).toBeVisible()
  await svg.click({ button: 'right' })
  await expect(window.getByTestId('pop-menu').getByRole('menuitem')).toHaveText(['复制图片'])
  await window.screenshot({ path: screenshotPath('738-lightbox-menu') })
  await window.keyboard.press('Escape')
  await expect(window.getByTestId('pop-menu')).toHaveCount(0)
  await expect(lightbox).toBeVisible()
  await svg.click({ button: 'right' })
  await lightbox.click({ position: { x: 5, y: 5 } })
  await expect(window.getByTestId('pop-menu')).toHaveCount(0)
  await expect(lightbox).toBeVisible()
  await copyImage(svg, '738-lightbox')
  await expect(lightbox).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(lightbox).toHaveCount(0)
})

test('话题里的图：正文里只弹出「复制图片」，回复里的图并进回复的消息菜单', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '时序图讨论' }).click()
  const svgs = window.locator('.mermaid-svg svg')
  await expect(svgs.filter({ hasText: '复制图片' })).toBeVisible({ timeout: 30_000 })
  const topic = svgs.filter({ hasText: '复制图片' })
  await topic.click({ button: 'right' })
  const items = window.getByTestId('pop-menu').getByRole('menuitem')
  await expect(items).toHaveText(['复制图片'])
  await window.keyboard.press('Escape')
  await copyImage(topic, '738-sequence')
  const reply = window.locator('[data-testid="entry-card"] .mermaid-svg svg')
  await reply.click({ button: 'right' })
  await expect(items.first()).toHaveText('复制图片')
  expect(await items.count()).toBeGreaterThan(1)
})
