import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance, openSettingsViaPush } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 模型 Profile（TK-278）：设置页建组 → 项目引用 → 会话绑定槽位 → 切换 Profile 生效。
 * e2e 用 stub claude CLI：会话不真实拉起模型，只验证配置、事件与界面联动。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const openSettings = (): Promise<void> => openSettingsViaPush(app)

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

test('设置页：新建模型 Profile（6 槽位，worker-middle 用自定义模型）', async () => {
  const page = app.window
  await openSettings()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-profile"]').click()
  const box = page.locator('[data-testid="model-profiles"]')
  await expect(box).toBeVisible()
  await box.getByRole('button', { name: '新建 Profile' }).click()
  await page.locator('[data-testid="profile-add-static"]').click()
  const editor = page.locator('[data-testid="model-profile-editor"]')
  await editor.getByLabel('Profile 名').fill('性能组')
  const mid = editor.locator('tr[data-slot="worker-middle"]')
  await mid.getByRole('combobox').first().selectOption('自定义…')
  await mid.locator('input').fill('glm-5.3-flash')
  await editor.getByRole('button', { name: '保存' }).click()
  await expect(page.locator('[data-testid="model-profiles-msg"]')).toContainText('已保存 性能组')
  const saved = page.locator('[data-testid="model-profile-性能组"]')
  await expect(saved.locator('tr[data-slot="worker-middle"]')).toContainText('glm-5.3-flash')
  await expect(saved.locator('[data-testid="profile-usage"]')).toHaveText('未被项目引用')
  await page.screenshot({ path: screenshotPath('60-model-profiles-settings') })
  await page.getByRole('button', { name: '返回' }).click()
  await expect(page.locator('[data-testid="model-profiles"]')).toHaveCount(0)
})

test('项目设置引用 Profile；会话绑定槽位；切换 Profile 后运行中的会话提示重启', async () => {
  const page = app.window
  // 上一个用例可能留下打开的设置页：先关掉
  if (await page.locator('.settings-panel').count() > 0) await page.getByRole('button', { name: '返回' }).click()
  // 项目设置：⚙ → 项目设置
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  await page.locator('[data-testid="project-nav-model"]').click()
  await page.locator('[data-testid="project-model-profile"]').selectOption('性能组')
  await page.locator('form.new-project').getByRole('button', { name: '保存' }).click()
  await expect(page.locator('form.new-project')).toContainText('已保存')
  await page.screenshot({ path: screenshotPath('61-project-profile-ref') })
  // 关闭项目设置（Esc）
  await page.keyboard.press('Escape')
  // worker-1 右键 → 设置…（TK-282：唯一配置入口，抽屉内顶部分区标签）
  const row = page.locator('.session-row').filter({ has: page.locator('[data-role="worker-1"]') }).first()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '设置…' }).click()
  const drawer = page.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  await drawer.getByRole('tab', { name: '模型与运行' }).click()
  await drawer.getByText('跟随 Profile 槽位').click()
  await drawer.locator('[data-testid="profile-slot-select"]').selectOption('worker-middle')
  // TK-288：跟随槽位时只选槽位，模型与 Model Provider 都隐藏；切到「写死模型」才出现
  const form = drawer.locator('.worker-form')
  await expect(form.getByText('Model Provider', { exact: true })).toHaveCount(0)
  await expect(form.getByText('模型', { exact: true })).toHaveCount(0)
  await expect(drawer.locator('[data-testid="effective-runtime"]')).toContainText('glm-5.3-flash')
  await expect(drawer.locator('[data-testid="effective-runtime"]')).toContainText('claude-official')
  await page.screenshot({ path: screenshotPath('64-session-form-slot-mode') })
  await drawer.getByText('写死模型').click()
  await expect(form.getByText('Model Provider', { exact: true })).toHaveCount(1)
  await expect(form.getByText('模型', { exact: true })).toHaveCount(1)
  await expect(drawer.locator('[data-testid="effective-runtime"]')).toContainText('opus')
  await page.screenshot({ path: screenshotPath('65-session-form-fixed-mode') })
  await drawer.getByText('跟随 Profile 槽位').click()
  await drawer.getByRole('button', { name: '保存配置' }).click()
  // 有效模型随槽位解析：概览分区的模型立即变为槽位模型（e2e 下会话休眠，直接生效）
  await drawer.getByRole('tab', { name: '概览' }).click()
  await expect(drawer).toContainText('模型glm-5.3-flash')
  await page.screenshot({ path: screenshotPath('62-session-bind-slot') })
  await page.keyboard.press('Escape')
  // 切换 Profile 内容：设置页编辑性能组，把 worker-middle 改为 haiku
  await openSettings()
  // Profile 卡片显示引用它的项目（TK-327）
  await expect(page.locator('[data-testid="model-profile-性能组"] [data-testid="profile-usage"]')).toContainText('被项目 kappa 引用')
  await page.locator('[data-testid="model-profile-性能组"]').getByRole('button', { name: '编辑' }).click()
  const editor = page.locator('[data-testid="model-profile-editor"]')
  const mid = editor.locator('tr[data-slot="worker-middle"]')
  await mid.getByRole('combobox').first().selectOption('haiku')
  await editor.getByRole('button', { name: '保存' }).click()
  await expect(page.locator('[data-testid="model-profiles-msg"]')).toContainText('已保存 性能组')
  await page.getByRole('button', { name: '返回' }).click()
  // 切换生效：重启 worker-1 后，详情头部的模型（配置）变为新槽位模型（休眠会话不标记重启，下次启动自然用新配置）
  const row1 = page.locator('.session-row').filter({ has: page.locator('[data-role="worker-1"]') }).first()
  await row1.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '重启', exact: true }).click()
  await row1.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '设置…' }).click()
  await expect(page.locator('[data-testid="detail-drawer"]')).toContainText('模型haiku')
  await page.screenshot({ path: screenshotPath('63-profile-switch-effect') })
})

