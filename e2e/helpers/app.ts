import { _electron, expect, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'
import { join } from 'node:path'
import { makeE2eEnv, type E2eEnv } from './env'

/** 仓库根目录（e2e/ 的上一级）。 */
const REPO_ROOT = join(__dirname, '..', '..')

/** 一个已启动的 app 实例：隔离环境 + Electron 进程 + 首个窗口。 */
export interface AppInstance {
  env: E2eEnv
  electronApp: ElectronApplication
  window: Page
}

/** 构建产物的主进程入口。 */
function mainEntryPath(): string {
  return join(REPO_ROOT, 'out', 'main', 'index.js')
}

/** 用隔离环境启动一次 app（out/ 需已构建，`volta run yarn build`）。 */
export async function launchApp(): Promise<AppInstance> {
  const env = await makeE2eEnv()
  const electronApp = await _electron.launch({
    args: [mainEntryPath()],
    cwd: REPO_ROOT,
    env: env.launchEnv,
    timeout: 60_000
  })
  const window = await electronApp.firstWindow()
  await window.waitForLoadState('domcontentloaded')
  return { env, electronApp, window }
}

/**
 * 关闭 app：app 有退出确认 / 多窗口收尾逻辑，`electronApp.close()` 可能一直等不到进程退出，
 * 所以直接在主进程 `app.exit(0)`（跳过 before-quit 拦截），再等进程结束。
 */
export async function closeApp(app: AppInstance): Promise<void> {
  const proc = app.electronApp.process()
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
  await app.electronApp.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined)
  await exited
}

/**
 * 通过界面新建一个项目并等它就绪（主入口可用）。
 * repoPath 用绝对路径；worktreeRoot 留空让 app 自己填默认值。
 */
export async function createProjectViaUi(page: Page, opts: { name: string; repoPath: string; goal?: string }): Promise<void> {
  // 打开新建项目表单：空态页的大按钮，或左栏底部的「＋ 新项目」
  const emptyStateBtn = page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' })
  if (await emptyStateBtn.isVisible().catch(() => false)) {
    await emptyStateBtn.click()
  } else {
    await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  }
  await page.locator('input[placeholder="例如 Flagship"]').fill(opts.name)
  await page.locator('input[placeholder="/path/to/repo"]').fill(opts.repoPath)
  if (opts.goal !== undefined) {
    await page.locator('form.new-project textarea').fill(opts.goal)
  }
  await page.getByRole('button', { name: '创建项目' }).click()
  // 创建会校验仓库、建 worktree、启动 stub 会话：等主入口输入框出现（窗口就绪）
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
}

/** 等待主入口时间线就绪（骨架屏消失）。 */
export async function waitForBoardReady(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="timeline-skeleton"]')).toHaveCount(0)
}

/**
 * 用例失败时给 app 的每个窗口截图并附到报告（落在 test-results/ 该用例目录下）。
 * app 窗口是手动启动的，不走 Playwright 的 `page` fixture，配置里的 screenshot: 'only-on-failure' 对它们不起作用，所以要显式截。
 * 在各 spec 的 `test.afterEach` 里调用。
 */
export async function attachFailureScreenshots(app: AppInstance, testInfo: TestInfo): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus) return
  const pages = app.electronApp.windows()
  for (const [i, page] of pages.entries()) {
    if (page.isClosed()) continue
    const path = testInfo.outputPath(`failed-window-${i + 1}.png`)
    try {
      await page.screenshot({ path, fullPage: true })
      await testInfo.attach(`失败截图（窗口 ${i + 1}）`, { path, contentType: 'image/png' })
    } catch {
      // 截图本身失败不掩盖用例的真实失败原因
    }
  }
}
