/** 项目设置的分区与设置项清单：项目设置页（渲染进程）与 ⌘P 搜索（主进程）共用。新增设置项要登记在这里（有守护测试）。 */

export type ProjectSettingsSection = 'basic' | 'model' | 'sleep' | 'prompts' | 'worktree' | 'merge' | 'repo' | 'danger'

export const PROJECT_SETTINGS_SECTIONS: ReadonlyArray<{ id: ProjectSettingsSection; title: string }> = [
  { id: 'basic', title: '基本信息' },
  { id: 'model', title: '模型' },
  { id: 'sleep', title: '会话与休眠' },
  { id: 'prompts', title: '附加提示词' },
  { id: 'worktree', title: 'worktree 初始化' },
  { id: 'merge', title: '合并检查' },
  { id: 'repo', title: '仓库中的设置' },
  { id: 'danger', title: '危险操作' }
]

export interface ProjectSettingItem {
  id: string
  section: ProjectSettingsSection
  label: string
  /** 一句话说明，只用于搜索 */
  hint: string
  /** 对应的表单字段（ProjectSettingsForm 的键） */
  fields: string[]
  /** 同义词 */
  words: string[]
}

export const PROJECT_SETTING_ITEMS = [
  { id: 'name', section: 'basic', label: '名称', hint: '项目显示名', fields: ['name'], words: ['项目名', '改名'] },
  { id: 'icon', section: 'basic', label: '项目图标', hint: '顶栏、左栏和总览里显示', fields: ['icon'], words: ['icon', '头像'] },
  { id: 'themeColor', section: 'basic', label: '主题色', hint: '顶栏、左栏色条与主入口输入框边框', fields: ['themeColor'], words: ['颜色', 'color'] },
  { id: 'goal', section: 'basic', label: '项目目标', hint: '写入各会话提示词', fields: ['goal'], words: ['目标', 'goal'] },
  { id: 'mainBranch', section: 'basic', label: '主工作分支', hint: '团队的改动最终合并进它，建项目后不能修改', fields: [], words: ['分支', 'branch'] },
  { id: 'releaseBranch', section: 'basic', label: '发布分支', hint: '自动更新与发布脚本以它为准', fields: ['releaseBranch'], words: ['分支', '发布', 'release'] },
  { id: 'modelProfile', section: 'model', label: '模型 Profile', hint: '本项目用哪个 Profile 决定各会话的模型', fields: ['modelProfile'], words: ['模型', '切换模型', 'profile', 'model'] },
  { id: 'hibernate', section: 'sleep', label: '项目空闲自动休眠', hint: '空闲一段时间后停止所有会话，有新消息时唤醒', fields: ['hibernateEnabled', 'hibernateIdleMin'], words: ['休眠', '空闲', '分钟'] },
  { id: 'directToArchitect', section: 'sleep', label: '消息直达 Architect', hint: '停用 triage 与 task-manager', fields: ['directToArchitect'], words: ['triage', '分诊', 'task-manager'] },
  { id: 'research', section: 'sleep', label: '调研交给只读临时 agent', hint: '要查代码、日志的问题派调研助手', fields: ['research'], words: ['调研', 'research'] },
  { id: 'researchSlot', section: 'sleep', label: '调研助手使用的模型槽位', hint: '打开调研后可选', fields: ['researchSlot'], words: ['调研', '模型'] },
  { id: 'extraPrompts', section: 'prompts', label: '附加提示词（项目约定）', hint: '追加到会话提示词，可按通用、worker、角色分别写', fields: ['extra'], words: ['提示词', '约定', 'prompt', 'memory', '记忆', '规则'] },
  { id: 'worktreeSetup', section: 'worktree', label: 'worktree 初始化命令', hint: '新建 worktree 后运行', fields: ['worktreeSetup'], words: ['初始化', '脚本', '命令行'] },
  { id: 'worktreeTimeout', section: 'worktree', label: '初始化超时', hint: 'worktree 初始化命令的超时秒数', fields: ['timeoutSec'], words: ['超时', 'timeout'] },
  { id: 'mergeChecks', section: 'merge', label: '合并前检查', hint: '四项检查的开关，命令由 Architect 填，也可以自己填', fields: ['mergeChecks'], words: ['检查命令', '测试', 'lint', '试跑', '开关'] },
  { id: 'fullTest', section: 'merge', label: '全量测试', hint: '每晚和阶段完成前由 app 运行，稳定失败时拦住发布；可选通过后自动发布', fields: ['mergeChecks'], words: ['每晚', '定时', 'nightly', '重跑', '测试', '自动发布', 'release'] },
  { id: 'verify', section: 'merge', label: '合并前验证', hint: '验证 agent 按改动选测试，由 app 在合并前运行', fields: ['mergeChecks'], words: ['验证 agent', '选测试', '测试', 'verify'] },
  { id: 'appMerge', section: 'merge', label: 'app 自动合并', hint: '停用 reviewer，由 app 合并和执行检查', fields: ['appMerge'], words: ['reviewer', '合并'] },
  { id: 'pushAfterMerge', section: 'merge', label: '合入后推送工作分支', hint: '任务合入后，把主仓库和子仓库的工作分支推到远端；默认关闭', fields: ['pushAfterMerge'], words: ['push', '推送', '远端', 'remote'] },
  { id: 'subRepos', section: 'merge', label: '子仓库', hint: '自动列出，可手工添加；任务改过的仓库都合入才标为已合并', fields: ['subRepos'], words: ['多仓库', '嵌套仓库', 'submodule', '工作分支', '重新扫描', '检查命令'] },
  { id: 'quarantine', section: 'merge', label: '主工作目录隔离区', hint: '查看并恢复从主工作目录移走的未跟踪文件', fields: [], words: ['隔离', '恢复文件'] },
  { id: 'repoSettings', section: 'repo', label: '仓库中的设置', hint: '把可移植设置写进仓库，或从仓库应用到本机', fields: [], words: ['同步', '导出', '导入'] }
] as const satisfies ReadonlyArray<ProjectSettingItem>

export type ProjectSettingId = (typeof PROJECT_SETTING_ITEMS)[number]['id']

export const projectSettingLabel = (id: ProjectSettingId): string => PROJECT_SETTING_ITEMS.find((i) => i.id === id)?.label ?? id