test('会话配置的 context 上限：绑定槽位首项「跟随槽位」；选 600k 再选回跟随；写死模型首项「不限」（TK-61）', async () => {
  const page = app.window
  // 上一个用例可能留下打开的设置页：先关掉
  if ((await page.locator('.settings-panel').count()) > 0) await page.getByRole('button', { name: '返回' }).click()
  // worker-1 绑定了性能组的 worker-middle 槽位（性能组槽位没设过上限：跟随值是缺省 400k）
  const openConfig = async (): Promise<void> => {
    const row = page.locator('.session-row').filter({ has: page.locator('[data-role="worker-1"]') }).first()
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '设置…' }).click()
    await page.locator('[data-testid="detail-drawer"]').getByRole('tab', { name: '模型与运行' }).click()
  }
  await openConfig()
  let drawer = page.locator('[data-testid="detail-drawer"]')
  let limit = drawer.getByTestId('context-limit-select')
  // 首项「跟随槽位」：会话没有自己的显式设置时停在它上面；括号里是槽位当前上限（缺省 400k）
  const slotOption = limit.locator('option').first()
  await expect(slotOption).toHaveAttribute('value', '__slot__')
  await expect(slotOption).toContainText('跟随槽位（当前 400k）')
  await expect(limit).toHaveValue('__slot__')
  await page.screenshot({ path: screenshotPath('67-session-follow-slot') })
  await page.keyboard.press('Escape')

  // 选 600k 保存 → project.json 里写入会话自己的 contextLimit
  await openConfig()
  drawer = page.locator('[data-testid="detail-drawer"]')
  limit = drawer.getByTestId('context-limit-select')
  await limit.selectOption('600000')
  await drawer.getByRole('button', { name: '保存配置' }).click()
  await expect(drawer.getByTestId('save-state')).toContainText('已保存')
  await page.keyboard.press('Escape')
  const project = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'kappa', 'project.json'), 'utf8')) as { sessions: { role: string; contextLimit?: number }[] }
  expect(project.sessions.find((s) => s.role === 'worker-1')?.contextLimit).toBe(600000)
  // 重开显示 600k
  await openConfig()
  drawer = page.locator('[data-testid="detail-drawer"]')
  await expect(drawer.getByTestId('context-limit-select')).toHaveValue('600000')
  await page.keyboard.press('Escape')

  // 选回「跟随槽位」保存 → 会话自己的 contextLimit 被清掉，重新打开停在「跟随槽位」
  await openConfig()
  drawer = page.locator('[data-testid="detail-drawer"]')
  limit = drawer.getByTestId('context-limit-select')
  await expect(limit.locator('option').first()).toContainText('跟随槽位（当前 400k）')
  await limit.selectOption('__slot__')
  await drawer.getByRole('button', { name: '保存配置' }).click()
  await expect(drawer.getByTestId('save-state')).toContainText('已保存')
  await page.keyboard.press('Escape')
  const project2 = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'kappa', 'project.json'), 'utf8')) as { sessions: { role: string; contextLimit?: number }[] }
  expect(project2.sessions.find((s) => s.role === 'worker-1')?.contextLimit).toBeUndefined()
  await openConfig()
  drawer = page.locator('[data-testid="detail-drawer"]')
  await expect(drawer.getByTestId('context-limit-select')).toHaveValue('__slot__')

  // 写死模型：首项是「不限」，没有「跟随槽位」项；切换时当前值跟着变，不悬空
  await drawer.getByText('写死模型').click()
  const fixedLimit = drawer.getByTestId('context-limit-select')
  await expect(fixedLimit.locator('option').first()).toHaveAttribute('value', '__none__')
  await expect(fixedLimit.locator('option').first()).toContainText('不限')
  await expect(fixedLimit).toHaveValue('__none__')
  await page.screenshot({ path: screenshotPath('67b-session-fixed-none') })
  // 切回跟随槽位：首项恢复「跟随槽位」且当前值回到它（会话已无自己的设置）
  await drawer.getByText('跟随 Profile 槽位').click()
  await expect(drawer.getByTestId('context-limit-select')).toHaveValue('__slot__')
  await page.keyboard.press('Escape')
})

