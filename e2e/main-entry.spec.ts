import { expect, test, type Locator, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主入口流程（TK-187）：发送消息、@ 指名、防发错确认框（Enter / Esc）、⌃数字 切换项目。
 * 需要两个项目同时打开，用于防发错匹配与项目切换。
 *
 * 用例互相独立（TK-240）：Playwright 在用例失败后会换一个新的 worker 进程、重新跑 beforeAll，
 * 即后续用例拿到的是一个全新的 app（没有任何项目）。所以每个用例开头用 ensureAlpha / ensureBeta 按需建好自己要的项目，
 * beforeEach 再把主入口复位（关掉弹层 / 详情、清空输入框与目标 / 回复标签），不依赖前面用例留下的状态。
 */

let app: AppInstance | undefined

/** 当前 app 实例（beforeAll 已启动）。 */
function cur(): AppInstance {
  if (!app) throw new Error('app 未启动')
  return app
}

test.beforeAll(async () => {
  app = await launchApp()
})

test.beforeEach(async () => {
  await resetMainEntry(cur().window)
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

/** 窗口里当前打开的项目名（左栏顶部项目切换按钮的文字）。 */
async function projectShown(page: Page): Promise<string> {
  return (await page.locator('[data-testid="project-switch"]').textContent().catch(() => null)) ?? ''
}

/** 把主入口复位到干净状态：关闭确认框 / 详情面板，取消回复与目标对象，清空输入框。 */
async function resetMainEntry(page: Page): Promise<void> {
  if ((await page.locator('[data-testid="misdirect-dialog"]').count()) > 0) await page.keyboard.press('Escape')
  if ((await page.locator('[data-testid="discussion-log"]').count()) > 0) await page.keyboard.press('Escape')
  for (const name of ['取消回复', '取消目标对象']) {
    const btn = page.getByRole('button', { name })
    if ((await btn.count()) > 0) await btn.click()
  }
  const ta = page.locator('.composer textarea')
  if ((await ta.count()) > 0) await ta.fill('')
}

/** 确保主窗口打开着项目 Alpha（全新 app 时通过界面新建）。 */
async function ensureAlpha(): Promise<Page> {
  const { window } = cur()
  if (!(await projectShown(window)).includes('Alpha')) {
    await createProjectViaUi(window, { name: 'Alpha', repoPath: cur().env.repoPath, goal: '端到端测试项目' })
  }
  await expect(window.locator('[data-testid="project-switch"]')).toContainText('Alpha')
  await expect(window.locator('[data-testid="timeline-skeleton"]')).toHaveCount(0)
  return window
}

/** 在新窗口里新建项目 Beta（⇧⌘N 同一菜单项），返回该窗口。 */
async function createBetaWindow(): Promise<Page> {
  const { electronApp } = cur()
  const winPromise = electronApp.waitForEvent('window')
  // 说明：⇧⌘N 是原生菜单 accelerator，CDP 合成按键不会触发它，改为在主进程直接点击同一个菜单项（同一条代码路径）。
  await electronApp.evaluate(({ Menu }, label) => {
    const menu = Menu.getApplicationMenu()
    const all = (menu?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    const item = all.find((i) => i.label === label)
    if (!item) throw new Error(`找不到菜单项 ${label}`)
    item.click()
  }, '新建窗口')
  const win2 = await winPromise
  await win2.waitForLoadState('domcontentloaded')
  // 新窗口直接进入新建项目表单（new-project 意图）
  await expect(win2.locator('form.new-project')).toBeVisible({ timeout: 30_000 })
  await win2.locator('input[placeholder="例如 Flagship"]').fill('Beta')
  await win2.locator('input[placeholder="/path/to/repo"]').fill(cur().env.repoPath)
  await win2.getByRole('button', { name: '创建项目' }).click()
  await expect(win2.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(win2.locator('[data-testid="project-switch"]')).toContainText('Beta')
  return win2
}

/** 确保 Alpha（主窗口）与 Beta（第二个窗口）都已打开，返回 Beta 的窗口。 */
async function ensureBeta(): Promise<Page> {
  await ensureAlpha()
  for (const page of cur().electronApp.windows()) {
    if (page === cur().window || page.isClosed()) continue
    if ((await projectShown(page)).includes('Beta')) return page
  }
  return createBetaWindow()
}

test('新建项目 Alpha：主入口与左栏会话就绪', async () => {
  const window = await ensureAlpha()
  // 左栏会话列表出现（主入口行之外还有会话行）
  await expect(window.locator('.sidebar-list .row').first()).toBeVisible({ timeout: 30_000 })
  await window.screenshot({ path: screenshotPath('01-alpha-created'), fullPage: true })
})

test('无打扰模式：窗口全部不显示（E2E_HEADED=1 时跳过）', async () => {
  test.skip(process.env.E2E_HEADED === '1', '有头模式下窗口可见')
  await ensureAlpha()
  const visible = await cur().electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))
  expect(visible.length).toBeGreaterThan(0)
  expect(visible.every((v) => !v)).toBe(true)
})

test('主入口发送消息：时间线出现用户气泡', async () => {
  const window = await ensureAlpha()
  await expect(window.locator('[data-testid="timeline-skeleton"]')).toHaveCount(0)
  await window.locator('.composer textarea').fill('请帮我整理一下本周的进展')
  await window.locator('.composer textarea').press('Meta+Enter')
  // 时间线出现自己的消息气泡（actor 为「我」的 user_input）
  await expect(window.locator('.event.ev-user .event-md')).toContainText('请帮我整理一下本周的进展')
  // 输入框被清空（草稿发送成功）
  await expect(window.locator('.composer textarea')).toHaveValue('')
  await window.screenshot({ path: screenshotPath('02-main-entry-send') })
})

test('开始输入通知主进程预唤醒（TK-295）：草稿空 → 非空触发一次，继续输入不重复，清空后再输入再次触发', async () => {
  const window = await ensureAlpha()
  const ta = window.locator('.composer textarea')
  await ta.fill('')
  // 包一层主进程的 IPC 处理函数计数（节流在主进程，这里只验证渲染进程的触发时机；claude 为 stub，不会真的拉会话）
  await cur().electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers
    const ch = 'flagship:userTyping'
    const orig = handlers.get(ch)
    if (!orig) throw new Error('userTyping 未注册')
    const g = globalThis as unknown as { __typing?: number }
    g.__typing = 0
    handlers.set(ch, (...a) => {
      g.__typing = (g.__typing ?? 0) + 1
      return orig(...a)
    })
  })
  const count = (): Promise<number> => cur().electronApp.evaluate(() => (globalThis as unknown as { __typing?: number }).__typing ?? 0)
  await ta.pressSequentially('开始')
  await expect.poll(count).toBe(1)
  await ta.pressSequentially('输入')
  await expect.poll(count).toBe(1)
  await ta.fill('')
  await ta.fill('粘贴的一段文本') // 整段写入等同粘贴：也算开始输入
  await expect.poll(count).toBe(2)
  await ta.fill('')
})

test('@ 指名会话：候选列表选择后发送，出现待确认角标', async () => {
  const window = await ensureAlpha()
  const ta = window.locator('.composer textarea')
  await ta.click()
  await ta.pressSequentially('请 @arch')
  // 候选列表出现，选 architect
  await expect(window.locator('.mention-picker')).toBeVisible()
  // 列表项格式：显示名 (编号) - 描述；选中后输入框里是标签 `@显示名 (编号)`
  await expect(window.locator('.mention-item', { hasText: 'architect' }).first()).toContainText(/Architect.*\(W-0\).*-/i)
  await window.locator('.mention-item', { hasText: 'architect' }).first().click()
  await expect(ta).toHaveValue(/^请 @Architect \(W-0\) ?$/)
  await window.screenshot({ path: screenshotPath('03a-mention-token') })
  await ta.press('Meta+Enter')
  // 气泡出现：提交的是 @W-0，时间线显示成 @显示名 (W-0)；带「→ architect（待确认）」路由角标（stub 不会转发，停在待确认）
  const bubble = window.locator('.event.ev-user', { hasText: '请 @Architect (W-0)' })
  await expect(bubble).toBeVisible()
  await expect(bubble.locator('.route-badge').first()).toContainText('architect')
  await window.screenshot({ path: screenshotPath('03-mention-send') })
})

test('@ 讨论后发送（TK-230）：选中 D-1 出现目标标签，发送后时间线带 → D-1 角标', async () => {
  const window = await ensureAlpha()
  const ta = window.locator('.composer textarea')
  await ta.click()
  await ta.pressSequentially('@D-')
  await expect(window.locator('.mention-picker')).toBeVisible()
  await expect(window.locator('.mention-group', { hasText: '讨论' })).toBeVisible()
  await window.locator('.mention-item', { hasText: 'D-1' }).first().click()
  // 目标标签显示在输入框上方，@查询从正文里移除
  await expect(window.locator('[data-testid="target-bar"]')).toContainText('D-1')
  await expect(ta).toHaveValue('')
  // 逐字输入而非 fill：回归 TK-240——选中目标后紧接着快速输入，首字不能被光标回跳挤到末尾
  await ta.pressSequentially('先按这个方向推进')
  await window.screenshot({ path: screenshotPath('03b-mention-object-target') })
  await ta.press('Meta+Enter')
  const bubble = window.locator('.event.ev-user', { hasText: '先按这个方向推进' })
  await expect(bubble).toBeVisible()
  await expect(bubble.locator('.target-badge')).toContainText('D-1')
  await expect(window.locator('[data-testid="target-bar"]')).toHaveCount(0)
  // 点角标打开该讨论的详情，日志里有这条回复
  await bubble.locator('.target-badge').click()
  await expect(window.locator('[data-testid="discussion-log"]').getByText('先按这个方向推进')).toBeVisible({ timeout: 20_000 })
  await window.screenshot({ path: screenshotPath('03c-mention-object-sent') })
  await window.keyboard.press('Escape')
})

test('@ 标签：退格整体删除；手打 @W-1 也能识别并显示为 @显示名 (W-1)（TK-294）', async () => {
  const window = await ensureAlpha()
  const ta = window.locator('.composer textarea')
  await ta.click()
  await ta.pressSequentially('@arch')
  await window.locator('.mention-item', { hasText: 'architect' }).first().click()
  await expect(ta).toHaveValue(/@Architect \(W-0\) $/)
  await ta.press('Backspace') // 先删标签后的空格
  await expect(ta).toHaveValue(/@Architect \(W-0\)$/)
  await ta.press('Backspace') // 整个标签一次删掉
  await expect(ta).toHaveValue('')
  await ta.fill('TK294 手打 @W-0 你好')
  await ta.press('Meta+Enter')
  const bubble = window.locator('.event.ev-user', { hasText: 'TK294 手打 @Architect (W-0) 你好' })
  await expect(bubble).toBeVisible()
  await expect(bubble.locator('.route-badge').first()).toContainText('architect')
  await window.screenshot({ path: screenshotPath('03d-mention-typed-id') })
})

/** 取 .event-head 与分诊转发标记的右边界（TK-241）。 */
async function headEdges(bubble: Locator): Promise<{ headRight: number; badgeRight: number; badgeLeft: number; others: { name: string; right: number }[] }> {
  const head = await bubble.locator('.event-head').boundingBox()
  const badge = await bubble.locator('.event-head .route-badges, .event-head .route-badge.pending').first().boundingBox()
  if (!head || !badge) throw new Error('找不到 .event-head 或路由标记')
  const others: { name: string; right: number }[] = []
  for (const sel of ['.reply-count', '.reply-btn', '.target-badge']) {
    const loc = bubble.locator(`.event-head ${sel}`)
    if ((await loc.count()) === 0) continue
    const box = await loc.first().boundingBox()
    if (box) others.push({ name: sel, right: box.x + box.width })
  }
  return { headRight: head.x + head.width, badgeRight: badge.x + badge.width, badgeLeft: badge.x, others }
}

test('分诊转发标记固定靠最右（TK-241）：分诊中 / 已转发 / @ 目标 / hover / 有回复', async () => {
  const window = await ensureAlpha()
  const ta = window.locator('.composer textarea')
  // 自行发送三条消息，不依赖前面用例（前面的用例可能不稳定）
  await ta.fill('TK241 普通消息')
  await ta.press('Meta+Enter')
  await ta.click()
  await ta.pressSequentially('TK241 @arch')
  await window.locator('.mention-item', { hasText: 'architect' }).first().click()
  await ta.press('Meta+Enter')
  await ta.click()
  await ta.pressSequentially('@D-')
  await window.locator('.mention-item', { hasText: 'D-1' }).first().click()
  // 等目标标签落定、输入框清空后再输入，避免与 @ 查询清理竞态
  await expect(window.locator('[data-testid="target-bar"]')).toContainText('D-1')
  await expect(ta).toHaveValue('')
  await ta.fill('TK241 带目标')
  await ta.press('Meta+Enter')
  // 1. 分诊中（stub 不会转发，停在待确认 / 分诊中）
  const plainId = await window.locator('.event.ev-user', { hasText: 'TK241 普通消息' }).first().getAttribute('id')
  // 用 id 定位，回复引用里也会出现同样的文字
  const plain = window.locator(`#${plainId}`)
  await expect(plain).toBeVisible()
  await plain.hover()
  let e = await headEdges(plain)
  expect(Math.abs(e.headRight - e.badgeRight)).toBeLessThanOrEqual(2)
  await window.screenshot({ path: screenshotPath('40-route-badge-pending-hover') })
  await window.locator('.composer textarea').hover()
  e = await headEdges(plain)
  expect(Math.abs(e.headRight - e.badgeRight)).toBeLessThanOrEqual(2)
  await window.screenshot({ path: screenshotPath('40-route-badge-pending-nohover') })

  // 2. @ 指名（路由角标组）
  const mention = window.locator('.event.ev-user', { hasText: 'TK241 @Architect (W-0)' })
  await expect(mention).toBeVisible()
  e = await headEdges(mention)
  expect(Math.abs(e.headRight - e.badgeRight)).toBeLessThanOrEqual(2)

  // 3. @ 目标（TargetBadge）+ 路由标记：路由标记靠最右，目标角标在它左侧
  const target = window.locator('.event.ev-user', { hasText: 'TK241 带目标' })
  await expect(target).toBeVisible()
  await target.hover()
  e = await headEdges(target)
  expect(Math.abs(e.headRight - e.badgeRight)).toBeLessThanOrEqual(2)
  for (const o of e.others) expect(o.right).toBeLessThanOrEqual(e.badgeLeft + 1)
  await window.screenshot({ path: screenshotPath('41-route-badge-target-hover') })

  // 4. 有回复：回复 plain 消息后，原消息出现「N 条回复」，路由标记仍靠最右
  await plain.hover()
  await plain.locator('[data-testid="reply-btn"]').click()
  await window.locator('.composer textarea').fill('回复一下上面这条')
  await window.locator('.composer textarea').press('Meta+Enter')
  await expect(plain.locator('[data-testid="reply-count"]')).toBeVisible()
  await plain.hover()
  e = await headEdges(plain)
  expect(Math.abs(e.headRight - e.badgeRight)).toBeLessThanOrEqual(2)
  expect(e.others.length).toBeGreaterThanOrEqual(2)
  for (const o of e.others) expect(o.right).toBeLessThanOrEqual(e.badgeLeft + 1)
  await window.screenshot({ path: screenshotPath('42-route-badge-replied-hover') })

  // 5. 非 user_input 事件（无路由标记）：「↩ 回复」仍在最右
  const other = window.locator('.event:not(.ev-user)').filter({ has: window.locator('[data-testid="reply-btn"]') }).first()
  if ((await other.count()) > 0) {
    await other.hover()
    const head = await other.locator('.event-head').boundingBox()
    const btn = await other.locator('[data-testid="reply-btn"]').boundingBox()
    if (head && btn) expect(Math.abs(head.x + head.width - (btn.x + btn.width))).toBeLessThanOrEqual(2)
  }
})

test('输入框按键规则（TK-255）：Enter 发送；Shift+Enter 换行进入多行模式（Enter 换行、⌘Enter 发送）；按钮图标随模式变化', async () => {
  const { window } = cur()
  const ta = window.locator('.composer textarea')
  const hint = window.locator('.composer [data-testid="send-hint"]')
  const sendBtn = window.locator('.composer button.btn.primary')
  await ta.click()
  // 单行模式：图标 ↵；空内容 Enter 不发送也不换行
  await expect(hint).toHaveText('↵')
  await ta.press('Enter')
  await expect(ta).toHaveValue('')
  await window.screenshot({ path: screenshotPath('43-send-key-single') })
  // Enter 发送
  await ta.fill('TK255 单行回车发送')
  await expect(sendBtn).toHaveAttribute('title', /Enter 发送，Shift\+Enter 换行/)
  await ta.press('Enter')
  await expect(window.locator('.event.ev-user', { hasText: 'TK255 单行回车发送' })).toBeVisible()
  await expect(ta).toHaveValue('')
  // Shift+Enter 换行并进入多行模式：图标 ⌘↵（非 mac 为 Ctrl↵），Enter 继续换行而不是发送
  await ta.fill('TK255 多行第一行')
  await ta.press('Shift+Enter')
  await expect(ta).toHaveValue('TK255 多行第一行\n')
  await expect(hint).toHaveText(/^(⌘|Ctrl)↵$/)
  await ta.pressSequentially('第二行')
  await ta.press('Enter')
  await ta.pressSequentially('第三行')
  await expect(ta).toHaveValue('TK255 多行第一行\n第二行\n第三行')
  await expect(window.locator('.event.ev-user', { hasText: 'TK255 多行第一行' })).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('44-send-key-multiline') })
  // ⌘Enter 发送（Meta 在 mac；其他平台 Ctrl）；发送后回到单行模式
  await ta.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
  await expect(window.locator('.event.ev-user', { hasText: 'TK255 多行第一行' })).toBeVisible()
  await expect(ta).toHaveValue('')
  await expect(hint).toHaveText('↵')
  // 粘贴 / 填入多行文本直接是多行模式：Enter 不发送
  await ta.fill('粘贴的第一行\n粘贴的第二行')
  await expect(hint).toHaveText(/^(⌘|Ctrl)↵$/)
  await ta.press('Enter')
  await expect(ta).toHaveValue('粘贴的第一行\n粘贴的第二行\n')
  // 删光换行回到单行模式
  await ta.fill('只剩一行')
  await expect(hint).toHaveText('↵')
  await ta.fill('')
})

