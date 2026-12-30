import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 跨项目协调者（docs/requirements/coordinator.md）：总开关、总览与项目窗口的浮动窗口、各种关闭与不关闭、编号跳转、草稿不丢、memory。claude 用 stub。 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  const dir = join(app.env.dataDir, 'projects', 'kappa', 'tasks')
  mkdirSync(dir, { recursive: true })
  const discussions = join(app.env.dataDir, 'projects', 'kappa', 'discussions')
  mkdirSync(discussions, { recursive: true })
  // 等你回答的讨论：⌘D 打开它（TK-650）
  writeFileSync(
    join(discussions, 'D-1-seed.md'),
    ['---', 'id: "D-1"', 'title: "要不要加深色主题"', 'status: "needs-user"', 'createdBy: "kappa-architect"', 'subscribers: ["kappa-architect"]', 'linkedDocs: []', 'createdAt: "2026-12-01T01:00:00.000Z"', 'updatedAt: "2026-12-01T02:00:00.000Z"', '---', '', '问题：要不要加深色主题', '', '## 讨论记录', '', '### 2026-12-01 10:00 · kappa-architect', '', '请回答'].join('\n')
  )
  writeFileSync(
    join(discussions, 'D-2-seed.md'),
    ['---', 'id: "D-2"', 'title: "默认端口用哪个"', 'status: "needs-user"', 'createdBy: "kappa-architect"', 'subscribers: ["kappa-architect"]', 'linkedDocs: []', 'createdAt: "2026-12-01T01:00:00.000Z"', 'updatedAt: "2026-12-01T03:00:00.000Z"', '---', '', '问题：默认端口用哪个', '', '## 讨论记录', '', '### 2026-12-01 10:00 · kappa-architect', '', '请回答'].join('\n')
  )
  writeFileSync(
    join(dir, 'TK-1-seed.md'),
    ['---', 'id: "TK-1"', 'title: "导出报表"', 'status: "review"', 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  )
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const openOverview = async (): Promise<Page> => {
  const opened = app.electronApp.waitForEvent('window')
  await app.electronApp.evaluate(({ Menu }) => {
    const item = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === '总览')
    if (!item) throw new Error('找不到菜单项 总览')
    item.click()
  })
  const page = await opened
  await expect(page.getByTestId('overview')).toBeVisible({ timeout: 30_000 })
  return page
}

const ask = async (page: Page, text: string): Promise<void> => {
  await page.getByTestId('coordinator-input').fill(text)
  await page.getByTestId('coordinator-input').press('Enter')
}

const expectCentered = async (page: Page): Promise<void> => {
  await expect
    .poll(async () => {
      const box = await page.getByTestId('coordinator-float').boundingBox()
      const view = await page.evaluate(() => {
        const w = globalThis as unknown as { innerWidth: number; innerHeight: number }
        return { width: w.innerWidth, height: w.innerHeight }
      })
      if (!box) return false
      const inside = box.x >= 0 && box.y >= 0 && box.x + box.width <= view.width && box.y + box.height <= view.height
      return inside && Math.abs(box.x * 2 + box.width - view.width) <= 2 && Math.abs(box.y * 2 + box.height - view.height) <= 2
    })
    .toBe(true)
}

test('默认关闭：两处都没有入口', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.getByTestId('open-overview')).toBeVisible()
  await expect(app.window.getByTestId('open-coordinator')).toHaveCount(0)
  const overview = await openOverview()
  await expect(overview.locator('[data-testid="overview-project-kappa"]')).toBeVisible({ timeout: 30_000 })
  await overview.keyboard.press('Meta+Shift+KeyE')
  await expect(overview.getByTestId('coordinator')).toHaveCount(0)
  await expect(overview.getByTestId('overview-open-coordinator')).toHaveCount(0)
  await overview.close()
})