test('槽位 context 上限：缺省 400k；改 600k / 不限 / 自定义保存后保持；低于 100k 保存显示主进程错误（TK-60）', async () => {
  const page = app.window
  // 上一个用例可能留下打开的设置页：先关掉
  if ((await page.locator('.settings-panel').count()) > 0) await page.getByRole('button', { name: '返回' }).click()
  await openSettings()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-profile"]').click()
  const card = page.locator('[data-testid="model-profile-性能组"]')
  // 旧数据没写 contextLimit：展示列显示缺省 400k（不是空 / 不限）
  await expect(card.locator('tr[data-slot="worker-middle"] td').nth(4)).toContainText('400k')
  await card.getByRole('button', { name: '编辑' }).click()
  const editor = page.locator('[data-testid="model-profile-editor"]')
  const mid = editor.locator('tr[data-slot="worker-middle"]')
  const midLimit = mid.getByRole('combobox', { name: 'context 上限' })
  await expect(midLimit).toHaveValue('400000') // 编辑态缺省也是 400k
  await midLimit.selectOption('600000')
  await editor.locator('tr[data-slot="worker-low"]').getByRole('combobox', { name: 'context 上限' }).selectOption('不限')
  const high = editor.locator('tr[data-slot="worker-high"]')
  await high.getByRole('combobox', { name: 'context 上限' }).selectOption('自定义…')
  await high.getByLabel('自定义上限（k tokens）').fill('500')
  await editor.getByRole('button', { name: '保存' }).click()
  await expect(page.locator('[data-testid="model-profiles-msg"]')).toContainText('已保存 性能组')
  // settings.json 里分别是 600000 / 0 / 500000
  const settings = JSON.parse(readFileSync(join(app.env.dataDir, 'settings.json'), 'utf8')) as { modelProfiles: Record<string, Record<string, { contextLimit?: number }>> }
  expect(settings.modelProfiles['性能组']['worker-middle'].contextLimit).toBe(600000)
  expect(settings.modelProfiles['性能组']['worker-low'].contextLimit).toBe(0)
  expect(settings.modelProfiles['性能组']['worker-high'].contextLimit).toBe(500000)
  // 重新打开（编辑器已收起，展示列）显示保存后的值
  await expect(card.locator('tr[data-slot="worker-middle"] td').nth(4)).toContainText('600k')
  await expect(card.locator('tr[data-slot="worker-low"] td').nth(4)).toContainText('不限')
  await expect(card.locator('tr[data-slot="worker-high"] td').nth(4)).toContainText('500k')
  await page.screenshot({ path: screenshotPath('66-profile-context-limits') })
  // 低于 100k 的自定义值：界面不重复校验，保存被主进程拒绝，错误显示出来且不崩溃
  await card.getByRole('button', { name: '编辑' }).click()
  const midRow = page.locator('[data-testid="model-profile-editor"] tr[data-slot="worker-middle"]')
  await midRow.getByRole('combobox', { name: 'context 上限' }).selectOption('自定义…')
  await midRow.getByLabel('自定义上限（k tokens）').fill('50')
  await page.locator('[data-testid="model-profile-editor"]').getByRole('button', { name: '保存' }).click()
  const msg = page.locator('[data-testid="model-profiles-msg"]')
  await expect(msg).not.toContainText('已保存 性能组')
  await expect(msg).toContainText('contextLimit')
  await page.screenshot({ path: screenshotPath('66b-profile-context-limit-error') })
  await page.getByRole('button', { name: '返回' }).click()
})
