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
  '  D --> G[Please wait for the reviewer to confirm the change before resubmitting]',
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

/** 超过换行宽度（200px）的标签开头：中文与纯英文各一个 */
const LONG_LABELS = ['退回并通知负责人', 'Please wait']

/** 量每个标签的文字行本身（超出 foreignObject 的部分会被裁掉），并检查长标签确实换成了多行 */
const labelProblems = (): Promise<string[]> =>
  app.window.evaluate((longLabels) => {
    const bad: string[] = []
    const wrapped = new Set<string>()
    document.querySelectorAll('[data-testid="mermaid-block"] .mermaid-svg foreignObject').forEach((fo) => {
      const text = fo.textContent?.trim()
      if (!text) return
      const range = document.createRange()
      range.selectNodeContents(fo)
      const box = fo.getBoundingClientRect()
      const over = Math.max(0, ...[...range.getClientRects()].map((r) => Math.max(r.right - box.right, r.bottom - box.bottom)))
      if (over > 1) bad.push(`「${text.slice(0, 12)}」超出 ${over.toFixed(0)}px`)
      const long = longLabels.find((l) => text.startsWith(l))
      // foreignObject 的 height 是渲染时写死的排版高度：单行约 24，换行后约 48 起（缩放下带小数误差，取中间值判断）
      if (long && Number(fo.getAttribute('height')) > 36) wrapped.add(long)
    })
    for (const l of longLabels) if (!wrapped.has(l)) bad.push(`长标签「${l}」没有换行`)
    return bad
  }, LONG_LABELS)

const setZoomLevel = (level: number): Promise<void> =>
  app.electronApp.evaluate(({ BrowserWindow }, l) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.setZoomLevel(l)), level)

/** 重新加载并等三张图画好（mermaid 在渲染时量尺寸，图按源码缓存，换缩放要重新加载才会重画） */
async function reloadAndRender(): Promise<void> {
  const { window } = app
  await window.reload()
  const blocks = window.locator('[data-testid="mermaid-block"]')
  const item = window.locator('.discussion-item', { hasText: '中文图讨论' })
  await expect(item).toBeVisible({ timeout: 30_000 })
  await expect(async () => {
    if ((await blocks.count()) === 0) await item.click()
    await window.locator('text=展开全文').first().click({ timeout: 500 }).catch(() => undefined)
    await expect(blocks).toHaveCount(3, { timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

test('界面缩放后渲染，长标签换行且不被裁掉；画好后再缩放也不裁 (TK-709)', async () => {
  // ⌘- / ⌘+ 每按一次缩放级别变 0.5
  for (const level of [-1, -0.5, 0.5, 1, 1.5]) {
    await setZoomLevel(level)
    await reloadAndRender()
    if (level === -0.5) await app.window.screenshot({ path: screenshotPath('tk709-zh-mermaid-zoomed') })
    expect(await labelProblems(), `缩放级别 ${level} 下渲染`).toEqual([])
  }
  await setZoomLevel(0)
  await reloadAndRender()
  for (const level of [1.5, -1]) {
    await setZoomLevel(level)
    await expect.poll(labelProblems, { message: `画好后缩放到级别 ${level}` }).toEqual([])
  }
  await setZoomLevel(0)
})