test('新建第二个项目 Beta（新窗口）', async () => {
  await ensureAlpha()
  const win2 = await createBetaWindow()
  await win2.screenshot({ path: screenshotPath('04-beta-created'), fullPage: true })
})

test('防发错确认框：Esc 仍发到当前项目', async () => {
  await ensureBeta()
  const { window } = cur()
  // 注意：确认框只在「只命中其他项目」时弹出——消息里不能同时提到 Alpha（两边都命中不拦截）
  await window.locator('.composer textarea').fill('这条消息提到了 Beta 项目，其实是要在那边处理的')
  await window.locator('.composer textarea').press('Meta+Enter')
  const dialog = window.locator('[data-testid="misdirect-dialog"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Beta')
  await window.screenshot({ path: screenshotPath('05-misdirect-dialog') })
  // Esc = 仍发到当前项目（Alpha）
  await window.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(window.locator('.event.ev-user', { hasText: '其实是要在那边处理的' })).toBeVisible()
})

test('防发错确认框：Enter 改发到推荐项目', async () => {
  const win2 = await ensureBeta()
  const win1 = cur().window
  await win1.locator('.composer textarea').fill('再次提到 Beta，这次选择改发')
  await win1.locator('.composer textarea').press('Meta+Enter')
  await expect(win1.locator('[data-testid="misdirect-dialog"]')).toBeVisible()
  await win1.keyboard.press('Enter') // Enter = 改发到 Beta
  await expect(win1.locator('[data-testid="misdirect-dialog"]')).toHaveCount(0)
  // Beta 的窗口时间线里出现这条消息
  await expect(win2.locator('.event.ev-user', { hasText: '再次提到 Beta' })).toBeVisible()
})

