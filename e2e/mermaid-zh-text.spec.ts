import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * mermaid 图里的中文文字（TK-708）：流程图、时序图、状态图的文字都是浅色（深色主题），
 * 不能出现深色字叠在深色底上的情况；带中文的标签也不超出它所在的框。合成内容，不写真实项目。
 */

let app: AppInstance

const FLOW = [
  'flowchart TD',
  '  A[开始处理请求] --> B{是否通过审核?}',
  '  B -->|是通过| C["第一行文字<br/>第二行 mixed 中英文"]',
  '  B -->|否| D[退回并通知负责人，等待补充材料后重新提交]',
  '  subgraph S1[子流程标题很长的中文区域]',
  '    E[子节点中文] --> F(圆角节点)',
  '  end',
  '  C --> S1',
].join('\n')
const SEQ = ['sequenceDiagram', '  participant 用户', '  participant 服务端', '  用户->>服务端: 提交请求内容很长很长很长', '  服务端-->>用户: 返回结果说明'].join('\n')
const STATE = ['stateDiagram-v2', '  [*] --> 待处理', '  待处理 --> 处理中: 开始执行任务', '  处理中 --> 已完成: 全部通过'].join('\n')

function seed(): void {
  const dir = join(app.env.dataDir, 'projects', 'psi', 'discussions')
  mkdirSync(dir, { recursive: true })
  const body = ['中文图讨论', '', '## 讨论记录', '', '### 2026-12-31 10:00 · psi-architect', '', '```mermaid', FLOW, '```', '', '```mermaid', SEQ, '```', '', '```mermaid', STATE, '```', ''].join('\n')
  const front = ['---', 'id: "D-41"', 'title: "中文图讨论"', 'status: "discussing"', 'createdBy: "psi-architect"', 'subscribers: ["psi-architect"]', 'linkedDocs: []', 'createdAt: "2026-12-31T01:00:00.000Z"', 'updatedAt: "2026-12-31T02:00:00.000Z"', '---', ''].join('\n')
  writeFileSync(join(dir, 'D-41-zh-mermaid.md'), front + body + '\n')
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

test('创建项目 Psi 并播种含中文的三种 mermaid 图', async () => {
  await createProjectViaUi(app.window, { name: 'Psi', repoPath: app.env.repoPath })
  seed()
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '中文图讨论' })).toBeVisible({ timeout: 30_000 })
})

test('中文文字是浅色且不超出所在的框', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '中文图讨论' }).click()
  await window.locator('text=展开全文').first().click().catch(() => undefined)
  const blocks = window.locator('[data-testid="mermaid-block"]')
  await expect(blocks).toHaveCount(3, { timeout: 30_000 })
  const report = await window.evaluate(() => {
    const lum = (rgb: string): number => {
      const m = rgb.match(/\d+(\.\d+)?/g)?.map(Number) ?? [0, 0, 0]
      return ((m[0] ?? 0) + (m[1] ?? 0) + (m[2] ?? 0)) / 3
    }
    const bad: string[] = []
    document.querySelectorAll('[data-testid="mermaid-block"] .mermaid-svg svg').forEach((svg, i) => {
      svg.querySelectorAll('text').forEach((t) => {
        if (!t.textContent?.trim()) return
        // 颜色可能设在子元素 tspan 上（text 本身取默认值），以实际涂色的元素为准
        const painted = t.querySelector('tspan') ?? t
        if (lum(getComputedStyle(painted).fill) < 128) bad.push(`svg${i} 文字「${t.textContent.slice(0, 12)}」颜色偏暗（${getComputedStyle(t).fill} / ${getComputedStyle(painted).fill}）`)
      })
      svg.querySelectorAll('foreignObject').forEach((fo) => {
        const el = fo.querySelector('span, div') as HTMLElement | null
        if (!el?.textContent?.trim()) return
        if (lum(getComputedStyle(el).color) < 128) bad.push(`svg${i} 标签「${el.textContent.slice(0, 12)}」颜色偏暗`)
        const box = fo.getBoundingClientRect()
        const inner = el.getBoundingClientRect()
        if (inner.width > box.width + 1 || inner.height > box.height + 1) bad.push(`svg${i} 标签「${el.textContent.slice(0, 12)}」超出框`)
      })
    })
    return bad
  })
  expect(report).toEqual([])
  await window.screenshot({ path: screenshotPath('tk708-zh-mermaid-after') })
})

test('界面缩放后重新渲染，长中文标签换行且右边不被裁掉 (TK-709)', async () => {
  const { window, electronApp } = app
  const blocks = window.locator('[data-testid="mermaid-block"]')
  const setZoomLevel = (level: number): Promise<void> => electronApp.evaluate(({ BrowserWindow }, l) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.setZoomLevel(l)), level)
  // ⌘- / ⌘+ 每按一次缩放级别变 0.5；mermaid 在渲染时量尺寸，所以每档都要重新加载
  for (const level of [-1, -0.5, 0.5, 1]) {
    await setZoomLevel(level)
    await window.reload()
    const item = window.locator('.discussion-item', { hasText: '中文图讨论' })
    await expect(item).toBeVisible({ timeout: 30_000 })
    await expect(async () => {
      if ((await blocks.count()) === 0) await item.click()
      await window.locator('text=展开全文').first().click({ timeout: 500 }).catch(() => undefined)
      await expect(blocks).toHaveCount(3, { timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
    const cut = await window.evaluate(() => {
      const bad: string[] = []
      document.querySelectorAll('[data-testid="mermaid-block"] .mermaid-svg foreignObject').forEach((fo) => {
        const range = document.createRange()
        range.selectNodeContents(fo)
        const box = fo.getBoundingClientRect()
        // 量文字每一行本身，而不是外层元素：被裁掉的是超出 foreignObject 的部分
        const over = Math.max(0, ...[...range.getClientRects()].map((r) => Math.max(r.right - box.right, r.bottom - box.bottom)))
        if (over > 1) bad.push(`「${fo.textContent?.slice(0, 12)}」超出 ${over.toFixed(0)}px`)
      })
      return bad
    })
    if (level === -0.5) await window.screenshot({ path: screenshotPath('tk709-zh-mermaid-zoomed') })
    expect(cut, `缩放级别 ${level}`).toEqual([])
  }
  await setZoomLevel(0)
})
