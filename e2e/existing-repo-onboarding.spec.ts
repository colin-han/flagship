import { expect, test, type Page } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * P-3 退出验证（TK-248）：用"已有仓库"从零建项目，全程只用界面操作（不手工改文件、不跑命令）：
 * 新建项目 → 预检 → 一键补全 → 创建 → 团队会话启动（stub）→ 出现在项目列表与跨项目总览 → 能建任务。
 *
 * 三种已有仓库：
 * 1. 只有 main、没有 develop，没有 .gitignore 也没有 CLAUDE.md（选 develop 作主工作分支，由预检补建）；
 * 2. 已有 develop，.gitignore 缺少 Flagship 需要的条目；
 * 3. 有未提交改动（预检给出警告、不阻止创建，改动原样保留）。
 *
 * Claude Code 信任：新仓库默认没被 Claude Code 信任，预检列为 ✗（TK-248）。点 ✗ 项旁的「去信任」（TK-254，D-43 方案 A），
 * app 在内置终端里对该仓库拉起 `claude`，用户在 Claude Code 自己的信任提示里确认；app 只读复查 ~/.claude.json，
 * 信任后自动结束临时进程、关闭终端并重新预检（app 永不写 ~/.claude.json）。stub claude 模拟这个提示：
 * 输入 1 接受（由 stub 写临时 HOME 的 ~/.claude.json，代表 Claude Code），其他输入拒绝并退出。
 *
 * 每个用例自建仓库与项目，互不依赖（失败后 Playwright 换新 app 也能独立跑）。
 * "能建任务"：任务由 agent 经 MCP 建（界面没有建任务入口），这里用 architect 会话的 MCP 配置直连 app 的 MCP 服务建一个任务，
 * 再在界面右栏确认它出现。
 */

let app: AppInstance | undefined

function cur(): AppInstance {
  if (!app) throw new Error('app 未启动')
  return app
}

test.beforeAll(async () => {
  app = await launchApp()
  // stub 会话可能处于忙碌状态：切换项目前主进程会弹原生确认框，Playwright 点不到，这里直接确认
  await app.electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = () => Promise.resolve({ response: 0, checkboxChecked: false })
  })
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  if (app) await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
  app = undefined
})

/** 在 app 的临时目录下建一个已有仓库：init + 一次提交，再按需加料。 */
function makeRepo(name: string, setup: (git: (...args: string[]) => string, dir: string) => void): { dir: string; git: (...args: string[]) => string } {
  const dir = join(cur().env.root, name)
  mkdirSync(dir, { recursive: true })
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@example.invalid')
  git('config', 'user.name', 'e2e')
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  git('add', 'README.md')
  git('commit', '-q', '-m', 'init')
  setup(git, dir)
  return { dir, git }
}

/**
 * 打开新建项目表单，返回承载表单的窗口：空态页的大按钮在本窗口打开；
 * 已打开项目的窗口点左栏「＋ 新项目」会新开一个窗口直接进入表单（TK-299），此时返回新窗口。
 */
async function openNewProjectForm(page: Page): Promise<Page> {
  const emptyStateBtn = page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' })
  if (await emptyStateBtn.isVisible().catch(() => false)) {
    await emptyStateBtn.click()
    await ensureManualNewProjectForm(page)
    return page
  }
  const opened = cur().electronApp.waitForEvent('window')
  await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const form = await opened
  await ensureManualNewProjectForm(form)
  return form
}

interface Case {
  name: string
  slug: string
  repo: string
  mainBranch: string
  /** 预检应列出的问题（补全前） */
  problems: string[]
  /** 先在信任提示里拒绝一次（✗ 保留、可再次点「去信任」），再接受 */
  declineFirst?: boolean
  shot: string
}

