import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论主题的修改记录与改动标记（TK-297 / TK-570）：卡片上说明改了几次与最近原因；正文左侧标出与所选基准的差异，
 * 悬停 / 点击弹出修改前后对比；修改记录在基准下拉列表里；讨论记录里的「更新了主题」可把基准设为那次修改之前。
 */

let app: AppInstance

const V1 = '1. 方案 A 是否可行？\n2. 子问题 2 未解决\n3. 需要评估成本'
const V2 = '1. 方案 B 是否可行？\n2. 子问题 2 未解决\n3. 需要评估成本'
const V3 = '1. 方案 B 是否可行？\n2. 子问题 2 已解决\n3. 需要评估成本\n4. 新增：发布时间'

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
})

/** 播种一个带 3 个版本的讨论（项目创建之后写入，创建流程要求讨论目录为空）。 */
function seedDiscussion(): void {
  const dir = join(app.env.dataDir, 'projects', 'kappa', 'discussions')
  const hist = join(dir, 'history', 'D-9')
  mkdirSync(hist, { recursive: true })
  const log = [
    '## 讨论记录',
    '',
    '### 2026-11-24 09:50 · kappa-architect',
    '',
    '已修改问题陈述（v2）：方案 A 改为方案 B',
    '',
    '### 2026-11-24 10:05 · kappa-architect',
    '',
    '已修改问题陈述（v3）：子问题 2 已解决，补充发布时间',
    '',
    '### 2026-11-24 10:10 · user',
    '',
    '收到，继续。'
  ].join('\n')
  writeFileSync(
    join(dir, 'D-9-question-history-seed.md'),
    doc({ id: 'D-9', title: '修改记录播种讨论', status: 'discussing', createdBy: 'kappa-architect', subscribers: ['kappa-architect'], linkedDocs: [], questionVersion: 3, createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T02:10:00.000Z' }, `${V3}\n\n${log}`)
  )
  writeFileSync(join(hist, 'v1-20261124T014500000Z.md'), doc({ version: 1, editedAt: '2026-11-24T01:50:00.000Z', editedBy: 'kappa-architect', reason: '方案 A 改为方案 B' }, V1))
  writeFileSync(join(hist, 'v2-20261124T020500000Z.md'), doc({ version: 2, editedAt: '2026-11-24T02:05:00.000Z', editedBy: 'kappa-architect', reason: '子问题 2 已解决，补充发布时间' }, V2))
  seedOthers(dir)
}

const meta = (id: string, title: string, extra: Record<string, string | number> = {}): Record<string, string | number | string[]> => ({
  id,
  title,
  status: 'discussing',
  createdBy: 'kappa-architect',
  subscribers: ['kappa-architect'],
  linkedDocs: [],
  questionVersion: 2,
  createdAt: '2026-11-24T01:00:00.000Z',
  updatedAt: '2026-11-24T02:00:00.000Z',
  ...extra
})

const revision = (dir: string, id: string, name: string, body: string, extra: Record<string, string> = {}): void => {
  const hist = join(dir, 'history', id)
  mkdirSync(hist, { recursive: true })
  writeFileSync(join(hist, `${name}.md`), doc({ version: 1, editedAt: '2026-11-24T01:50:00.000Z', editedBy: 'kappa-architect', reason: '改版', ...extra }, body))
}

const paragraphs = (label: (i: number) => string): string => Array.from({ length: 1000 }, (_, i) => label(i)).join('\n\n')

/** 删除标记、html 主题、2000 行主题 */
function seedOthers(dir: string): void {
  const log = '\n\n## 讨论记录\n'
  writeFileSync(join(dir, 'D-10-delete.md'), doc(meta('D-10', '删除播种讨论'), `保留的段落\n\n新增的段落${log}`))
  revision(dir, 'D-10', 'v1-20261124T014500000Z', '开头会删掉\n\n保留的段落')
  writeFileSync(join(dir, 'D-11-long.md'), doc(meta('D-11', '长主题播种讨论'), `${paragraphs((i) => (i % 100 === 0 ? `第 ${i} 段改过` : `第 ${i} 段`))}${log}`))
  revision(dir, 'D-11', 'v1-20261124T014500000Z', paragraphs((i) => `第 ${i} 段`))
  writeFileSync(join(dir, 'D-12-html.md'), doc(meta('D-12', '网页版本播种讨论', { topicFormat: 'html' }), `网页主题摘要${log}`))
  mkdirSync(join(dir, 'D-12', 'topic'), { recursive: true })
  writeFileSync(join(dir, 'D-12', 'topic', 'index.html'), '<h1>第二版页面</h1>')
  revision(dir, 'D-12', 'v1-20261124T014500000Z', '网页主题摘要', { format: 'html' })
  mkdirSync(join(dir, 'history', 'D-12', 'v1-20261124T014500000Z.topic'), { recursive: true })
  writeFileSync(join(dir, 'history', 'D-12', 'v1-20261124T014500000Z.topic', 'index.html'), '<h1>第一版页面</h1>')
  // 代码块、表格、mermaid
  writeFileSync(join(dir, 'D-13-blocks.md'), doc(meta('D-13', '代码表格播种讨论'), `${blocks('2', 'b = 20', 'B')}${log}`))
  revision(dir, 'D-13', 'v1-20261124T014500000Z', blocks('1', 'b = 2', 'C'))
  // 文本文件主题
  writeFileSync(join(dir, 'D-14-text.md'), doc(meta('D-14', '文本主题播种讨论', { topicFormat: 'text' }), `文本主题摘要${log}`))
  mkdirSync(join(dir, 'D-14', 'topic'), { recursive: true })
  writeFileSync(join(dir, 'D-14', 'topic', 'index.txt'), 'one\ntwo changed\nthree\nfive\nsix\n')
  revision(dir, 'D-14', 'v1-20261124T014500000Z', '文本主题摘要', { format: 'text' })
  mkdirSync(join(dir, 'history', 'D-14', 'v1-20261124T014500000Z.topic'), { recursive: true })
  writeFileSync(join(dir, 'history', 'D-14', 'v1-20261124T014500000Z.topic', 'index.txt'), 'one\ntwo\nthree\nfour\nfive\n')
}

const blocks = (cell: string, line: string, node: string): string =>
  ['说明段落', '', '| 名 | 值 |', '| - | - |', `| 甲 | ${cell} |`, '', '```js', 'a = 1', line, 'c = 3', '```', '', '```mermaid', 'graph TD', `  A --> ${node}`, '```', '', '结尾段落'].join('\n')

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

/** 深色与系统浅色各一张（应用界面只有深色，浅色设置只影响代码高亮与 mermaid） */
async function shoot(name: string): Promise<void> {
  const { window } = app
  await window.screenshot({ path: screenshotPath(name) })
  await window.emulateMedia({ colorScheme: 'light' })
  await window.screenshot({ path: screenshotPath(`${name}-light`) })
  await window.emulateMedia({ colorScheme: 'dark' })
}

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
  seedDiscussion()
  await app.window.reload() // 重新加载看板，读到播种的讨论
  await expect(app.window.locator('.discussion-item', { hasText: '修改记录播种讨论' })).toBeVisible({ timeout: 30_000 })
})

