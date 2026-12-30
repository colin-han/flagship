import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 右栏「文件」页（TK-32）：主工作目录文件树（已跟踪 + 未跟踪未忽略）、点击文件在详情面板预览、
 * 已绑定讨论的 md 点击直接打开该讨论、当前文件在树里高亮并自动定位。
 */

let app: AppInstance

/** 文件树行的类型图标种类（TK-571）：读 data-kind，等待渲染完成由调用方 expect.poll 处理。 */
const iconKindOf = (page: Page, path: string): Promise<string | null> => page.locator(`[data-path="${path}"] .file-tree-icon`).first().getAttribute('data-kind')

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

  // 主工作目录里造文件：未跟踪的普通文本 + 将要绑定讨论的 md（docs 一级默认展开）；再种两条绑定讨论
  // src/main/controller 是连续单目录链（TK-39 合并行）；notes.md 用来验证自动定位展开链
  writeFileSync(join(app.env.repoPath, 'notes.txt'), '普通文本内容\n')
  mkdirSync(join(app.env.repoPath, 'docs', 'guide'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'docs', 'settings.yaml'), 'mode: demo\n') // 类型图标（TK-571）：配置文件与 md 图标不同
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
  // 类型图标（TK-571）：文件夹收起 / 展开图标不同；不同类型的文件图标不同；图标对读屏隐藏
  await expect.poll(() => iconKindOf(window, 'docs/guide')).toBe('folder')
  await expect(window.locator('[data-path="docs/guide"] .file-tree-icon')).toHaveAttribute('aria-hidden', 'true')
  expect(await iconKindOf(window, 'docs/settings.yaml')).toBe('config')
  expect(await iconKindOf(window, 'docs/bound.md')).toBe('markdown')
  await window.locator('[data-path="docs/guide"]').click()
  await expect.poll(() => iconKindOf(window, 'docs/guide')).toBe('folder-open')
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
  expect(await iconKindOf(window, 'docs/bound.md')).toBe('markdown') // 筛选结果也有图标（TK-571）
  await window.getByTestId('file-tree-filter').fill('')
  // 图标截图（TK-571 验收）：深色是 app 实际界面；app 目前只有深色，浅色截图临时注入一套浅色配色变量预览图标在浅底上的效果（仅截图，不做断言）
  await window.screenshot({ path: screenshotPath('file-tree-icons-dark') })
  const lightPreview = await window.addStyleTag({
    content: ':root { --bg: #ffffff; --bg-panel: #f6f7f9; --bg-hover: #eceef2; --bg-active: #dfe3ea; --border: #d5d9e0; --text: #1f2328; --text-dim: #667085; }'
  })
  await window.screenshot({ path: screenshotPath('file-tree-icons-light') })
  await lightPreview.evaluate((el) => el.parentNode?.removeChild(el))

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