/** 项目的集成目录（主工作分支的 worktree）：仓库目录检出的是别的分支时，预检补全落在这里（本机看板 TK-50）。 */
async function integrationOf(page: Page, slug: string): Promise<{ dir: string; git: (...args: string[]) => string }> {
  const root: string = await page.evaluate((s) => (globalThis as unknown as { flagship: { defaultWorktreeRoot(slug: string): string } }).flagship.defaultWorktreeRoot(s), slug)
  const dir = join(root, 'integration')
  return { dir, git: (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim() }
}

/** 完整流程：填表 → 预检 → 一键补全 → 创建 → 会话启动 → 列表 / 总览 → 建任务。返回承载项目的窗口。 */
async function onboard(c: Case): Promise<Page> {
  const page = await openNewProjectForm(cur().window)
  await page.locator('input[placeholder="例如 Flagship"]').fill(c.name)
  await page.locator('input[placeholder="~/projects/demo"]').fill(c.repo)
  await page.locator('label', { hasText: '主工作分支' }).locator('input').fill(c.mainBranch)

  // 预检：列出问题（含尚未被 Claude Code 信任）
  const panel = page.locator('[data-testid="preflight"]')
  for (const p of [...c.problems, '仓库尚未被 Claude Code 信任']) await expect(panel).toContainText(p, { timeout: 20_000 })
  await expect(page.getByRole('button', { name: '创建项目' })).toBeDisabled()
  await page.screenshot({ path: screenshotPath(`${c.shot}-1-preflight`), fullPage: true })

  // 去信任：内置终端里拉起 claude，在 Claude Code 的信任提示里确认（见文件头说明）
  if (c.declineFirst) {
    await answerTrustPrompt(page, '2', c.shot)
    await expect(panel.locator('[data-testid="trust-terminal"]')).toHaveCount(0, { timeout: 20_000 })
    await expect(panel).toContainText('没有完成信任')
    await expect(panel).toContainText('仓库尚未被 Claude Code 信任')
    await expect(page.getByRole('button', { name: '创建项目' })).toBeDisabled()
  }
  await answerTrustPrompt(page, '1', c.shot)
  // 检测到信任：终端自动关闭，重新预检后 ✗ 变 ✓
  await expect(panel.locator('[data-testid="trust-terminal"]')).toHaveCount(0, { timeout: 20_000 })
  await expect(panel).toContainText('仓库已被 Claude Code 信任', { timeout: 20_000 })
  await expect(panel.locator('[data-testid="trust-start"]')).toHaveCount(0)

  // 一键补全（有可补全项时）：等补全真正完成（TK-65）。按钮在补全中改名为「补全中…」，按名字等 count 0
  // 会在点击后立刻通过（TK-65 失败根因）：创建项目会在补全还在建 worktree 时并发跑，撞出 already exists。
  const apply = panel.getByRole('button', { name: '应用所选补全' })
  if ((await apply.count()) > 0) {
    await apply.click()
    await expect(panel).toHaveAttribute('data-applying', 'true', { timeout: 20_000 })
    await expect(panel).toHaveAttribute('data-applying', 'false', { timeout: 20_000 })
  }
  await expect(panel.locator('.preflight-item.error')).toHaveCount(0, { timeout: 20_000 })
  const create = page.getByRole('button', { name: '创建项目' })
  await expect(create).toBeEnabled()
  await page.screenshot({ path: screenshotPath(`${c.shot}-2-fixed`), fullPage: true })

  // 创建：窗口切到新项目，主入口可用
  await create.click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText(c.name)
  await expect(page.locator('[data-testid="timeline-skeleton"]')).toHaveCount(0)

  // 团队会话启动（stub）：左栏出现会话行；stub 记下了本项目 triage 的后台会话
  await expect(page.locator('.sidebar-list .row').first()).toBeVisible({ timeout: 30_000 })
  // 会话名形如 <slug>-triage（未打包运行时带 -dev 后缀：<slug>-dev-triage）
  await expect.poll(() => stubSessions(), { timeout: 30_000 }).toMatch(new RegExp(`"name":"${c.slug}(-dev)?-triage"`))
  await page.screenshot({ path: screenshotPath(`${c.shot}-3-created`), fullPage: true })

  // 项目列表
  await page.locator('[data-testid="project-switch"]').click()
  await expect(page.locator(`[data-testid="project-item-${c.slug}"]`)).toBeVisible()
  await page.keyboard.press('Escape')

  // 跨项目总览（独立窗口，单实例）
  const overview = await overviewWindow()
  await expect(overview.locator(`[data-testid="overview-project-${c.slug}"]`)).toBeVisible({ timeout: 30_000 })
  await overview.screenshot({ path: screenshotPath(`${c.shot}-4-overview`) })

  // 能建任务：architect 经 MCP 建任务，右栏出现
  const title = `${c.name} 的第一个任务`
  const created = await createTaskViaMcp(c.slug, title)
  expect(created).toContain('已创建任务 TK-1')
  await expect(page.locator('.task-item', { hasText: title })).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: screenshotPath(`${c.shot}-5-task`), fullPage: true })
  return page
}

