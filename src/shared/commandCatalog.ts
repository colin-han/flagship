import { COORDINATOR_NAME } from './coordinator'
import { SHORTCUTS } from './shortcutRegistry'

/**
 * 可从 ⌘P 执行的操作：应用菜单、左栏 ⚙ 菜单的名称也从这里取。删除项目不在其中（D-153）。
 */
export interface CommandDef {
  id: string
  label: string
  /** 一句话说明，只用于搜索和预览 */
  desc: string
  /** 同义词 */
  words: string[]
  /** 快捷键注册表里的 id */
  shortcut?: string
}

export const COMMANDS = [
  { id: 'stopProject', label: '停止项目', desc: '停止全部 agent 和 Monitor 脚本，窗口一起关闭，下次打开可接着做', words: ['关闭项目', 'stop'], shortcut: 'stopProjectAndClose' },
  { id: 'archiveProject', label: '归档项目', desc: '打包数据并删除各 worktree 释放磁盘空间，可随时恢复', words: ['archive'] },
  { id: 'restartSessions', label: '重启全部会话', desc: '重启本项目的所有 agent 会话', words: ['重启 agent', 'restart'] },
  { id: 'projectSettings', label: '项目设置', desc: '打开当前项目的设置', words: [], shortcut: 'projectSettings' },
  { id: 'newProject', label: '新建项目', desc: '在本窗口新建项目', words: ['添加项目', '创建项目'] },
  { id: 'newWindow', label: '新建窗口', desc: '新开一个窗口', words: [], shortcut: 'newWindow' },
  { id: 'closeWindow', label: '关闭窗口', desc: '只关窗口，项目在后台继续运行', words: [], shortcut: 'closeWindow' },
  { id: 'overview', label: '总览', desc: '打开总览窗口', words: ['跨项目', 'overview'], shortcut: 'overview' },
  { id: 'status', label: '状态窗口', desc: '查看成本、额度和会话状态', words: ['成本', '费用', '额度'], shortcut: 'cost' },
  { id: 'settings', label: '设置', desc: '打开全局设置', words: ['全局设置', '偏好'], shortcut: 'settings' },
  { id: 'coordinator', label: COORDINATOR_NAME, desc: '打开跨项目协调者', words: ['coordinator', '跨项目'], shortcut: 'coordinator' },
  { id: 'restartApp', label: '重启 Flagship', desc: '重启应用', words: ['重启应用'] },
  { id: 'help', label: '帮助面板', desc: '术语表、项目如何运转、常见问题', words: ['帮助', 'help'] },
  { id: 'welcome', label: '欢迎指南', desc: '重新打开欢迎页', words: ['引导', '新手'] },
  { id: 'shortcuts', label: '键盘快捷键', desc: '显示快捷键列表', words: ['快捷键', '热键'], shortcut: 'showShortcuts' }
] as const satisfies ReadonlyArray<CommandDef>

export type CommandId = (typeof COMMANDS)[number]['id']

export const COMMAND_IDS = COMMANDS.map((c) => c.id) as [CommandId, ...CommandId[]]

/** 只能由主进程执行的操作（应用菜单的处理函数）。 */
export const MENU_COMMAND_IDS = ['newWindow', 'closeWindow', 'restartApp'] as const
export type MenuCommandId = (typeof MENU_COMMAND_IDS)[number]

export const commandLabel = (id: CommandId): string => COMMANDS.find((c) => c.id === id)?.label ?? id

export const commandKeys = (c: CommandDef): string | undefined => SHORTCUTS.find((s) => s.id === c.shortcut)?.keys