test('默认与上一版本比较：左侧标出改动，卡片说明修改次数与最近原因', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '修改记录播种讨论' }).click()
  const bar = window.locator('[data-testid="question-edited"]')
  await expect(bar).toContainText('主题已更新 2 次')
  await expect(bar).toContainText('子问题 2 已解决，补充发布时间')
  const card = window.locator('[data-testid="question-card"]')
  await expect(card.locator('[data-testid="topic-version"]')).toHaveText('v3')
  await expect(card.locator('[data-testid="baseline-select"]')).toContainText('对比 v2')
  // v2 → v3：第 2 项修改、第 4 项新增
  await expect(card.locator('[data-testid="topic-mark"]')).toHaveCount(2)
  await expect(card.locator('[data-testid="topic-mark"][data-kind="modified"]')).toHaveCount(1)
  await expect(card.locator('[data-testid="topic-mark"][data-kind="added"]')).toHaveCount(1)
  await shoot('90-question-edited-bar')
})

test('悬停弹出对比、移开消失；点击固定，Esc 只关弹框', async () => {
  const { window } = app
  const mark = window.locator('[data-testid="topic-mark"][data-kind="modified"]')
  await mark.hover()
  const pop = window.locator('[data-testid="topic-pop"]')
  await expect(pop.locator('del')).toContainText(['未'])
  await expect(pop.locator('ins')).toContainText(['已'])
  await expect(pop).not.toContainText('+ ')
  await window.locator('[data-testid="question-edited"]').hover()
  await expect(pop).toHaveCount(0)

  await window.locator('[data-testid="topic-mark"][data-kind="added"]').click()
  await window.locator('[data-testid="question-edited"]').hover()
  await expect(pop.locator('ins')).toContainText(['4. 新增：发布时间'])
  await shoot('91-topic-mark-popover')
  await window.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()
  // 键盘可操作
  await mark.focus()
  await window.keyboard.press('Enter')
  await expect(pop).toHaveCount(1)
  await window.locator('[data-testid="question-edited"]').click()
  await expect(pop).toHaveCount(0)
})