test('⌃数字：切换到第 n 个已启动的项目', async () => {
  const win2 = await ensureBeta()
  const win1 = cur().window
  // 多窗口场景：win1=Alpha、win2=Beta，都处于已启动状态，编号按显示名排序 Alpha=1、Beta=2。
  // ⌃数字 的语义（TK-180）：目标项目已在本窗口打开就切换；已在别的窗口打开则聚焦那个窗口。
  // 说明：不依赖操作系统窗口焦点（无打扰运行时窗口不显示、不抢焦点）：
  // 记录主进程对各窗口 focus() 的调用，再按窗口里显示的项目名判断「聚焦了哪个窗口」。
  await cur().electronApp.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { __focusCalls?: Electron.BrowserWindow[] }
    g.__focusCalls = []
    for (const w of BrowserWindow.getAllWindows()) {
      // 只记录、不真的聚焦：无打扰运行时不能激活应用
      w.focus = (): void => {
        g.__focusCalls?.push(w)
      }
    }
  })
  const lastFocusedProject = async (): Promise<string> =>
    cur().electronApp.evaluate(async () => {
      const calls = (globalThis as unknown as { __focusCalls?: Electron.BrowserWindow[] }).__focusCalls ?? []
      const w = calls[calls.length - 1]
      if (!w) return ''
      return String(await w.webContents.executeJavaScript(`document.querySelector('[data-testid="project-switch"]')?.textContent ?? ''`))
    })
  await win2.keyboard.press('Control+1') // Alpha 在 win1：聚焦 Alpha 的窗口
  await expect.poll(lastFocusedProject, { timeout: 30_000 }).toContain('Alpha')
  await win1.keyboard.press('Control+2') // Beta 在 win2：聚焦 Beta 的窗口
  await expect.poll(lastFocusedProject, { timeout: 30_000 }).toContain('Beta')
})
