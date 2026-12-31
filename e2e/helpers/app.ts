import { _electron, expect, type ElectronApplication, type Locator, type Page, type TestInfo } from '@playwright/test'
import { join } from 'node:path'
import { disposeE2eEnv, makeE2eEnv, type E2eEnv } from './env'
import { reapLeftovers } from './processes'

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

/**
 * 禁用 macOS 窗口状态恢复（TK-307）：这两项以命令行参数传给 AppKit（NSUserDefaults 的参数域，只对这个进程生效，不写任何全局 defaults）。
 * 否则 e2e 进程被 SIGKILL / 崩溃后，下次启动同一个 Electron.app（bundle id com.github.Electron）时 macOS 会弹出系统模态框
 * “The last time you opened Electron, it unexpectedly quit while reopening windows…”，抢焦点，违反 e2e“默认无打扰”约定。
 * demo-player.spec 的 host 进程同样要带上。
 */
export const NO_WINDOW_RESTORE_ARGS = ['-ApplePersistenceIgnoreState', 'YES', '-NSQuitAlwaysKeepsWindows', 'NO'] as const

/** 结束进程：先 SIGTERM 让 Electron 走正常退出流程，graceMs 内没退出才 SIGKILL（尽量避免非正常退出记录）。 */
export async function terminateProcess(proc: { exitCode: number | null; signalCode: NodeJS.Signals | null; once(e: 'exit', cb: () => void): unknown; kill(s?: NodeJS.Signals): boolean }, graceMs = 3_000): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  const exited = new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true)))
  proc.kill('SIGTERM')
  let timer: NodeJS.Timeout | undefined
  const ok = await Promise.race([exited, new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), graceMs)))])
  clearTimeout(timer)
  if (!ok) proc.kill('SIGKILL')
}

/**
 * 用隔离环境启动一次 app（out/ 需已构建，`volta run yarn build`）。
 * `beforeLaunch`：环境准备好之后、启动之前执行（改 settings.json、往临时 HOME 放文件等）。
 */
export async function launchApp(opts: { beforeLaunch?: (env: E2eEnv) => Promise<void> } = {}): Promise<AppInstance> {
  const env = await makeE2eEnv()
  await opts.beforeLaunch?.(env)
  let electronApp: ElectronApplication | undefined
  try {
    electronApp = await _electron.launch({
      // --use-mock-keychain：safeStorage 用 Chromium 的模拟钥匙串，用例保存密钥时不访问 / 不弹出系统钥匙串（TK-267）
      args: [mainEntryPath(), '--use-mock-keychain', ...NO_WINDOW_RESTORE_ARGS],
      cwd: REPO_ROOT,
      env: env.launchEnv,
      timeout: 60_000
    })
    const window = await electronApp.firstWindow()
    await window.waitForLoadState('domcontentloaded')
    return { env, electronApp, window }
  } catch (e) {
    // 启动到一半失败：结束已拉起的进程并删除临时目录，不留给后续用例
    if (electronApp) await terminateProcess(electronApp.process())
    await disposeE2eEnv(env)
    throw e
  }
}

/**
 * 关闭 app 并清理：app 有退出确认 / 多窗口收尾逻辑，`electronApp.close()` 可能一直等不到进程退出，
 * 所以直接在主进程 `app.exit(0)`（跳过 before-quit 拦截），再等进程结束；10 秒内没退出就 SIGTERM，再 3 秒不退才 SIGKILL。
 * 进程退出后删除这次运行的临时目录（TK-240），不留给下一次运行；还有遗留进程的结束掉并报错（TK-663）。
 */
export async function closeApp(app: AppInstance | undefined): Promise<void> {
  if (!app) return
  const proc = app.electronApp.process()
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
    await app.electronApp
      .evaluate(async ({ app: electronApp }) => {
        // 先结束终端与监视脚本再退出：终端的退出回调会让进程在退出时崩溃（TK-564）；app.exit 不经过 will-quit，脚本要在这里结束（TK-671）
        await (globalThis as { flagshipE2eShutdown?: () => Promise<void> }).flagshipE2eShutdown?.()
        electronApp.exit(0)
      })
      .catch(() => undefined)
    let timer: NodeJS.Timeout | undefined
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), 10_000)
      })
    ])
    clearTimeout(timer)
    if (timedOut) await terminateProcess(proc) // 先 SIGTERM 给 3 秒正常退出，仍不退才 SIGKILL
  }
  try {
    await reapLeftovers(app.env.root)
  } finally {
    await disposeE2eEnv(app.env)
  }
}