test('打开开关 → 在总览里提问 → 收到回答 → 点编号跳到项目', async () => {
  const main = app.window
  await main.getByTestId('open-settings').click()
  const byCoordinator = main.locator('[data-setting-id="coordinatorResources"] input')
  const section = (name: string): Promise<void> => main.getByRole('navigation', { name: '设置分区' }).getByRole('button', { name, exact: true }).click()
  await main.getByTestId('settings-advanced-toggle').click()
  await section('资源')
  await expect(byCoordinator).toBeDisabled() // 要先打开协调者
  await section('通用')
  await main.locator('[data-setting-id="coordinator"] input').check()
  await section('资源')
  await expect(byCoordinator).toBeEnabled()
  await expect(byCoordinator).not.toBeChecked()
  await main.screenshot({ path: screenshotPath('642-coordinator-resources-setting') })
  await main.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect.poll(() => main.evaluate(async () => (await (globalThis as unknown as { flagship: { getSettings(): Promise<{ settings: { coordinator?: boolean } }> } }).flagship.getSettings()).settings.coordinator)).toBe(true)

  const overview = await openOverview()
  // 总览打开时默认不显示
  await expect(overview.getByTestId('coordinator')).toHaveCount(0)
  await overview.getByTestId('overview-open-coordinator').click()
  await expect(overview.getByTestId('coordinator-input')).toBeFocused()
  await expectCentered(overview)
  await overview.getByTestId('coordinator-close').click()
  await expect(overview.getByTestId('coordinator')).toBeHidden()
  await overview.keyboard.press('Meta+Shift+KeyE')
  await expect(overview.getByTestId('coordinator-input')).toBeFocused()
  await overview.keyboard.press('Escape')
  await expect(overview.getByTestId('coordinator')).toBeHidden()
  await overview.keyboard.press('Meta+Shift+KeyE')
  await overview.mouse.click(8, 200)
  await expect(overview.getByTestId('coordinator')).toBeHidden()
  await overview.keyboard.press('Meta+Shift+KeyE')
  await expect(overview.getByTestId('coordinator-input')).toBeFocused()
  await ask(overview, '/tool task_get {"project":"kappa","id":"TK-1"}')
  await expect(overview.getByTestId('coordinator-input')).toHaveValue('')
  const link = overview.locator('[data-testid="coordinator-msg-assistant"] a[data-ref="kappa/TK-1"]')
  await expect(link).toBeVisible({ timeout: 30_000 })
  await overview.screenshot({ path: screenshotPath('630-coordinator-overview') })

  // 没发出去的草稿在总览自动关闭后还在
  await overview.getByTestId('coordinator-input').fill('没写完的问题')
  const closed = overview.waitForEvent('close')
  await link.click().catch(() => undefined)
  await closed
  await expect(main.getByTestId('detail-drawer')).toContainText('导出报表', { timeout: 30_000 })
})

test('项目窗口左栏底部也能打开：同一段对话、草稿还在、点编号跳到详情时让开', async () => {
  const main = app.window
  await main.keyboard.press('Meta+Shift+KeyE')
  await expect(main.getByTestId('coordinator-input')).toBeFocused()
  await main.keyboard.press('Meta+Shift+KeyE')
  await expect(main.getByTestId('coordinator-float')).toBeHidden()
  await main.getByTestId('open-coordinator').click()
  await expect(main.getByTestId('coordinator-float')).toBeVisible()
  await expectCentered(main)
  await expect(main.getByTestId('coordinator-input')).toHaveValue('没写完的问题')
  await expect(main.locator('[data-testid="coordinator-msg-assistant"] a[data-ref="kappa/TK-1"]')).toBeVisible()
  await ask(main, '你好')
  await expect(main.getByTestId('coordinator-msg-assistant').last()).toContainText('收到：你好', { timeout: 30_000 })
  await main.getByTestId('coordinator-input').fill('又一句草稿')
  await main.screenshot({ path: screenshotPath('630-coordinator-project') })
  // 点编号跳到本窗口的详情：浮动窗口让开
  await main.locator('[data-testid="coordinator-msg-assistant"] a[data-ref="kappa/TK-1"]').click()
  await expect(main.getByTestId('coordinator-float')).toBeHidden()
  await expect(main.getByTestId('detail-drawer')).toContainText('导出报表', { timeout: 30_000 })
})

