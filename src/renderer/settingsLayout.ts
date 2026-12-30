import { WATCHDOG_FIELDS, type SettingsForm } from './settingsLogic'

/** 设置页的分区、分区内的设置项清单与搜索 / 滚动联动的纯函数（TK-199）。不含存储与校验逻辑，那些在 settingsLogic.ts。 */

export type SectionId = 'general' | 'models' | 'sessions' | 'tasks' | 'release' | 'appearance' | 'resources' | 'external' | 'advanced'

/** 模型页内的两个标签（D-53）：Model Provider（卡片）/ Model Profile。 */
export type ModelsTab = 'provider' | 'profile'
export const MODELS_TABS: ReadonlyArray<{ id: ModelsTab; title: string }> = [
  { id: 'provider', title: 'Model Provider' },
  { id: 'profile', title: 'Model Profile' }
]

/** 设置分两级（TK-456）：常用（新人需要的）与高级（默认折叠，开发者向 / 排障 / 可选功能）。 */
export type SectionGroup = 'common' | 'advanced'
export const SECTION_GROUP: Record<SectionId, SectionGroup> = { general: 'common', models: 'common', tasks: 'common', release: 'common', appearance: 'common', sessions: 'advanced', resources: 'advanced', external: 'advanced', advanced: 'advanced' }
export const SECTION_GROUP_TITLE: Record<SectionGroup, string> = { common: '常用', advanced: '高级' }

export interface SettingSection {
  id: SectionId
  title: string
}

export const SECTIONS: readonly SettingSection[] = [
  { id: 'general', title: '通用' },
  { id: 'models', title: '模型' },
  { id: 'tasks', title: '任务与巡检' },
  { id: 'release', title: '更新与发布' },
  { id: 'appearance', title: '外观' },
  { id: 'sessions', title: '会话' },
  { id: 'resources', title: '资源' },
  { id: 'external', title: '外部消息' },
  { id: 'advanced', title: '高级与诊断' }
]

/** 页面所属分组。 */
export const groupOfSection = (id: SectionId): SectionGroup => SECTION_GROUP[id]

export interface SettingItem {
  id: string
  section: SectionId
  /** 短标签 */
  label: string
  /** 一句话说明（长了界面会收起） */
  hint?: string
  /** 覆盖的 SettingsForm 字段（watchdog 阈值用 `watchdog.<key>`）；不在表单里的设置项为空 */
  fields: string[]
  /** 设置键 / 生效标注键，供按键名搜索 */
  keys: string[]
  /** 额外搜索词 */
  words?: string[]
  /** 模型页内所在标签（仅 models 分区的项有） */
  tab?: ModelsTab
  /** 归入「阈值」子组（默认折叠） */
  group?: 'thresholds'
}

const THRESHOLD_ITEMS: SettingItem[] = WATCHDOG_FIELDS.map((w) => ({
  id: `watchdog.${w.key}`,
  section: 'tasks',
  label: `${w.label}（${w.unit}）`,
  fields: [`watchdog.${w.key}`],
  keys: ['watchdog', w.key],
  words: ['巡检', '阈值'],
  group: 'thresholds'
}))

