/**
 * 快捷键注册表（TK-170）：所有快捷键的按键与说明的单一数据源。
 * 快捷键列表弹层、KbdHint 的提示文本、应用菜单的 accelerator 都从这里取；
 * 新增快捷键时在这里登记，列表就不会漏。真正处理按键的代码仍在各自位置（renderer 的 useGlobalShortcuts / 各输入框 / main 的菜单），
 * 由单测校验菜单 accelerator 与注册表一致。
 */

export const SHORTCUT_GROUPS = ['全局导航', '主入口与输入框', '讨论 / 任务详情', '窗口与菜单', '终端'] as const
export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number]

export interface ShortcutDef {
  id: string
  group: ShortcutGroup
  /** 显示用按键（mac 符号：⌃ ⌥ ⇧ ⌘ 顺序） */
  keys: string
  desc: string
  /** 应用菜单里对应菜单项的 Electron accelerator；有则必须出现在 appMenu 的模板里 */
  accelerator?: string
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: 'search', group: '全局导航', keys: '⌘P', desc: '全局搜索：任务 / 讨论 / agent / Monitor / scheduler / 阶段 / 设置 / 操作（⌘←/⌘→ 切换分类，↩ 打开，⇧↩ 打开设置）' },
  { id: 'focusMain', group: '全局导航', keys: '⌘E', desc: '进入主入口并聚焦输入框（光标在末尾）' },
  { id: 'coordinator', group: '全局导航', keys: '⇧⌘E', desc: '打开协调者并聚焦输入框，再按一次关闭（项目窗口与总览窗口；设置里打开「协调者」后才生效）' },
  { id: 'openPrimary', group: '全局导航', keys: '⌘1~9', desc: '打开右栏第 n 个讨论 / 任务的详情并聚焦输入框（先讨论、后任务）' },
  { id: 'openAux', group: '全局导航', keys: '⌥⌘1~9', desc: '打开左栏第 n 个 Monitor / scheduler 的详情（先 Monitor、后 scheduler）' },
  { id: 'roadmap', group: '全局导航', keys: '⇧⌘M', desc: '打开 / 关闭 Roadmap 面板（阶段列表与进度）' },
  { id: 'questionCycle', group: '全局导航', keys: '⌘D', desc: '逐个打开等你回答的讨论：先没看过的，再按右栏顺序；走完回到第一个；没有时提示（输入框里也生效；有确认框或干预终端时不响应）' },
    { id: 'switchProject', group: '全局导航', keys: '⌃1~9', desc: '切换到第 n 个已启动的项目（按项目显示名字母序编号，未启动的不计）' },
  { id: 'showShortcuts', group: '全局导航', keys: '⌘/', desc: '显示 / 关闭快捷键列表', accelerator: 'CmdOrCtrl+/' },
  { id: 'hold', group: '全局导航', keys: '按住 ⌘ / ⌥', desc: '立即在对应入口旁显示快捷键提示（松开后消失）' },
  { id: 'send', group: '主入口与输入框', keys: '↩', desc: '发送（单行模式；所有输入框通用，空内容不发送）' },
  { id: 'newline', group: '主入口与输入框', keys: '⇧↩', desc: '换行，并进入多行模式（输入内容含换行即为多行模式）' },
  { id: 'multilineSend', group: '主入口与输入框', keys: '⌘↩', desc: '发送（任何模式都可；多行模式下 ↩ 与 ⇧↩ 都是换行，只能用它发送）' },
  { id: 'mention', group: '主入口与输入框', keys: '@', desc: '弹出会话列表，指名某个会话' },
  { id: 'timelineSearch', group: '主入口与输入框', keys: '⌘F', desc: '搜索主入口时间线（↩ / ↓ 下一条命中、⇧↩ / ↑ 上一条，Esc 清空）' },
  { id: 'paste', group: '主入口与输入框', keys: '⌘V', desc: '粘贴截图作为图片附件（主入口、讨论回复框、任务留言框）' },
  { id: 'replySend', group: '讨论 / 任务详情', keys: '↩ / ⌘↩', desc: '发送讨论回复 / 任务留言（规则同主入口：单行 ↩ 发送，多行 ⌘↩ 发送）' },
  { id: 'prevQuestion', group: '讨论 / 任务详情', keys: '⇧⌘↑', desc: '讨论详情：跳到上一个待回答的问题' },
  { id: 'nextQuestion', group: '讨论 / 任务详情', keys: '⇧⌘↓', desc: '讨论详情：跳到下一个待回答的问题' },
  { id: 'closeDetail', group: '讨论 / 任务详情', keys: 'Esc', desc: '关闭详情面板（同时取消钉住）；随后焦点：主入口 → 输入框；只读终端 → 回主入口并聚焦输入框；干预中的终端 → 回到该终端（保持干预）。钉住（分屏）时 Esc 不关闭面板，只把焦点移回左栏' },
  { id: 'pinFocusLeft', group: '讨论 / 任务详情', keys: '⌥⌘←', desc: '详情面板钉住（分屏）时：焦点移到左栏（主入口输入框 / 终端）' },
  { id: 'pinFocusRight', group: '讨论 / 任务详情', keys: '⌥⌘→', desc: '详情面板钉住（分屏）时：焦点移到右栏的详情面板' },
  { id: 'detailBack', group: '讨论 / 任务详情', keys: '⌘←', desc: '详情面板后退（输入框里仍是光标移到行首）' },
  { id: 'detailForward', group: '讨论 / 任务详情', keys: '⌘→', desc: '详情面板前进（输入框里仍是光标移到行尾）' },
  { id: 'togglePin', group: '讨论 / 任务详情', keys: '⇧⌘P', desc: '切换当前详情面板的 Pin（讨论 / 文档；置顶，不会被归档）' },
  { id: 'toggleSplit', group: '讨论 / 任务详情', keys: '⇧⌘\\', desc: '切换钉住（与主入口 / 终端左右分屏）；没有打开的详情面板时不生效' },
  { id: 'closeDetailWindow', group: '讨论 / 任务详情', keys: '⌘W', desc: '焦点在详情面板内时：取消钉住并关闭详情面板（不关窗口）；焦点在别处时仍是关闭窗口' },
  { id: 'newWindow', group: '窗口与菜单', keys: '⇧⌘N', desc: '新建窗口（直接进入新建项目）', accelerator: 'CmdOrCtrl+Shift+N' },
  { id: 'overview', group: '窗口与菜单', keys: '⇧⌘O', desc: '打开总览窗口（各项目的等你回答、执行中、待派单与异常；已打开则聚焦）', accelerator: 'CmdOrCtrl+Shift+O' },
  { id: 'closeWindow', group: '窗口与菜单', keys: '⌘W', desc: '关闭窗口（项目在后台继续运行）；焦点在详情面板内时改为取消钉住并关闭面板', accelerator: 'CmdOrCtrl+W' },
  { id: 'stopProjectAndClose', group: '窗口与菜单', keys: '⇧⌘W', desc: '停止项目：停止全部 agent 和 Monitor 脚本，窗口一起关闭，有 agent 在忙时先确认（⌘W 只关窗口，项目在后台继续运行）', accelerator: 'CmdOrCtrl+Shift+W' },
  { id: 'stopProjectAndCloseAlt', group: '窗口与菜单', keys: '⌥⌘W', desc: '同 ⇧⌘W（原来的快捷键，继续可用）', accelerator: 'CmdOrCtrl+Alt+W' },
  { id: 'cost', group: '窗口与菜单', keys: '⇧⌘C', desc: '打开状态窗口', accelerator: 'CmdOrCtrl+Shift+C' },
  { id: 'settings', group: '窗口与菜单', keys: '⌘,', desc: '打开设置', accelerator: 'CmdOrCtrl+,' },
  { id: 'projectSettings', group: '窗口与菜单', keys: '⌘.', desc: '打开 / 关闭当前项目的设置（输入框聚焦时也可用；没有打开项目的窗口里不生效）', accelerator: 'CmdOrCtrl+.' },
  { id: 'toggleLeftPanel', group: '窗口与菜单', keys: '⌘J', desc: '收起 / 展开左栏（输入框、终端里也生效，状态会记住）' },
  { id: 'toggleRightPanel', group: '窗口与菜单', keys: '⌘K', desc: '收起 / 展开右栏（右栏收起时详情面板仍可打开）' },
  { id: 'panelTabBoard', group: '窗口与菜单', keys: '⇧⌘B', desc: '右栏切到「看板」页签（已在该页签时收起右栏）' },
  { id: 'panelTabGit', group: '窗口与菜单', keys: '⇧⌘G', desc: '右栏切到「Git」页签（已在该页签时收起右栏）' },
  { id: 'panelTabFiles', group: '窗口与菜单', keys: '⇧⌘F', desc: '右栏切到「文件」页签（已在该页签时收起右栏）' },
  { id: 'toggleBothPanels', group: '窗口与菜单', keys: '⇧F12', desc: '有一边展开就两边都收起；两边都收起则都展开' },
  { id: 'intervene', group: '终端', keys: '⇧⌘I', desc: '进入 / 结束干预（终端默认只读）' },
  { id: 'leaveReadonlyTerminal', group: '终端', keys: 'Esc', desc: '只读终端里：回到主入口并聚焦输入框（详情面板开着与否都一样；干预中的 Esc 照常发给 claude）' },
  { id: 'endIntervene', group: '终端', keys: '⌃C', desc: '干预中结束干预（只在干预状态生效，不会发给 claude；要打断生成请按 Esc）' }
]

/** 取某个快捷键的显示按键（KbdHint 等引用，避免文本散落各处）。 */
export function shortcutKeys(id: string): string {
  const def = SHORTCUTS.find((s) => s.id === id)
  if (!def) throw new Error(`未登记的快捷键：${id}`)
  return def.keys
}

/** 按分组整理（保持注册顺序），弹层按此渲染；没有条目的分组不出现。 */
export function groupShortcuts(list: readonly ShortcutDef[] = SHORTCUTS): Array<{ group: ShortcutGroup; items: ShortcutDef[] }> {
  return SHORTCUT_GROUPS.map((group) => ({ group, items: list.filter((s) => s.group === group) })).filter((g) => g.items.length > 0)
}