test('文件树：展开所有 / 收起所有文件夹（本机看板 TK-45）', async () => {
  const { window } = app
  // 追加深层目录到共享 repo（前一个用例已造 docs/、src/main/controller 等与根下的 notes.txt / README.md）
  mkdirSync(join(app.env.repoPath, 'a', 'b', 'c'), { recursive: true })
  mkdirSync(join(app.env.repoPath, 'lib', 'x', 'y', 'z'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'a', 'b', 'c', 'deep.txt'), '深层文件\n')
  writeFileSync(join(app.env.repoPath, 'lib', 'x', 'y', 'z', 'very-deep.md'), '# 更深\n')
  // 性能实测（任务要求「条目上限 20000 的极端情况」）：在共享 repo 里生成约 19000 个文件（加上其他文件总量贴近但不超
  // repoTree 的 20000 上限，避免截断让树结构失真）。放在 docs/bulk/ 下：docs（一级，有文件不合并、默认展开）里
  // bulk 是普通目录行，bulk 非一级默认折叠——点「展开所有」前行数少，展开后 bulk 的文件行全部出现，能测出真实耗时。
  // （不能放在根下的单链目录里：顶层链行默认展开，文件行点击前就全可见了。）
  // 全部 git add（临时测试仓库，git 纪律的「明确路径」针对给本项目提交代码；这里是对 fixture 仓库造数据），
  // 让 repoTree 的 cached 输出按路径序稳定覆盖全部文件。
  mkdirSync(join(app.env.repoPath, 'docs', 'bulk'), { recursive: true })
  for (let i = 0; i < 19000; i++) writeFileSync(join(app.env.repoPath, 'docs', 'bulk', `f-${String(i).padStart(5, '0')}.txt`), 'x\n')
  // docs 里放一个自己的文件：保证 docs「有文件不合并」，bulk 无论单跑（用例 1 未造 docs/bound.md）还是连跑都折叠，
  // 默认行数少、「展开所有」才有真实的展开动作可测
  writeFileSync(join(app.env.repoPath, 'docs', 'keeper.txt'), '占位\n')
  execFileSync('git', ['add', '-A'], { cwd: app.env.repoPath })

  // 建独立项目（展开状态按项目记忆，不受上一用例影响）：空态（单独跑本用例时）在本窗口建；
  // 已有项目打开（TK-465）则在「＋ 新项目」弹出的新窗口里建
  let win2: Page = window
  if (await window.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).isVisible().catch(() => false)) {
    await createProjectViaUi(window, { name: 'TreeAll', repoPath: app.env.repoPath })
  } else {
    const winPromise = app.electronApp.waitForEvent('window')
    await window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
    win2 = await winPromise
    await win2.waitForLoadState('domcontentloaded')
    await fillNewProjectInWindow(win2, { name: 'TreeAll', repoPath: app.env.repoPath })
  }

  await win2.getByTestId('panel-tab-files').click()
  await expect(win2.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  // 默认（未设置整体默认值）：一级目录与顶层链行展开、非一级折叠 → docs（一级）下的 guide（非一级）不可见，
  // 其深层文件 deep.md 不可见；a/b/c 是顶层合并链，deep.txt 默认就可见
  await expect(win2.locator('[data-path="docs/guide/deep.md"]')).toHaveCount(0)
  await expect(win2.locator('[data-path="a/b/c/deep.txt"]')).toBeVisible()

  // 性能实测（分批渲染，写进进展记录）：点「展开所有」先渲染首批（500 行，首屏要快）；
  // 之后每次滚动到底续 500 行，在页面里循环滚到底直到行数不再增长（全部批次续完）
  const rowsBefore = await win2.locator('.file-tree-row').count()
  const t0 = Date.now()
  await win2.getByTestId('file-tree-expand-all').click()
  await expect
    .poll(async () => await win2.locator('.file-tree-row').count(), { timeout: 15_000, intervals: [50] })
    .toBeGreaterThan(rowsBefore) // 首批已渲染
  const firstBatchMs = Date.now() - t0
  const t1 = Date.now()
  await win2.locator('.right-panel').evaluate(async (el: HTMLElement) => {
    // 反复滚到底（实际滚动容器是 .right-panel）：每批渲染后高度增加、行数增长；连续两轮行数不变说明批次续完了
    let last = -1
    for (let i = 0; i < 80; i++) {
      el.scrollTop = el.scrollHeight
      await new Promise((r) => setTimeout(r, 120))
      const count = el.querySelectorAll('.file-tree-row').length
      if (count === last) break
      last = count
    }
  })
  const allMs = Date.now() - t1
  const rowsAfter = await win2.locator('.file-tree-row').count()
  console.log(`[TK-45] 展开所有：${rowsBefore} 行 → 首批 ${Date.now() - t0 >= 0 ? firstBatchMs : '?'}ms，滚动续载到全部 ${rowsAfter} 行约 ${allMs}ms`)
  await expect(win2.locator('[data-path="a/b/c/deep.txt"]')).toBeVisible() // 不用手动点就能看到多级目录下的文件
  await expect(win2.locator('[data-path="lib/x/y/z/very-deep.md"]')).toBeVisible()
  await expect(win2.locator('[data-path="docs/bulk/f-18999.txt"]')).toBeVisible()

  // 收起所有：一级目录也收起，深层与二级文件行都消失；根下直接放的文件仍在
  await win2.getByTestId('file-tree-collapse-all').click()
  await expect(win2.locator('[data-path="a/b/c/deep.txt"]')).toHaveCount(0)
  await expect(win2.locator('[data-path="lib/x/y/z/very-deep.md"]')).toHaveCount(0)
  await expect(win2.locator('[data-path="docs/bulk/f-00000.txt"]')).toHaveCount(0)
  await expect(win2.locator('[data-path="README.md"]')).toBeVisible()
  await expect(win2.locator('[data-path="notes.txt"]')).toBeVisible()
  await expect(win2.locator('[data-path="docs"]')).toHaveAttribute('aria-expanded', 'false')
  await expect(win2.locator('[data-path="src/main/controller"]')).toHaveAttribute('aria-expanded', 'false')
  // 收起后列表滚回顶部
  const scrollTop = await win2.locator('.right-panel').evaluate((el: HTMLElement) => el.scrollTop)
  expect(scrollTop).toBe(0)

  // 之后单独点开一个目录只展开它：docs 开了，a 与 bulk 仍收起
  await win2.locator('[data-path="docs"]').click()
  await expect(win2.locator('[data-path="docs/keeper.txt"]')).toBeVisible()
  await expect(win2.locator('[data-path="a/b/c/deep.txt"]')).toHaveCount(0)
  await expect(win2.locator('[data-path="docs/bulk/f-00000.txt"]')).toHaveCount(0)

  // 刷新页面后状态保持（整体收起 + docs 单独展开，按项目记忆）
  await win2.reload()
  await expect(win2.getByTestId('project-switch')).toContainText('TreeAll', { timeout: 30_000 })
  await win2.getByTestId('panel-tab-files').click()
  await expect(win2.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })
  await expect(win2.locator('[data-path="docs"]')).toHaveAttribute('aria-expanded', 'true')
  await expect(win2.locator('[data-path="docs/keeper.txt"]')).toBeVisible()
  await expect(win2.locator('[data-path="a/b/c/deep.txt"]')).toHaveCount(0)

  // 筛选状态下两个按钮不可用
  await win2.getByTestId('file-tree-filter').fill('deep')
  await expect(win2.getByTestId('file-tree-expand-all')).toBeDisabled()
  await expect(win2.getByTestId('file-tree-collapse-all')).toBeDisabled()
  await win2.getByTestId('file-tree-filter').fill('')
  await expect(win2.getByTestId('file-tree-expand-all')).toBeEnabled()
  await win2.screenshot({ path: screenshotPath('file-tree-expand-all') })
})