test('下拉列表就是修改记录；切换基准、看旧版全文并返回、不比较', async () => {
  const { window } = app
  await window.locator('[data-testid="baseline-select"]').click()
  const list = window.locator('[data-testid="question-history-list"]')
  await expect(list).toContainText('当前版本')
  await expect(list).toContainText('第 2 次修改')
  await expect(list).toContainText('第 1 次修改')
  await expect(list).toContainText('最初版本')
  // 时间线倒序：当前版本在最上，最初版本在最下
  expect(await list.locator('.qh-title').allTextContents()).toEqual(['当前版本', '第 2 次修改', '第 1 次修改', '最初版本'])
  await expect(window.locator('[data-testid="qh-rev-2"]')).toHaveAttribute('aria-current', 'true')
  await shoot('92-baseline-list')

  await window.locator('[data-testid="qh-rev-1"]').click()
  await expect(window.locator('[data-testid="baseline-select"]')).toContainText('对比 v1')
  // v1 → v3：第 1、2 项修改、第 4 项新增
  const marks = window.locator('[data-testid="topic-mark"]')
  await expect(window.locator('[data-testid="topic-mark"][data-kind="modified"]')).not.toHaveCount(0)
  await marks.first().click()
  const pop = window.locator('[data-testid="topic-pop"]')
  await expect(pop.locator('del')).toContainText(['A'])
  await expect(pop.locator('ins')).toContainText(['B'])
  await window.keyboard.press('Escape')

  // 看全文：第 2 版、最初版本；一键返回当前版本
  const body = window.locator('[data-testid="question-card"] .dcard-body')
  await window.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-full-rev-2"]').click()
  await expect(window.locator('[data-testid="old-version-banner"]')).toContainText('旧版本 v2')
  await expect(body).toContainText('方案 B 是否可行')
  await expect(body).toContainText('子问题 2 未解决')
  await expect(marks).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('93-old-version') })
  await window.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-full-initial"]').click()
  await expect(body).toContainText('方案 A 是否可行')
  await window.locator('[data-testid="back-to-current"]').click()
  await expect(body).toContainText('新增：发布时间')
  await expect(window.locator('[data-testid="old-version-banner"]')).toHaveCount(0)

  await window.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-none"]').click()
  await expect(window.locator('[data-testid="baseline-select"]')).toContainText('不比较')
  await expect(marks).toHaveCount(0)
})

test('Esc 先收起下拉列表（详情面板保持打开）；讨论记录里的「查看改动」把基准设为那次修改之前', async () => {
  const { window } = app
  await window.locator('[data-testid="question-card"] [data-testid="topic-version"]').click()
  await expect(window.locator('[data-testid="question-history"]')).toHaveCount(1)
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="question-history"]')).toHaveCount(0)
  await expect(window.locator('[data-testid="detail-drawer"]')).toBeVisible()

  const notes = window.locator('[data-testid="question-edit-note"]')
  await expect(notes).toHaveCount(2)
  await expect(notes.first()).toContainText('更新了主题：方案 A 改为方案 B')
  await window.screenshot({ path: screenshotPath('94-question-edit-note') })
  // 系统提示行保持一行高：时间与「查看改动」不竖排（TK-483）
  const note = notes.first()
  await expect.poll(async () => (await note.boundingBox())?.height ?? 0).toBeLessThan(30)
  await expect.poll(async () => (await note.locator('time').boundingBox())?.height ?? 0).toBeLessThan(20)
  await expect.poll(async () => (await note.locator('[data-testid="jump-to-diff"]').boundingBox())?.height ?? 0).toBeLessThan(24)
  await note.locator('[data-testid="jump-to-diff"]').click()
  await expect(window.locator('[data-testid="baseline-select"]')).toContainText('对比 v1')
  await window.locator('[data-testid="topic-mark"]').first().click()
  await expect(window.locator('[data-testid="topic-pop"] del')).toContainText(['A'])
  // 再按一次 Esc 收起弹框，再按一次才关闭详情
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="topic-pop"]')).toHaveCount(0)
  await window.keyboard.press('Escape')
  await expect(window.locator('[data-testid="detail-drawer"]')).toHaveCount(0)
})

test('删除处是小三角；切换讨论再回来保持所选基准', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '删除播种讨论' }).click()
  const card = window.locator('[data-testid="question-card"]')
  await expect(card.locator('[data-testid="topic-mark"][data-kind="deleted"]')).toHaveCount(1)
  await expect(card.locator('[data-testid="topic-mark"][data-kind="added"]')).toHaveCount(1)
  await card.locator('[data-testid="topic-mark"][data-kind="deleted"]').click()
  await expect(window.locator('[data-testid="topic-pop"] del')).toContainText(['开头会删掉'])
  await shoot('95-topic-mark-deleted')
  await window.keyboard.press('Escape')

  await window.locator('.discussion-item', { hasText: '修改记录播种讨论' }).click()
  await expect(window.locator('[data-testid="baseline-select"]')).toContainText('对比 v1')
})