export const ITEMS: readonly SettingItem[] = [
  { id: 'notifications', section: 'general', label: '系统通知', hint: '待回复讨论、合并失败、会话异常时发 macOS 通知', fields: ['notifications'], keys: ['notifications'] },
  { id: 'showActivity', section: 'general', label: '显示成员正在做什么', hint: '成员忙碌时用官方 Claude 的 Haiku 总结最近活动，显示在左栏名字下面；每个成员最多每分钟一次，每次约 0.0004 美元（全员持续忙碌时每天最多约 0.3 美元，走订阅时消耗额度）。发送的内容只有会话说的话、操作说明与文件名，不含你的输入原文、命令与输出、文件内容', fields: ['showActivity'], keys: ['showActivity'], words: ['haiku', '活动', 'activity'] },
  { id: 'coordinator', section: 'general', label: '协调者', hint: '不属于任何项目的助手，能查所有项目的任务、讨论、会话和资源，回答你的问题；对项目只读，看不到代码和密钥。只在你找它时启动，费用在状态窗口单独列出。打开后在总览窗口和项目窗口左栏底部可以找到它；关闭后对话和 memory 保留', fields: ['coordinator'], keys: ['coordinator', 'coordinatorSlot'], words: ['跨项目', 'coordinator'] },
  { id: 'coordinatorResources', section: 'general', label: '由协调者安排资源', hint: '要先打开「协调者」。已批准的独占申请和互斥资源，由协调者决定什么时候给、先给谁；它不能越过独占时段，也不能收回已经给出的资源。关闭后立即恢复原来的规则', fields: ['coordinatorResources'], keys: ['coordinatorResources'], words: ['独占', '互斥', '调度', '资源'] },
  { id: 'preventIdleSleep', section: 'general', label: '阻止空闲休眠', hint: '有未完成任务时不让 Mac 进入空闲休眠（离开电脑一段时间后自动睡眠），团队才能在你离开时继续干活；合上笔记本盖子仍会休眠，无法阻止；左栏底部显示 ☕', fields: ['preventIdleSleep'], keys: ['preventIdleSleep'], words: ['睡眠', 'sleep'] },
  { id: 'sleepGuardNotBeforeHours', section: 'general', label: '暂停任务不计入的时长（小时）', hint: '设了「不早于」时间的暂停任务，距开始还有这么久以上就不算未完成，不会因它阻止休眠', fields: ['sleepGuardNotBeforeHours'], keys: ['sleepGuardNotBeforeHours'], words: ['休眠'] },
  { id: 'hangGuard', section: 'general', label: '没有响应时自动重启', hint: 'Flagship 连续 3 分钟没有响应时，先保存当时的调用栈和内存情况，再自动重启；agent 不受影响。1 小时内最多自动重启 2 次，之后只发通知', fields: ['hangGuard'], keys: ['hangGuard'], words: ['卡死', '守护', '无响应'] },
  { id: 'theme', section: 'general', label: '主题', hint: '暂不提供手动切换', fields: [], keys: ['theme'], words: ['暗色', '亮色', 'dark', 'light'] },

  { id: 'defaultModel', section: 'sessions', label: '默认模型', hint: '新增 worker、或会话不绑 Profile 槽位（写死模型）时预选的模型；与 Model Profile 无关', fields: ['defaultModel'], keys: ['defaultModel'], words: ['model', 'sonnet', 'opus'] },
  { id: 'modelProfiles', section: 'models', tab: 'profile', label: '模型 Profile', hint: '全局多组模型配置，项目引用后一键切换多会话模型；每个槽位可设 context 上限（触达时自动压缩，缺省 400k）；会话可绑定槽位或写死模型', fields: [], keys: ['modelProfiles', 'defaultModelProfile'], words: ['模型 Profile', '槽位', '切换模型', 'worker-high', '跟随', '默认 Profile', '默认', 'context 上限'] },
  { id: 'modelProviders', section: 'models', tab: 'provider', label: 'Model Provider', hint: '每个 provider 一张卡片：状态与引用方、端点与模型映射、密钥、测试连接、context 上限与价格；可套用智谱 GLM 模板', fields: [], keys: ['modelProviders', 'defaultModelProvider'], words: ['默认 provider', 'provider', '供应商', 'profile', 'GLM', '智谱', '模板', '测试连接', 'ANTHROPIC_BASE_URL', '环境变量'] },
  { id: 'secrets', section: 'models', tab: 'provider', label: '密钥', hint: 'token 类变量在 provider 卡片里逐个粘贴，加密存入系统钥匙串，界面不回显', fields: [], keys: ['secretKeys', 'safeStorage'], words: ['token', 'key', '钥匙串', 'API'] },
  { id: 'coserImport', section: 'models', tab: 'provider', label: '从 coser 导入', hint: '导入 ~/.config/coser/profiles 下的配置', fields: [], keys: ['coser'], words: ['profile', '导入'] },
  { id: 'modelLimits', section: 'models', tab: 'provider', label: '模型窗口、context 上限与价格', hint: '在各 Model Provider 卡片里按模型编辑模型窗口（模型实际能装多少 token，不触发压缩）与价格，一行一个模型；空 = 恢复默认', fields: [], keys: ['contextWindow', 'costPrices'], words: ['模型窗口', 'context', '上限', '价格', '价目', 'token', '成本', 'GLM'] },

  { id: 'triageRouter', section: 'sessions', label: 'triage 路由', hint: '用户输入由谁选收件人：Haiku 会话（triage，现状）或 Jev。选 Jev 后，输入原文和看板任务标题会发送给第三方服务 TypeSafe（所有项目）；置信度不够、出错或超时时仍交给 triage 会话；带 @ / 阶段 / 文档 / 讨论 / 任务 / 回复 / skill 标记的输入不调用 Jev。需要在「高级」里配置 Jev API key', fields: ['triageRouter', 'jevConfidence'], keys: ['triageRouter', 'jevConfidence'], words: ['jev', 'haiku', 'typesafe', '分诊', '路由', '置信度', '阈值'] },
  { id: 'autoRestartStaleSessions', section: 'sessions', label: '空闲时自动重启过期会话', hint: '提示词已更新的会话，空闲 ≥ 1 分钟且 2 分钟内没人在其终端键入时自动重启；关闭后保留「需重启」提示与手动重启入口', fields: ['autoRestartStaleSessions'], keys: ['autoRestartStaleSessions'] },
  { id: 'backgroundStatusLine', section: 'sessions', label: '后台会话显示状态栏', hint: '默认关闭：状态栏每次刷新都会拉起一串进程，而后台会话只有打开终端才看得到', fields: ['backgroundStatusLine'], keys: ['backgroundStatusLine'], words: ['statusline'] },
  { id: 'disabledPlugins', section: 'advanced', label: '会话禁用的插件', hint: '一行一个 name@marketplace；只影响 Flagship 启动的会话，不改 ~/.claude/settings.json；清空 = 不禁用任何插件', fields: ['disabledPlugins'], keys: ['disabledSessionPlugins'], words: ['plugin'] },
  { id: 'agentGrants', section: 'sessions', label: 'agent 免确认授权', hint: 'architect 修改本项目配置的 R1 请求，确认时勾选「30 分钟内同类不再确认」后生效；会话或 app 重启后失效，可在这里提前撤销', fields: [], keys: ['agentGrants'], words: ['agent 操控', '确认', '授权', 'R1', 'flagship_'] },
  { id: 'claudePath', section: 'advanced', label: 'claude 路径', hint: '留空 = 自动查找', fields: ['claudePath'], keys: ['claudePath'], words: ['可执行文件'] },

  { id: 'runMode', section: 'tasks', label: '运行模式', hint: '决定各档位（H / M / L）的 worker 能接哪些难度级别的任务，见下表；对所有项目生效，切换后下一轮派单起生效，执行中的任务不收回', fields: ['runMode'], keys: ['runMode'], words: ['贫穷', '省成本', '效率', '模式', '档位', '级别'] },
  { id: 'taskReviewIntervalMin', section: 'tasks', label: 'task-manager 走查间隔（分钟）', hint: '0 = 关闭；打开了「消息直达 Architect」的项目不走查', fields: ['taskReviewIntervalMin'], keys: ['taskReviewIntervalMin'], words: ['走查', '巡检'] },
  { id: 'watchdogEnabled', section: 'tasks', label: '会话异常巡检', hint: '检测卡住、离线、集成目录不干净等问题并告警；阈值见下方', fields: ['watchdogEnabled', 'watchdog'], keys: ['watchdog'], words: ['巡检', 'watchdog', '告警'] },
  ...THRESHOLD_ITEMS,

  { id: 'autoUpdate', section: 'release', label: '自动更新', hint: '发布分支前进时自动构建、安装并重启', fields: ['autoUpdate'], keys: ['autoUpdate'], words: ['发布', '升级'] },
  { id: 'hotUpdate', section: 'release', label: '只改前端时热更新', hint: '只构建界面、各窗口刷新，不重启 app；含 src/main 等改动仍完整安装', fields: ['hotUpdate'], keys: ['hotUpdate'], words: ['热更新'] },
  { id: 'signing', section: 'advanced', label: '代码签名', hint: '证书签名的版本更新后不会重新弹权限确认；ad-hoc 签名会', fields: [], keys: ['signing', 'codesign'], words: ['证书', 'ad-hoc', 'adhoc', '钥匙串', '权限', '签名'] },
  { id: 'selfProject', section: 'advanced', label: 'app 自身对应的项目', hint: '自动更新与一键发布以这个项目为准', fields: ['selfProject'], keys: ['selfProject'] },
  { id: 'releaseBranch', section: 'advanced', label: '发布分支（只读）', hint: '已迁移到项目设置，这里只是未设置时的回退', fields: ['releaseBranch'], keys: ['releaseBranch'], words: ['项目设置'] },

  { id: 'mainEntryView', section: 'appearance', label: '主入口显示方式', hint: '对话分组（默认）：同一个讨论、任务、计划任务、Monitor 或阶段的消息合成一组；其余的，你的一条输入和 agent 对它的回应排成一组。有新消息时整组移到底部。时间线：消息按时间顺序排列。不属于任何对象、也没有关联到输入的消息两种方式下都按时间排列。切换后立即生效', fields: ['mainEntryView'], keys: ['mainEntryView'], words: ['主入口', '时间线', '对话', '分组', '显示', 'T2'] },
  { id: 'fontSize', section: 'appearance', label: '终端字号', hint: undefined, fields: ['fontSize'], keys: ['terminal', 'fontSize'], words: ['字号', '字体', '终端'] },
  { id: 'lineHeight', section: 'appearance', label: '终端行高', hint: undefined, fields: ['lineHeight'], keys: ['terminal', 'lineHeight'], words: ['行高', '终端'] },

  {
    id: 'resources',
    section: 'resources',
    label: '资源与独占锁',
    hint: '本机计算资源的独占时段、可独占期、让出宽限、到期提醒，独占队列与最近的锁历史；性能测量等需要整台机器安静的工作经申请、用户批准后在可独占期内独占执行；互斥资源（同一时间只能有一个任务用的东西）的新建、使用者、排队与强制释放',
    fields: [],
    keys: ['resources', 'exclusive', 'lock'],
    words: ['资源', '独占', '独占时段', '随时', '禁止', '锁', '互斥', '占用', '强制释放', '可独占期', '让出', '宽限', '队列', '性能测量', '压测', '本机']
  },

  {
    id: 'external',
    section: 'external',
    label: '命令行工具与外部消息来源',
    hint: '安装 flagship 命令行工具，让本机上的其他程序给会话发消息；查看、切换或移除已允许 / 已拒绝的来源',
    fields: [],
    keys: ['external', 'cli', 'flagship send'],
    words: ['命令行', '外部', '来源', '安装', '消息', '监控', 'terminal']
  },

  { id: 'mcpPort', section: 'advanced', label: 'MCP 端口', hint: '修改后需重启 app，且运行中的会话需重启才能连上新端口', fields: ['mcpPort'], keys: ['mcpPort'], words: ['port'] },
  { id: 'gitAutoFetchMin', section: 'advanced', label: 'Git 自动 fetch 间隔（分钟）', hint: '0 = 关闭', fields: ['gitAutoFetchMin'], keys: ['gitAutoFetchMin'], words: ['fetch'] },
  { id: 'archiveDir', section: 'advanced', label: '归档目录', hint: '项目归档压缩包存放的目录；留空 = 默认的 <数据目录>/archives/。已有的压缩包不会搬动', fields: ['archiveDir'], keys: ['archiveDir'], words: ['归档', '压缩包', 'archive', '磁盘', '空间'] },
  { id: 'execStats', section: 'advanced', label: '子进程创建统计', hint: '端点安全软件会检查每次 exec，可按来源查看次数并清零', fields: [], keys: ['execStats'], words: ['诊断', 'exec', '进程'] },
  { id: 'jevKey', section: 'advanced', label: 'Jev API key（triage 路由）', hint: 'triage 路由选 Jev 时使用的 TypeSafe API key；加密存放，界面只显示已设置 / 未设置', fields: [], keys: ['jev', 'typesafe'], words: ['jev', '路由', 'typesafe', 'triage', 'key', '密钥'] }
]