test('关闭与不关闭：快捷键移走焦点、点外面、Esc、输入法、切走窗口；草稿和进行中的回答都还在', async () => {
  const main = app.window
  const float = main.getByTestId('coordinator-float')
  const input = main.getByTestId('coordinator-input')
  const open = async (): Promise<void> => {
    await main.keyboard.press('Meta+Shift+KeyE')
    await expect(input).toBeFocused()
  }
  await open()
  await expect(input).toHaveValue('又一句草稿')

  // 输入法选词时按 Esc、窗口失焦都不关
  await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
  await main.evaluate(() => (globalThis as unknown as { dispatchEvent(e: unknown): void; Event: new (t: string) => unknown }).dispatchEvent(new (globalThis as unknown as { Event: new (t: string) => unknown }).Event('blur')))
  await expect(float).toBeVisible()
  // 点里面、操作下拉框不关
  await main.getByTestId('coordinator-config-toggle').click()
  await main.getByTestId('coordinator-slot').focus()
  await expect(float).toBeVisible()
  await main.getByTestId('coordinator-config-toggle').click()

  // ⌘E：焦点到主入口
  await input.focus()
  await main.keyboard.press('Meta+KeyE')
  await expect(float).toBeHidden()

  // ⌘1：焦点到详情面板
  await open()
  await main.keyboard.press('Meta+Digit1')
  await expect(float).toBeHidden()
  await expect(main.getByTestId('detail-drawer')).toBeVisible()

  // 手动关闭后焦点回到打开前的位置（先收起详情面板，免得它盖住输入框）
  await main.keyboard.press('Meta+KeyE')
  await expect(main.getByTestId('detail-drawer')).toBeHidden()
  const composer = main.locator('.center textarea').first()
  await composer.click()
  await open()
  await main.keyboard.press('Escape')
  await expect(float).toBeHidden()
  await expect(composer).toBeFocused()

  // 点外面：那次点击照常生效
  await open()
  await composer.click()
  await expect(float).toBeHidden()
  await expect(composer).toBeFocused()

  // 回答进行中关掉，不中断
  await open()
  await ask(main, '关着也要答完')
  await main.keyboard.press('Escape')
  await expect(float).toBeHidden()
  await expect(main.getByTestId('coordinator-msg-assistant').last()).toContainText('收到：关着也要答完', { timeout: 30_000 })
  await open()
  await input.fill('又一句草稿')
})

test('最小窗口尺寸下不超出边界', async () => {
  const main = app.window
  const resize = (size: [number, number] | null): Promise<[number, number]> =>
    app.electronApp.evaluate(({ BrowserWindow }, next) => {
      const w = BrowserWindow.getAllWindows().find((x) => !x.webContents.getURL().endsWith('#overview'))
      if (!w) throw new Error('没有项目窗口')
      const before = w.getSize() as [number, number]
      const [mw, mh] = w.getMinimumSize()
      w.setSize(...(next ?? [mw || 800, mh || 500]))
      return before
    }, size)
  const before = await resize(null)
  await expectCentered(main)
  await expect(main.getByTestId('coordinator-send')).toBeInViewport()
  await main.screenshot({ path: screenshotPath('640-coordinator-min-window') })
  await resize(before)
})

test('能看和改 memory 与模型', async () => {
  const main = app.window
  await main.getByTestId('coordinator-config-toggle').click()
  await expect(main.getByTestId('coordinator-slot')).toHaveValue('worker-middle')
  await main.getByTestId('coordinator-slot').selectOption('worker-low')
  await main.getByTestId('coordinator-memory-edit').click()
  await main.getByTestId('coordinator-memory-editor').fill('回答先说结论')
  // 没保存的修改：关掉再打开还在
  await main.keyboard.press('Escape')
  await expect(main.getByTestId('coordinator-float')).toBeHidden()
  await main.getByTestId('open-coordinator').click()
  await expect(main.getByTestId('coordinator-memory-editor')).toHaveValue('回答先说结论')
  await main.getByTestId('coordinator-memory-save').click()
  await expect(main.getByTestId('coordinator-memory')).toContainText('回答先说结论')
  await expect.poll(() => main.evaluate(async () => (await (globalThis as unknown as { flagship: { getSettings(): Promise<{ settings: { coordinatorSlot?: string } }> } }).flagship.getSettings()).settings.coordinatorSlot)).toBe('worker-low')
  await main.screenshot({ path: screenshotPath('630-coordinator-config') })
  await main.getByTestId('coordinator-config-toggle').click()
  await ask(main, '/tool memory_get {}')
  await expect(main.getByTestId('coordinator-msg-assistant').last()).toContainText('version:', { timeout: 30_000 })
})

test('关掉开关：入口和面板都消失，重新打开后对话还在', async () => {
  const main = app.window
  const set = (v: boolean | null): Promise<unknown> => main.evaluate((x) => (globalThis as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ coordinator: x }), v)
  await set(null)
  await expect(main.getByTestId('coordinator-float')).toHaveCount(0)
  await expect(main.getByTestId('open-coordinator')).toHaveCount(0)
  await set(true)
  await main.getByTestId('open-coordinator').click()
  await expect(main.getByTestId('coordinator-msg-user').first()).toContainText('/tool task_get')
})

