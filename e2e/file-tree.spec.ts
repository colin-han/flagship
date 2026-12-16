import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 右栏「文件」页（TK-32）：集成目录文件树（已跟踪 + 未跟踪未忽略）、点击文件在详情面板预览、
 * 已绑定讨论的 md 点击直接打开该讨论、当前文件在树里高亮并自动定位。
 */

let app: AppInstance

const doc = (meta: Record<string, string | number | string[] | undefined>, body: string): string =>
  ['---', ...Object.entries(meta).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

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

test('文件页：文件树、点击预览、绑定讨论直开、当前文件高亮', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Files', repoPath: app.env.repoPath })
  await expect(window.getByTestId('project-switch')).toContainText('Files', { timeout: 30_000 })

  // 集成目录里造文件：未跟踪的普通文本 + 将要绑定讨论的 md（docs 一级默认展开）；再种两条绑定讨论
  // src/main/controller 是连续单目录链（TK-39 合并行）；notes.md 用来验证自动定位展开链
  writeFileSync(join(app.env.repoPath, 'notes.txt'), '普通文本内容\n')
  mkdirSync(join(app.env.repoPath, 'docs', 'guide'), { recursive: true })
  mkdirSync(join(app.env.repoPath, 'src', 'main', 'controller'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'docs', 'bound.md'), '# 绑定文档\n\n正文\n')
  writeFileSync(join(app.env.repoPath, 'docs', 'guide', 'deep.md'), '# 二级目录\n')
  writeFileSync(join(app.env.repoPath, 'src', 'main', 'controller', 'app.ts'), 'export const a = 1\n')
  writeFileSync(join(app.env.repoPath, 'src', 'main', 'controller', 'notes.md'), '# 链内文档\n')
  const dir = join(app.env.dataDir, 'projects', 'files', 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'D-11-seed.md'),
    doc({ id: 'D-11', title: '绑定文档讨论', status: 'discussing', createdBy: 'files-architect', subscribers: ['files-architect'], linkedDocs: [], createdAt: '2026-12-15T01:00:00.000Z', updatedAt: '2026-12-15T02:00:00.000Z', repoPath: 'docs/bound.md' }, '问题：绑定文档\n\n## 讨论记录\n\n### 2026-12-15 10:00 · files-architect\n\n内容')
  )
  writeFileSync(
    join(dir, 'D-12-seed.md'),
    doc({ id: 'D-12', title: '链内文档讨论', status: 'discussing', createdBy: 'files-architect', subscribers: ['files-architect'], linkedDocs: [], createdAt: '2026-12-15T03:00:00.000Z', updatedAt: '2026-12-15T04:00:00.000Z', repoPath: 'src/main/controller/notes.md' }, '问题：链内文档\n\n## 讨论记录\n\n### 2026-12-15 12:00 · files-architect\n\n内容')
  )
  await window.reload()
  await expect(window.getByTestId('project-switch')).toContainText('Files', { timeout: 30_000 })

  // 切到「文件」页：文件树出现（app.env.repoPath 是 git 仓库，README.md 已跟踪；notes.txt 未跟踪未忽略）
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  await expect(window.locator('[data-path="README.md"]')).toBeVisible()
  await expect(window.locator('[data-path="notes.txt"]')).toBeVisible()
  await expect(window.locator('[data-path="node_modules"]')).toHaveCount(0)

  // 一级目录 docs 默认展开（bound.md 直接可见，行尾有讨论号标记）；二级目录 docs/guide 默认折叠
  const boundRow = window.locator('[data-path="docs/bound.md"]')
  await expect(boundRow).toBeVisible()
  await expect(boundRow.locator('.file-tree-bound')).toHaveText('D-11')
  await expect(window.locator('[data-path="docs/guide/deep.md"]')).toHaveCount(0)
  await window.locator('[data-path="docs/guide"]').click()
  await expect(window.locator('[data-path="docs/guide/deep.md"]')).toBeVisible()

  // 点普通文本文件：详情面板显示只读预览
  await window.locator('[data-path="notes.txt"]').click()
  await expect(window.getByTestId('file-path')).toHaveText('notes.txt')
  await expect(window.getByTestId('file-code')).toBeVisible()
  await window.screenshot({ path: screenshotPath('file-tree-preview') })

  // 点已绑定讨论的 md：详情面板直接打开那个讨论（抽屉标题是讨论标题，不是文件预览）；文件树里该文件高亮（detailRef 是讨论 id 也能定位）
  await boundRow.click()
  await expect(window.getByTestId('discussion-meta-bar')).toBeVisible({ timeout: 15_000 })
  await expect(window.locator('.drawer-title')).toHaveText('D-11 绑定文档讨论')
  await expect(window.getByTestId('file-tree-active')).toHaveAttribute('data-path', 'docs/bound.md')
  await window.screenshot({ path: screenshotPath('file-tree-bound-open') })

  // 路径筛选：不区分大小写，显示完整相对路径与命中数
  await window.getByTestId('file-tree-filter').fill('BOUND')
  await expect(window.getByTestId('file-tree-filter-info')).toContainText('1 个路径')
  await expect(window.locator('[data-path="docs/bound.md"]')).toBeVisible()
  await window.getByTestId('file-tree-filter').fill('')

  // ── 层级缩进（TK-39）：子行缩进参考线大于父行，名称不被挤没 ──
  const guidesWidthOf = async (loc: ReturnType<typeof window.locator>): Promise<number> =>
    (await loc.locator('.file-tree-guides').boundingBox())?.width ?? -1
  const docsRow = window.locator('[data-path="docs"]')
  const guideRow = window.locator('[data-path="docs/guide"]')
  await expect(docsRow).toBeVisible()
  await expect(guideRow).toBeVisible() // 上文已展开（docs 一级默认展开、guide 被点开过）
  expect(await guidesWidthOf(docsRow)).toBe(0) // 顶层行没有参考线
  expect(await guidesWidthOf(guideRow)).toBe(15) // 二级行一条参考线（缩进步长 15px）
  expect(await guidesWidthOf(window.locator('[data-path="docs/guide/deep.md"]'))).toBe(30)
  const chainNameX = (await window.locator('[data-path="src/main/controller"] .file-tree-name').boundingBox())?.x ?? 0
  const childNameX = (await window.locator('[data-path="src/main/controller/app.ts"] .file-tree-name').boundingBox())?.x ?? 0
  expect(childNameX).toBeGreaterThan(chainNameX)

  // ── 单目录合并（TK-39）：src › main › controller 合成一行（顶层链默认展开），点整行收起 / 展开 ──
  const chainRow = window.locator('[data-path="src/main/controller"]')
  await expect(chainRow).toBeVisible()
  await expect(chainRow).toContainText('src › main › controller')
  await expect(chainRow).toHaveAttribute('aria-expanded', 'true')
  await expect(window.locator('[data-path="src/main/controller/app.ts"]')).toBeVisible()
  await chainRow.click()
  await expect(chainRow).toHaveAttribute('aria-expanded', 'false')
  await expect(window.locator('[data-path="src/main/controller/app.ts"]')).toHaveCount(0)
  await chainRow.click()
  await expect(window.locator('[data-path="src/main/controller/app.ts"]')).toBeVisible()

  // ── 自动定位到链中间：从看板打开绑定链内文件的讨论 → 切回文件页时链自动展开、文件行高亮 ──
  await chainRow.click() // 先收起，验证自动定位能重新展开
  await expect(window.locator('[data-path="src/main/controller/notes.md"]')).toHaveCount(0)
  await window.getByTestId('panel-tab-board').click()
  await window.locator('.discussion-item', { hasText: '链内文档讨论' }).click()
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree-active')).toHaveAttribute('data-path', 'src/main/controller/notes.md', { timeout: 15_000 })
  await expect(window.locator('[data-path="src/main/controller"]')).toHaveAttribute('aria-expanded', 'true')
  await window.screenshot({ path: screenshotPath('file-tree-indent-chain') })

  // ── 开关「合并单目录」：关闭后回到逐级显示，状态记住（刷新后仍是关） ──
  const toggle = window.getByTestId('file-tree-compact-toggle')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect(window.locator('[data-chain-root]')).toHaveCount(0) // 不再有合并行
  await expect(window.locator('[data-path="src/main"]')).toBeVisible() // src（一级默认展开）→ src/main 各占一行
  await window.reload()
  await expect(window.getByTestId('project-switch')).toContainText('Files', { timeout: 30_000 })
  await window.getByTestId('panel-tab-files').click()
  await expect(window.getByTestId('file-tree-compact-toggle')).toHaveAttribute('aria-pressed', 'false')
  await expect(window.locator('[data-chain-root]')).toHaveCount(0)
  await window.getByTestId('file-tree-compact-toggle').click() // 恢复默认开
  await expect(window.locator('[data-path="src/main/controller"]')).toContainText('src › main › controller')

  // ── 语法着色（TK-38）：.ts 文件有着色 token、行号与内容完整；认不出语言的文件纯文本 ──
  await window.emulateMedia({ colorScheme: 'dark' }) // 显式深色：不依赖测试机的系统明暗偏好
  await window.locator('[data-path="src/main/controller/app.ts"]').click()
  const code = window.getByTestId('file-code')
  await expect(code.locator('code span[class*="hljs-"]').first()).toBeVisible({ timeout: 15_000 })
  await expect(code).toContainText('export const a = 1')
  await expect(code.locator('.file-code-line').first().locator('.file-code-no')).toHaveText('1')
  await window.screenshot({ path: screenshotPath('file-code-dark') })
  // 纯文本回退：.txt 认不出语言 → 没有 hljs token，内容完整不报错
  await window.locator('[data-path="notes.txt"]').click()
  const plain = window.getByTestId('file-code')
  await expect(plain).toContainText('普通文本内容')
  await expect(plain.locator('span[class*="hljs-"]')).toHaveCount(0)

  // 指定行高亮（file:路径:行号）仍然生效：主入口发一条带行号路径引用的消息，点「预览」链接
  const ta = window.locator('.composer textarea')
  await ta.fill('看一下 `src/main/controller/app.ts:1`')
  await ta.press('Meta+Enter')
  const link = window.locator('.markdown a.ref-link', { hasText: 'app.ts' }).first()
  await expect(link).toBeVisible({ timeout: 30_000 })
  await link.click()
  const hit = window.getByTestId('file-code-hit')
  await expect(hit).toBeVisible()
  await expect(hit).toHaveAttribute('data-line', '1')
  await expect(hit.locator('span[class*="hljs-"]').first()).toBeVisible() // 高亮行内同样有着色 token

  // 明暗切换：配色跟着变（跟随系统偏好，断言 CSS 变量真的翻转）
  await window.locator('[data-path="src/main/controller/app.ts"]').click()
  await expect(window.getByTestId('file-code')).toContainText('export const a = 1')
  const kwVar = (): Promise<string> =>
    window.evaluate(() => getComputedStyle(document.querySelector('.file-code') as Element).getPropertyValue('--code-kw').trim())
  await window.emulateMedia({ colorScheme: 'dark' })
  const darkKw = await kwVar()
  await window.emulateMedia({ colorScheme: 'light' })
  const lightKw = await kwVar()
  expect(darkKw).not.toBe('')
  expect(lightKw).not.toBe(darkKw)
  await window.screenshot({ path: screenshotPath('file-code-light') })
  await window.emulateMedia({ colorScheme: 'dark' })
})