/** 设置项是否匹配查询：空格分隔的每个词都要出现在 标签 / 说明 / 设置键 / 额外搜索词 里（忽略大小写）。 */
export function itemMatches(item: SettingItem, query: string): boolean {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (tokens.length === 0) return true
  const hay = [item.label, item.hint ?? '', ...item.keys, ...(item.words ?? [])].join('\n').toLowerCase()
  return tokens.every((t) => hay.includes(t))
}

/** 匹配查询的设置项 id 集合（空查询 = 全部）。 */
export function matchItemIds(query: string, items: readonly SettingItem[] = ITEMS): Set<string> {
  return new Set(items.filter((i) => itemMatches(i, query)).map((i) => i.id))
}

/** 含有匹配项的分区（保持原顺序）。 */
export function visibleSections(matched: ReadonlySet<string>, items: readonly SettingItem[] = ITEMS): SectionId[] {
  const has = new Set(items.filter((i) => matched.has(i.id)).map((i) => i.section))
  return SECTIONS.filter((s) => has.has(s.id)).map((s) => s.id)
}

/** 说明较长时界面默认收起成一行。 */
export const isLongHint = (text: string): boolean => text.length > 44

/** 表单里与基线不同的字段（watchdog 展开为 `watchdog.<key>`）；用于底部保存栏的“N 项未保存”。 */
export function dirtyFields(base: SettingsForm, cur: SettingsForm): string[] {
  const out: string[] = []
  for (const k of Object.keys(base) as Array<keyof SettingsForm>) {
    if (k === 'watchdog') {
      for (const w of WATCHDOG_FIELDS) if ((base.watchdog[w.key] ?? '') !== (cur.watchdog[w.key] ?? '')) out.push(`watchdog.${w.key}`)
    } else if (base[k] !== cur[k]) out.push(k)
  }
  return out
}

