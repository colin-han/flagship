/**
 * 界面术语表（TK-454，P-8）：左栏 / 任务 / 讨论的 tooltip 与（后续）帮助面板读同一份数据，保证用词一致。
 * 概念清单以 docs/requirements/onboarding.md §4 为准；改文案只改这里。
 * 只放面向新人的解释，不放内部字段名；`anchor` 是帮助面板里的锚点（TK-458 使用）。
 */

export type GlossaryKey =
  | 'project'
  | 'mainBranch'
  | 'mainEntry'
  | 'team'
  | 'architect'
  | 'worker'
  | 'workerNo'
  | 'tier'
  | 'infra'
  | 'configured'
  | 'discussion'
  | 'task'
  | 'level'
  | 'priority'
  | 'phase'
  | 'anytime'
  | 'pendingMerge'
  | 'pendingRelease'
  | 'blocked'
  | 'paused'
  | 'monitor'
  | 'scheduler'
  | 'runMode'
  | 'dormant'
  | 'configConfirm'
  | 'crossProject'
  | 'taskTodo'
  | 'taskRunning'
  | 'taskRejected'
  | 'taskStalled'
  | 'taskDone'
  | 'taskInMain'
  | 'mainConfirm'
  | 'taskCancelled'

export interface GlossaryEntry {
  /** 界面上使用的名称 */
  term: string
  /** 一句话解释（给新人） */
  brief: string
  /** 可选的补充说明（帮助面板展示；tooltip 不用） */
  detail?: string
  /** 帮助面板里的锚点（可选的「了解更多」） */
  anchor?: string
}

export const GLOSSARY: Record<GlossaryKey, GlossaryEntry> = {
  project: { term: '项目', brief: '一个 git 仓库（的一个主工作分支）+ 一支 Claude 团队 + 一块看板；同一仓库可以建多个项目', anchor: 'project' },
  mainBranch: { term: '主工作分支', brief: '团队的改动最终合并进去的分支；同一仓库的多个项目各用各的', anchor: 'main-branch' },
  mainEntry: { term: '主入口', brief: '你对团队说话的地方；消息由 triage 分诊，打开「消息直达 Architect」后直接送达', anchor: 'main-entry' },
  team: { term: '团队', brief: '项目里干活的 Claude 会话：architect 负责设计，worker 负责实现', anchor: 'team' },
  architect: { term: 'architect', brief: '负责需求讨论、设计、拆任务（编号 W-0）', anchor: 'architect' },
  worker: { term: 'worker', brief: '在独立的 worktree 里实现任务；H / M / L 是能力档位（成本不同）', anchor: 'worker' },
  workerNo: { term: 'W-n', brief: '团队成员的编号：W-0 是 architect，其余是 worker；编号不变，显示名可以改', anchor: 'worker' },
  tier: { term: '档位 H / M / L', brief: 'worker 的能力档位，只接自己档位能做的任务难度（L1–L5）；对应关系随运行模式变化', anchor: 'run-mode' },
  infra: { term: 'INFRA', brief: '基础会话：triage 分诊、reviewer 合并代码、task-manager 管理看板（打开「消息直达 Architect」后停用 triage 和 task-manager，打开「app 自动合并」后停用 reviewer）', anchor: 'infra' },
  configured: { term: '（配置）', brief: '还没有读到真实模型（会话尚无回复），先显示配置里设置的模型；有回复后自动换成真实模型' },
  discussion: { term: '讨论（D-n）', brief: '你与 architect 就一个问题的往来；有「等待回答」时需要你处理', anchor: 'discussion' },
  task: { term: '任务（TK-n）', brief: '一件具体的工作；有优先级 P0–P2 与难度 L1–L5', anchor: 'task' },
  level: { term: '难度 L1–L5', brief: '任务的难度级别，1 最难、5 最简单；决定哪个档位（H / M / L）的 worker 能接', anchor: 'task' },
  priority: { term: '优先级 P0–P2', brief: 'P0 最急（你在等），P1 正常，P2 不急；同样状态下优先派 / 处理优先级高的', anchor: 'task' },
  phase: { term: '阶段（P-n）/ Roadmap', brief: '一批任务的里程碑；当前阶段之外的任务暂不派单', anchor: 'phase' },
  anytime: { term: '随时', brief: '不属于任何阶段的任务，不受阶段限制，随时可以派单', anchor: 'phase' },
  pendingMerge: { term: '待合并', brief: 'worker 做完了，等检查后合并进主工作分支', anchor: 'task-flow' },
  pendingRelease: { term: '待发布', brief: '已合并进主工作分支，等下一次发布', anchor: 'task-flow' },
  blocked: { term: '挂起', brief: '在等某件事（讨论定论、前置任务）；条件满足后自动解除，只写了原因的需要手动解除', anchor: 'blocked-paused' },
  paused: { term: '已暂停', brief: '到某个时间之前不做；到点自动回到待派单，沿用原分支', anchor: 'blocked-paused' },
  monitor: { term: 'Monitor（M-n）', brief: '持续运行的监视脚本，输出由一个会话分析处理；需你批准后才启动', anchor: 'monitor' },
  scheduler: { term: 'Scheduler（S-n）', brief: '按 cron 定时创建任务', anchor: 'scheduler' },
  runMode: { term: '运行模式', brief: '默认 / 贫穷 / 效率：决定各档位 worker 能接哪些难度的任务', anchor: 'run-mode' },
  dormant: { term: '休眠', brief: '项目空闲一段时间后会话自动休眠，有消息时自动唤醒', anchor: 'dormant' },
  configConfirm: { term: '配置确认（C-n）', brief: 'architect 想修改 Flagship 配置时，需要你在界面确认', anchor: 'config-confirm' },
  crossProject: { term: '跨项目（X-n）', brief: '项目之间的提问 / 请求（仅 architect 之间）', anchor: 'cross-project' },
  taskTodo: { term: '待派单', brief: '还没有 worker 接手；由 app 按难度级别自动派给空闲的 worker', anchor: 'task-flow' },
  taskRunning: { term: '执行中', brief: 'worker 正在实现', anchor: 'task-flow' },
  taskRejected: { term: '打回', brief: '合并前检查失败或有冲突，退回给 worker 处理', anchor: 'task-flow' },
  taskStalled: { term: '停滞', brief: '负责人很久没有进展，可能卡住了；app 会提示，不会自动处理', anchor: 'task-flow' },
  taskDone: { term: '已完成', brief: '已合并（并已发布，如果项目设置了发布分支）', anchor: 'task-flow' },
  taskInMain: { term: '已合入主任务', brief: '子任务已合进主任务自己的分支；主任务合回主工作分支之前不算已合并，也不会发布', anchor: 'task-flow' },
  mainConfirm: { term: '等你确认', brief: '尝试性的主任务已验收通过；你选「合回」之前不会进入主工作分支', anchor: 'task-flow' },
  taskCancelled: { term: '已取消', brief: '不再做了', anchor: 'task-flow' }
}

/** 任务状态流转一行图（任务组头「？」图例用）。 */
export const TASK_FLOW = ['待派单', '执行中', '待合并', '待发布', '已完成'] as const

/** tooltip 文案：`名称：一句话解释`。 */
export function glossaryHint(key: GlossaryKey): string {
  const g = GLOSSARY[key]
  return `${g.term}：${g.brief}`
}

/** 全部条目（帮助面板按这个顺序展示）。 */
export function glossaryEntries(): Array<GlossaryEntry & { key: GlossaryKey }> {
  return (Object.keys(GLOSSARY) as GlossaryKey[]).map((key) => ({ key, ...GLOSSARY[key] }))
}