test('2000 行主题：打开与切换基准的耗时', async () => {
  const { window } = app
  const marks = window.locator('[data-testid="topic-mark"]')
  let started = Date.now()
  await window.locator('.discussion-item', { hasText: '长主题播种讨论' }).click()
  await expect(marks).toHaveCount(10)
  const opened = Date.now() - started
  await window.locator('[data-testid="baseline-select"]').click()
  started = Date.now()
  await window.locator('[data-testid="qh-none"]').click()
  await expect(marks).toHaveCount(0)
  await window.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-rev-1"]').click()
  await expect(marks).toHaveCount(10)
  const switched = Date.now() - started
  console.log(`2000 行主题：打开 ${opened} ms，关掉再开启标记 ${switched} ms`)
  expect(opened).toBeLessThan(5000)
  expect(switched).toBeLessThan(5000)
})

test('html 主题：下拉列表选基准后左右并排对比', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '网页版本播种讨论' }).click()
  await window.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-rev-1"]').click()
  const frames = window.locator('[data-testid="topic-compare-frame"]')
  await expect(frames).toHaveCount(2)
  await expect(frames.first().contentFrame().locator('h1')).toHaveText('第一版页面')
  await expect(frames.last().contentFrame().locator('h1')).toHaveText('第二版页面')
  await expect(window.locator('[data-testid="topic-mark"]')).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('96-html-compare') })
  await window.locator('[data-testid="topic-history-close"]').click()
  await expect(window.locator('[data-testid="topic-history"]')).toHaveCount(0)
})

test('表格行、代码行、mermaid 的标记对准位置；有无标记时正文不移位', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '代码表格播种讨论' }).click()
  const card = window.locator('[data-testid="question-card"]')
  const marks = card.locator('[data-testid="topic-mark"]')
  await expect(card.locator('[data-testid="mermaid-block"]')).toBeVisible()
  await expect(marks).toHaveCount(3)
  // 图渲染完、mermaid-block 出现时，色条可能还停在占位文字的高度（ResizeObserver 晚一拍重量）：先等它跟上
  const block = card.locator('[data-testid="mermaid-block"]')
  await expect.poll(async () => Math.abs((await marks.nth(2).boundingBox())!.height - (await block.boundingBox())!.height)).toBeLessThan(2)
  const [row, code, diagram] = await Promise.all([0, 1, 2].map(async (i) => (await marks.nth(i).boundingBox())!))
  const tr = (await card.locator('tbody tr').boundingBox())!
  expect(Math.abs(row!.y - tr.y)).toBeLessThan(2)
  // 代码第 2 行：落在代码块内、约一行高
  const pre = (await card.locator('.code-block > pre').boundingBox())!
  expect(code!.y).toBeGreaterThan(pre.y + code!.height)
  expect(code!.y + code!.height).toBeLessThan(pre.y + pre.height - code!.height / 2)
  expect(code!.height).toBeLessThan(24)
  const mermaid = (await block.boundingBox())!
  expect(Math.abs(diagram!.height - mermaid.height)).toBeLessThan(2)
  await marks.nth(1).click()
  await expect(window.locator('[data-testid="topic-pop"] ins')).toContainText(['20'])
  await shoot('97-topic-mark-blocks')
  await window.keyboard.press('Escape')

  const positions = (): Promise<string> =>
    card.locator('.dcard-body').evaluate((el) => JSON.stringify([el.getBoundingClientRect().height, ...Array.from(el.querySelectorAll('p, tr, pre')).map((n) => { const r = n.getBoundingClientRect(); return [r.x, r.y, r.width, r.height] })]))
  const marked = await positions()
  await window.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-none"]').click()
  await expect(marks).toHaveCount(0)
  expect(await positions()).toBe(marked)
})

test('文本文件主题按行标记', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '文本主题播种讨论' }).click()
  const box = window.locator('[data-testid="text-topic-box"]')
  const line = (n: number) => box.locator(`[data-line="${n}"] [data-testid="topic-mark"]`)
  await expect(line(2)).toHaveAttribute('data-kind', 'modified')
  await expect(line(4)).toHaveAttribute('data-kind', 'deleted')
  await expect(line(5)).toHaveAttribute('data-kind', 'added')
  await expect(box.locator('[data-testid="topic-mark"]')).toHaveCount(3)
  await line(4).click()
  await expect(window.locator('[data-testid="topic-pop"] del')).toContainText(['four'])
  await shoot('98-text-topic-marks')
  await window.keyboard.press('Escape')
  await box.locator('[data-testid="baseline-select"]').click()
  await window.locator('[data-testid="qh-full-rev-1"]').click()
  await expect(box.locator('[data-testid="text-topic-version-code"]')).toContainText('four')
  await window.locator('[data-testid="back-to-current"]').click()
  await expect(box.locator('[data-testid="text-topic-code"]')).toContainText('two changed')
})