/** 有未保存改动的分区（用于导航上的小圆点）：按字段 → 设置项 → 分区归属。 */
export function dirtySections(dirty: readonly string[], items: readonly SettingItem[] = ITEMS): Set<SectionId> {
  const out = new Set<SectionId>()
  for (const f of dirty) {
    const it = items.find((i) => i.fields.includes(f))
    if (it) out.add(it.section)
  }
  return out
}

/** 搜索结果注明的「所属页」：分区标题，模型页再带标签名。 */
export function pageLabel(item: SettingItem): string {
  const sec = SECTIONS.find((s) => s.id === item.section)?.title ?? item.section
  const tab = item.tab ? MODELS_TABS.find((t) => t.id === item.tab)?.title : undefined
  return tab ? `${sec} › ${tab}` : sec
}

/** 当前窗口记住的设置页（sessionStorage 不可用 / 值不合法时回到第一页）。 */
export const SETTINGS_PAGE_KEY = 'flagship.settings.page'
export function restorePage(read: () => string | null): { section: SectionId; tab: ModelsTab } {
  let raw: string | null
  try {
    raw = read()
  } catch {
    raw = null
  }
  const [sec, tab] = (raw ?? '').split(':')
  const section = SECTIONS.find((s) => s.id === sec)?.id ?? SECTIONS[0].id
  const t = MODELS_TABS.find((x) => x.id === tab)?.id ?? 'provider'
  return { section, tab: t }
}

/** 本页是否有底部保存栏管辖的表单项（如模型页的设置在卡片内保存）。 */
export function pageHasForm(section: SectionId, items: readonly SettingItem[] = ITEMS): boolean {
  return items.some((i) => i.section === section && i.fields.length > 0)
}

/** 保存后需重启 app 才生效的设置项名称（按补丁里的顶层键，经清单换成标签，去重）。 */
export function restartNeeded(keys: readonly string[], effects: Readonly<Record<string, string>>, items: readonly SettingItem[] = ITEMS): string[] {
  const labels = keys.filter((k) => effects[k] === 'restart-app').map((k) => items.find((i) => i.keys.includes(k) && i.fields.length > 0)?.label ?? k)
  return [...new Set(labels)]
}

/** 进入设置页时指定落在哪一页（跨页跳转用，如项目设置 → 全局设置的模型页）。 */
export const gotoSettingsPage = (section: SectionId, tab?: ModelsTab): string => (tab ? `${section}:${tab}` : section)

/** 项目设置页的入口分区（从全局设置跳来时用；读取后清除）。 */
export const PROJECT_SETTINGS_ENTRY_KEY = 'flagship.projectSettings.entry'