test('文件页：子仓库、被忽略的文件与 git 状态（TK-610）', async () => {
  const { window } = app
  const repo = join(app.env.repoPath, '..', 'multi')
  const put = (path: string, text = 'x\n'): void => {
    mkdirSync(join(repo, path, '..'), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  const git = (dir: string, ...args: string[]): void => void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: join(repo, dir) })
  const commitAll = (dir: string): void => {
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', `init ${dir}`)
  }
  put('.gitignore', 'services/\nnode_modules/\n')
  put('README.md', '# demo\n')
  commitAll('.')
  put('services/api/.gitignore', 'out.txt\n')
  put('services/api/main.ts', 'export const a = 1\n')
  commitAll('services/api')
  put('services/api/main.ts', 'export const a = 2\n')
  put('services/api/out.txt')
  put('node_modules/pkg/index.js')
  put('draft.md', '# 草稿\n')
  // 符号链接：指向文件、指向子仓库里的目录；子仓库 broken 的 .git 是空目录，它的 git 状态读取会失败（TK-611）
  symlinkSync('README.md', join(repo, 'readme-link.md'))
  symlinkSync('services/api', join(repo, 'api-link'))
  mkdirSync(join(repo, 'broken', '.git'), { recursive: true })
  put('broken/notes.md', '# 损坏\n')
  // 新仓库要先标记为已被 Claude Code 信任（临时 HOME），否则建项目预检不通过
  const claudeJson = join(app.env.home, '.claude.json')
  const cfg = JSON.parse(readFileSync(claudeJson, 'utf8')) as { projects: Record<string, unknown> }
  cfg.projects[realpathSync(repo)] = { hasTrustDialogAccepted: true }
  writeFileSync(claudeJson, JSON.stringify(cfg))

  let win2: Page = window
  if (await window.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).isVisible().catch(() => false)) {
    await createProjectViaUi(window, { name: 'Multi', repoPath: repo })
  } else {
    const winPromise = app.electronApp.waitForEvent('window')
    await window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
    win2 = await winPromise
    await win2.waitForLoadState('domcontentloaded')
    await fillNewProjectInWindow(win2, { name: 'Multi', repoPath: repo })
  }
  await win2.getByTestId('panel-tab-files').click()
  await expect(win2.getByTestId('file-tree')).toBeVisible({ timeout: 30_000 })

  // 被忽略的 node_modules 可见、变淡、默认收起；只用来放子仓库的 services 不变淡
  const modules = win2.locator('[data-path="node_modules"]')
  await expect(modules).toHaveClass(/dimmed/)
  await expect(modules).toHaveAttribute('aria-expanded', 'false')
  await expect(win2.locator('[data-path="services"]')).not.toHaveClass(/dimmed/)
  await expect(win2.locator('[data-path=".git"]')).toHaveCount(0)
  await expect(win2.locator('[data-path="draft.md"] [data-testid="file-tree-git"]')).toHaveText('U')
  await expect(win2.locator('[data-path="services"] [data-testid="file-tree-git-dir"]')).toBeVisible()
  // 符号链接标记：文件链接与目录链接各自的说明；git 状态读取失败的子仓库有提示
  await expect(win2.locator('[data-path="readme-link.md"] [data-testid="file-tree-link"]')).toHaveAttribute('aria-label', '符号链接')
  await expect(win2.locator('[data-path="api-link"] [data-testid="file-tree-link"]')).toHaveAttribute('aria-label', '指向目录的符号链接')
  await expect(win2.getByTestId('file-tree-status-error').filter({ hasText: '子仓库 broken 的 git 状态读取失败' })).toBeVisible()

  // 子仓库：带标记、默认收起；展开后按自己的规则区分忽略与状态
  const api = win2.locator('[data-path="services/api"]')
  await expect(api.getByTestId('file-tree-subrepo')).toBeVisible()
  await expect(api).toHaveAttribute('title', /当前分支 main/)
  await expect(api).toHaveAttribute('aria-expanded', 'false')
  await api.click()
  await expect(win2.locator('[data-path="services/api/main.ts"] [data-testid="file-tree-git"]')).toHaveText('M')
  await expect(win2.locator('[data-path="services/api/out.txt"]')).toHaveClass(/dimmed/)
  await win2.screenshot({ path: screenshotPath('file-tree-subrepo') })

  // 子仓库文件的预览：最后提交来自子仓库，不能发起讨论
  await win2.locator('[data-path="services/api/main.ts"]').click()
  await expect(win2.getByTestId('file-commit')).toContainText('init services/api')
  await expect(win2.getByTestId('file-sub-repo')).toContainText('不能发起讨论')
  await expect(win2.getByTestId('file-reply')).toHaveCount(0)
  await win2.screenshot({ path: screenshotPath('file-tree-subrepo-preview') })

  // 筛选搜得到子仓库里的文件，搜不到被忽略的
  await win2.getByTestId('file-tree-filter').fill('main.ts')
  await expect(win2.locator('[data-path="services/api/main.ts"]')).toBeVisible()
  await win2.getByTestId('file-tree-filter').fill('index.js')
  await expect(win2.getByTestId('file-tree-filter-info')).toContainText('0 个路径')
  // 筛选时读不到的子仓库：列出提示，重试后仍读不到就仍然提示
  await win2.getByTestId('file-tree-filter').fill('notes')
  const brokenNote = win2.getByTestId('file-tree-subrepo-note').filter({ hasText: '子仓库 broken' })
  await expect(brokenNote).toBeVisible()
  await brokenNote.getByTestId('file-tree-subrepo-retry').click()
  await expect(brokenNote).toBeVisible()
  await win2.getByTestId('file-tree-filter').fill('')
})