/**
 * 通过界面新建一个项目并等它就绪（主入口可用）。
 * repoPath 用绝对路径；worktreeRoot 留空让 app 自己填默认值。
 */
export async function createProjectViaUi(page: Page, opts: { name: string; repoPath: string; goal?: string; mainBranch?: string; checks?: boolean }): Promise<void> {
  // 打开新建项目表单：空态页的大按钮，或左栏底部的「＋ 新项目」
  const emptyStateBtn = page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' })
  if (await emptyStateBtn.isVisible().catch(() => false)) {
    await emptyStateBtn.click()
  } else {
    await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  }
  await fillNewProjectInWindow(page, opts)
}

/**
 * 「＋ 新项目」默认打开建项目助手（TK-472）：需要手动表单的用例先调用它切过去（已经是手动表单则不动）。
 */
export async function ensureManualNewProjectForm(page: Page): Promise<void> {
  const form = page.locator('form.new-project')
  const toManual = page.getByTestId('setup-manual')
  await expect(form.or(toManual).first()).toBeVisible({ timeout: 30_000 })
  if (!(await form.isVisible())) await toManual.click()
  await expect(form).toBeVisible()
}

/** 新建项目表单的「高级选项」默认折叠（新人引导 T4）：需要操作其中字段的用例先调用它展开。 */
export async function openNewProjectAdvanced(form: Locator): Promise<void> {
  const details = form.getByTestId('new-project-advanced')
  if ((await details.getAttribute('open')) === null) {
    await details.locator('summary').first().click()
  }
  await expect(details).toHaveAttribute('open', '')
}

/**
 * 在已打开的新建项目表单里填写并创建，等主入口输入框出现（窗口就绪）。
 * 表单所在窗口可以是新开的窗口（左栏「＋ 新项目」，TK-299）。
 * mainBranch：主工作分支（不给用表单默认的 main）。
 */
export async function fillNewProjectInWindow(page: Page, opts: { name: string; repoPath: string; goal?: string; mainBranch?: string; checks?: boolean }): Promise<void> {
  await ensureManualNewProjectForm(page)
  await page.locator('input[placeholder="例如 Flagship"]').fill(opts.name)
  await page.locator('input[placeholder="~/projects/demo"]').fill(opts.repoPath)
  if (opts.goal !== undefined) {
    await page.locator('[data-testid="new-project-goal"]').fill(opts.goal)
  }
  if (opts.mainBranch !== undefined) {
    await page.locator('label', { hasText: '主工作分支' }).locator('input').fill(opts.mainBranch)
  }
  // 默认打开的「合并检查」会让 Architect 去配置、任务先不能合并：与它无关的用例关掉
  if (!opts.checks) await page.getByTestId('new-check-merge').uncheck()
  await page.getByRole('button', { name: '创建项目' }).click()
  // 创建会校验仓库、建 worktree、启动 stub 会话：等主入口输入框出现（窗口就绪）
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
}

/** 项目设置「合并检查」：展开自己填写命令的「高级设置」（默认折叠）。 */
export async function openChecksAdvanced(form: Locator): Promise<void> {
  const box = form.getByTestId('merge-checks-advanced')
  if ((await box.getAttribute('open')) === null) await box.locator('> summary').click()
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

/** 设置页：展开左侧导航的「高级」分组（默认折叠，TK-456）；已展开则不动。 */
export async function expandAdvancedSettings(page: Page): Promise<void> {
  const toggle = page.locator('[data-testid="settings-advanced-toggle"]')
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
}

/**
 * 打开设置页：模拟应用菜单的主进程推送 `flagship:push:openSettings`，直到 `.settings-panel` 出现（TK-466）。
 * 渲染端订阅这条推送要等界面挂载完成；整套 e2e 里 app 启动慢时只推一次会丢失，所以没出现就重推（已出现不再推）。
 * 按窗口 URL 找主窗口（网络确认等场景可能另开总览窗口，不能取第一个窗口）。
 */
export async function openSettingsViaPush(app: AppInstance): Promise<void> {
  const page = app.window
  const panel = page.locator('.settings-panel')
  await expect
    .poll(
      async () => {
        if ((await panel.count()) > 0) return true
        const url = page.url()
        await app.electronApp.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === u)?.webContents.send('flagship:push:openSettings'), url)
        return false
      },
      { timeout: 20_000, intervals: [250, 500, 1000] }
    )
    .toBe(true)
}