test('焦点移走自动关闭：⌘D、⌘←/⌘→、⌘P、⌘W 关；输入框里的 ⌘←/⌘→ 与 ⇧⌘↓、程序自动打开的详情不关', async () => {
  const main = app.window
  const float = main.getByTestId('coordinator-float')
  const input = main.getByTestId('coordinator-input')
  const drawer = main.getByTestId('detail-drawer')
  const floatOpen = async (): Promise<void> => {
    if (!(await float.isVisible())) await main.keyboard.press('Meta+Shift+KeyE')
    await expect(float).toBeVisible()
  }
  const reset = async (): Promise<void> => {
    await main.keyboard.press('Meta+KeyE')
    await expect(drawer).toBeHidden()
  }
  await reset()

  // ⌘D 打开等你回答的讨论（两个之一，按顺序）：浮动窗口关闭
  await floatOpen()
  await input.focus()
  await main.keyboard.press('Meta+KeyD')
  await expect(float).toBeHidden()
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText(/要不要加深色主题|默认端口用哪个/)
  await reset()

  // 建立历史：先开 D-1，再开 TK-1（程序自动打开，都不关）
  await pushOpenDetail('D-1')
  await expect(drawer).toContainText('要不要加深色主题')
  await pushOpenDetail('TK-1')
  await expect(drawer).toContainText('导出报表')

  // 输入框里的 ⌘← 仍是移动光标：不切换、不关
  await floatOpen()
  await input.focus()
  await main.keyboard.press('Meta+ArrowLeft')
  await expect(float).toBeVisible()
  await expect(drawer).toContainText('导出报表')

  // ⌘← 真的切换了内容（回到 D-1）：关
  await focusDrawer(drawer)
  await main.keyboard.press('Meta+ArrowLeft')
  await expect(drawer).toContainText('要不要加深色主题')
  await expect(float).toBeHidden()

  // 没有更前的内容时 ⌘← 不切换，不关
  await floatOpen()
  await focusDrawer(drawer)
  await main.keyboard.press('Meta+ArrowLeft')
  await expect(drawer).toContainText('要不要加深色主题')
  await expect(float).toBeVisible()

  // 输入框里的 ⌘→ 仍是移动光标：不切换、不关
  await input.focus()
  await main.keyboard.press('Meta+ArrowRight')
  await expect(drawer).toContainText('要不要加深色主题')
  await expect(float).toBeVisible()
  await main.keyboard.press('Meta+Shift+KeyE')
  await expect(float).toBeHidden()

  // ⇧⌘↓ 在详情里切到下一个问题：焦点在输入框里，浮动窗口不关
  await pushOpenDetail('D-1')
  await floatOpen()
  await input.focus()
  await main.keyboard.press('Meta+Shift+ArrowDown')
  await expect(drawer).toContainText('默认端口用哪个')
  await expect(float).toBeVisible()
  await main.keyboard.press('Meta+Shift+KeyE')
  await expect(float).toBeHidden()

  // ⌘P 只打开再取消：不关
  await floatOpen()
  await pressCmdP()
  await expect(main.getByTestId('search-palette')).toBeVisible()
  await main.keyboard.press('Escape')
  await expect(main.getByTestId('search-palette')).toHaveCount(0)
  await expect(float).toBeVisible()
  await main.keyboard.press('Meta+Shift+KeyE')
  await expect(float).toBeHidden()

  // ⌘P 选中结果：打开详情，浮动窗口关闭
  await floatOpen()
  await pressCmdP()
  await main.keyboard.type('TK-1')
  await main.keyboard.press('Enter')
  await expect(float).toBeHidden()
  await expect(drawer).toBeVisible()

  // ⌘W 在详情面板内：关面板，焦点回主入口，浮动窗口关闭
  await pushOpenDetail('TK-1')
  await expect(drawer).toBeVisible()
  await floatOpen()
  await focusDrawer(drawer)
  await pushCloseWindowRequest()
  await expect(drawer).toBeHidden()
  await expect(float).toBeHidden()
  await page_screenshot(main, '210-coordinator-focus-leaves')
})

/** 把焦点放到详情面板本身（非输入框），⌘←/⌘→ 与 ⌘W 才按详情面板处理 */
async function focusDrawer(drawer: Locator): Promise<void> {
  await drawer.evaluate((el) => {
    const node = el as HTMLElement
    node.tabIndex = -1
    node.focus()
  })
}

/** 程序自动打开详情（系统通知 / 待打开详情一类，不是用户操作）：浮动窗口不动 */
async function pushOpenDetail(ref: string): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }, r) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('flagship:push:openDetail', r)
  }, ref)
}

/** ⌘W 由主进程拦截后推送 closeWindowRequest；焦点在详情面板内时渲染进程只关面板 */
async function pushCloseWindowRequest(): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('flagship:push:closeWindowRequest')
  })
}

/** ⌘P 由主进程 before-input-event 拦截（Playwright 合成按键触发不了），这里直接推送 openSearch，同 global-search.spec */
async function pressCmdP(): Promise<void> {
  await app.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('flagship:push:openSearch')
  })
}

async function page_screenshot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: screenshotPath(name) })
}