/** 点「去信任」，等内置终端出现 claude 的信任提示，输入答案并回车（1 = 接受，其他 = 拒绝）。 */
async function answerTrustPrompt(page: Page, answer: string, shot: string): Promise<void> {
  const panel = page.locator('[data-testid="preflight"]')
  await panel.locator('[data-testid="trust-start"]').click()
  const term = panel.locator('[data-testid="trust-terminal"]')
  await expect(term).toContainText('Do you trust the files in this folder?', { timeout: 20_000 })
  if (answer === '1') await page.screenshot({ path: screenshotPath(`${shot}-1b-trust-terminal`), fullPage: true })
  const input = term.locator('textarea.xterm-helper-textarea')
  await input.pressSequentially(answer)
  await input.press('Enter')
}

/** 总览窗口：已打开就复用，否则点左栏「总览」按钮打开（单实例）。 */
async function overviewWindow(): Promise<Page> {
  const isOverview = (p: Page): boolean => !p.isClosed() && /#overview$/.test(p.url())
  const existing = cur().electronApp.windows().find(isOverview)
  if (existing) return existing
  const opened = cur().electronApp.waitForEvent('window')
  await cur().window.locator('[data-testid="open-overview"]').click()
  const w = await opened
  await w.waitForLoadState('domcontentloaded')
  return w
}

/** stub claude 记录的全部后台会话名。 */
function stubSessions(): string {
  const f = join(cur().env.root, 'stub-sessions.jsonl')
  return existsSync(f) ? readFileSync(f, 'utf8') : ''
}

/** 用 architect 会话的 MCP 配置（app 写在项目数据目录 mcp/ 下）直连 app 的 MCP 服务建任务，返回工具的文本结果。 */
async function createTaskViaMcp(slug: string, title: string): Promise<string> {
  // 会话名未打包运行时带 -dev 后缀：两种都认
  const dir = join(cur().env.dataDir, 'projects', slug, 'mcp')
  const candidates = [`${slug}-architect.json`, `${slug}-dev-architect.json`].map((f) => join(dir, f))
  await expect.poll(() => candidates.some((f) => existsSync(f)), { timeout: 30_000 }).toBe(true)
  const file = candidates.find((f) => existsSync(f)) as string
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: { flagship: { url: string; headers?: Record<string, string> } } }
  const { url, headers } = cfg.mcpServers.flagship
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers ?? {} } }))
  try {
    const r = (await client.callTool({
      name: 'task_create',
      arguments: { title, body: '## 背景\ne2e\n\n## 要做什么\ne2e\n\n## 验收条件\ne2e', priority: 'P2', level: 3 }
    })) as { content: { type: string; text: string }[]; isError?: boolean }
    const text = r.content.map((x) => x.text).join('\n')
    if (r.isError) throw new Error(`task_create 失败：${text}`)
    return text
  } finally {
    await client.close()
  }
}

test('普通仓库（只有 main，无 develop / .gitignore / CLAUDE.md）：补建 develop 与文件后创建，全程无手工修复', async () => {
  const { dir, git } = makeRepo('plain-repo', () => undefined)
  const head = git('rev-parse', 'HEAD')
  const page = await onboard({ name: 'Plain', slug: 'plain', repo: dir, mainBranch: 'develop', problems: ['主工作分支 develop 不存在', '.gitignore', '根目录没有 CLAUDE.md'], declineFirst: true, shot: '60-plain' })
  // 仓库目录检出的是 main、主工作分支是 develop：补全的 .gitignore / CLAUDE.md 自动提交在 develop 上（TK-403、本机看板 TK-50），
  // develop = main + 这次提交；创建流程结束后仓库目录没有留下任何改动（还在 main 上、HEAD 没动、没有多出文件）
  expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('status', '--porcelain')).toBe('')
  expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false)
  expect(existsSync(join(dir, '.gitignore'))).toBe(false)
  expect(git('rev-list', '--count', `${head}..develop`)).toBe('1')
  expect(git('show', '--name-only', '--format=', 'develop')).toBe('.gitignore\nCLAUDE.md')
  // 补全在集成目录（develop 的 worktree）里进行：创建流程结束后它仍然干净、检出主工作分支
  const integ = await integrationOf(page, 'plain')
  expect(integ.git('branch', '--show-current')).toBe('develop')
  expect(integ.git('status', '--porcelain')).toBe('')
  expect(readFileSync(join(integ.dir, '.gitignore'), 'utf8')).toContain('.env.local')
  expect(existsSync(join(integ.dir, 'CLAUDE.md'))).toBe(true)
})

test('已有 develop，.gitignore 缺少条目：补全 .gitignore 后创建', async () => {
  const { dir, git } = makeRepo('develop-repo', (git, d) => {
    writeFileSync(join(d, '.gitignore'), 'node_modules\n')
    writeFileSync(join(d, 'CLAUDE.md'), '# 约定\n')
    git('add', '.gitignore', 'CLAUDE.md')
    git('commit', '-q', '-m', 'docs')
    git('branch', 'develop')
  })
  const head = git('rev-parse', 'HEAD')
  const page = await onboard({ name: 'Devy', slug: 'devy', repo: dir, mainBranch: 'develop', problems: ['.gitignore 缺少 .env.local'], shot: '61-develop' })
  // 补全提交落在 develop 上：集成目录里的 .gitignore 两个条目都有；仓库目录（main）里的原样未动
  const integ = await integrationOf(page, 'devy')
  const ignore = readFileSync(join(integ.dir, '.gitignore'), 'utf8')
  expect(ignore).toContain('node_modules')
  expect(ignore).toContain('.env.local')
  expect(integ.git('branch', '--show-current')).toBe('develop')
  expect(integ.git('status', '--porcelain')).toBe('')
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n')
})

test('有未提交改动的仓库：预检给出警告但不阻止，创建后改动原样保留', async () => {
  const { dir, git } = makeRepo('dirty-repo', (g, d) => {
    writeFileSync(join(d, '.gitignore'), '.env.local\n')
    writeFileSync(join(d, 'CLAUDE.md'), '# 约定\n')
    g('add', '.gitignore', 'CLAUDE.md')
    g('commit', '-q', '-m', 'docs')
    writeFileSync(join(d, 'README.md'), '# 改了一半\n')
    writeFileSync(join(d, 'scratch.txt'), 'uncommitted\n')
  })
  await onboard({ name: 'Dirty', slug: 'dirty', repo: dir, mainBranch: 'main', problems: ['工作区不干净'], shot: '62-dirty' })
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# 改了一半\n')
  expect(readFileSync(join(dir, 'scratch.txt'), 'utf8')).toBe('uncommitted\n')
  expect(git('status', '--porcelain')).toContain('scratch.txt')
})
