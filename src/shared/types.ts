import type { ProjectIcon } from './projectIcon'
import type { BoardTask, Priority } from '@flagship/board-core'
import type { ModelPrice } from './cost'
import type { AutoHibernate } from './hibernate'
import type { Misroute } from './misroute'
import type { TaskLevel, WorkerTier } from './dispatchRules'
import type { ModelProfiles, ModelSlot } from './modelProfiles'
import type { SmartProfiles } from './smartProfiles'
import type { MergeChecks } from './mergeChecks'
export type CwdKind = 'repo' | 'worktree' | 'integration'
export interface SessionConfig {
  /** 角色名，同时是会话名的后缀（`<slug>-<role>`）；worker 可自定义，如 ui-worker */
  role: string
  model: string
  cwd: CwdKind
  modelProvider: string
  /** 'worker'：干活的会话。缺省时 `worker-N` 推断为 worker（兼容旧配置）；'monitor'：监视型会话（TK-120），不取任务，只处理 watch 脚本输出的批次 */
  kind?: 'worker' | 'monitor'
  /** worker 档位（D-40：H / M / L）；缺省按模型自动推断。旧配置的 economy / standard / strong 读取时迁移 */
  tier?: WorkerTier
  /** context 上限（tokens，100k–模型窗口）：触达时由 Claude Code 自动压缩；缺省 = 不限制（TK-95） */
  contextLimit?: number
  /** 临时禁用（TK-215）：不再接受派单，手上任务做完后下线，不自动拉起；until 到点自动恢复，缺省 = 一直禁用到手动启用 */
  disabled?: WorkerDisabled
  /** 绑定的模型 Profile 槽位（TK-278）：设置后实际模型与 modelProvider 跟随项目引用的 Profile 切换，model / modelProvider 字段仅作回退 */
  profileSlot?: ModelSlot
  /** worker 编号（D-56，TK-290）：项目内自增、删除后不复用；对外引用写成 `W-n`。只有 architect（固定 0）与 worker 有 */
  workerId?: number
  /** 显示名（D-56）：创建时生成一次（之后改槽位 / 模型不变），可手动改，项目内唯一。只有带编号的会话有 */
  displayName?: string
}
/** worker 临时禁用状态（TK-215）。 */
export interface WorkerDisabled {
  /** 禁用时间（ISO） */
  since: string
  /** 自动恢复时间（ISO）；缺省 = 手动启用前一直禁用 */
  until?: string
  reason?: string
}
/** 创建 worktree 后在其目录中执行的钩子脚本。 */
export interface WorktreeSetup {
  /** 相对仓库根目录或绝对路径，如 `./scripts/bootstrap.sh`；用 `bash -lc` 在新 worktree 中执行 */
  command: string
  /** 超时秒数，默认 900 */
  timeoutSec?: number
}
export type ExtraPrompts = { common?: string; worker?: string } & Record<string, string | undefined>
/** 项目设置的修改（界面 / agent 工具共用）：只传要改的字段，null = 清除该设置。 */
export interface ProjectSettingsPatch {
  name?: string
  goal?: string
  releaseBranch?: string | null
  icon?: ProjectIcon | null
  themeColor?: string | null
  worktreeSetup?: WorktreeSetup | null
  mergeChecks?: MergeChecks | null
  extraPrompts?: ExtraPrompts | null
  autoHibernate?: AutoHibernate | null
  modelProfile?: string | null
  /** Artifact 目录（TK-339 / D-64，仓库内相对路径）：null 清除 */
  artifactDir?: string | null
  /** 消息直达 Architect（TK-555）：false / null = 关闭 */
  directToArchitect?: boolean | null
  /** app 自动合并（TK-557）：false / null = 关闭；没有合并检查时不能打开 */
  appMerge?: boolean | null
  /** 登记的子仓库：整体替换；空数组 / null = 取消登记。打开「app 自动合并」时不能登记 */
  subRepos?: import('./subRepos').SubRepoConfig[] | null
  /** 调研交给只读临时 agent：false / null = 关闭；没打开「消息直达 Architect」时不能打开 */
  research?: boolean | null
  /** 调研助手用哪个模型槽位；null = 缺省（M 档 worker） */
  researchSlot?: ModelSlot | null
}
export interface ProjectConfig {
  slug: string
  name: string
  repoPath: string
  mainBranch: string
  /** 发布分支（release branch）：留空 = 与主工作分支相同；自更新与发布脚本以它为准，Git 状态段显示主工作分支与它的差异 */
  releaseBranch?: string
  /** 项目图标（TK-84）：图标库键名 + 预设底色；缺省用名称首字母 + slug 哈希底色自动生成 */
  icon?: ProjectIcon
  /** 项目主题色（TK-135，#rrggbb）：缺省按 slug 哈希从预设色稳定分配 */
  themeColor?: string
  goal: string
  worktreeRoot: string
  /** 创建 worktree 后的钩子脚本（选填） */
  worktreeSetup?: WorktreeSetup
  /** 合并前检查（D-81 / TK-421）：命令列表 + 分档，渲染进 reviewer / worker 提示词；缺省 = 回退读仓库 CLAUDE.md */
  mergeChecks?: MergeChecks
  /** 项目级附加提示词（markdown）：common 给所有会话，worker 给所有 worker，其余键按角色名 */
  extraPrompts?: ExtraPrompts
  /** 项目空闲自动休眠（TK-133）；缺省开启、10 分钟 */
  autoHibernate?: AutoHibernate
  /** 已归档（TK-209）：项目列表默认隐藏，不参与 ⌃数字 编号；可取消归档 */
  archived?: boolean
  /** 引用的全局模型 Profile 名（TK-278）：缺省 = 不使用（所有会话按各自配置运行）；引用被删除时项目回退为不使用 */
  modelProfile?: string
  /** Artifact 目录（TK-339 / D-64）：仓库内相对路径（如 docs/artifacts），以主工作目录（检出主工作分支）中的文件为准；缺省 = 不启用 Artifact */
  artifactDir?: string
  /** 消息直达 Architect（TK-555，lead-slot.md §4）：打开后停用 triage 与 task-manager；缺省关闭。见 shared/roleSwitches.ts */
  directToArchitect?: boolean
  /** app 自动合并（TK-557，lead-slot.md §5）：打开后停用 reviewer，由 app 合并；缺省关闭 */
  appMerge?: boolean
  /** 登记的子仓库（docs/requirements/multi-repo.md）；缺省 = 没有登记，合并时只看主仓库 */
  subRepos?: import('./subRepos').SubRepoConfig[]
  /** 调研交给只读临时 agent（docs/requirements/readonly-agents.md）；缺省关闭 */
  research?: boolean
  /** 调研助手用的模型槽位；缺省 M 档 worker */
  researchSlot?: ModelSlot
  /** 下一个 worker 编号（D-56，TK-290）：只增不减，删除 worker 后不复用；存在即表示已完成编号迁移 */
  nextWorkerId?: number
  /** 建项目助手（D-96 / TK-472）的临时会话名：项目由助手创建时记录，供成本归属（TK-475）把助手会话的费用计入本项目 */
  setupAssistantSession?: string
  sessions: SessionConfig[]
}
/** 自定义 Model Provider（settings.json）：set 只放非敏感值；token 类变量只登记键名（secretKeys），值读自加密密钥库（safeStorage）。 */
export interface CustomModelProvider {
  set: Record<string, string>
  clear: string[]
  secretKeys: string[]
}
export interface ModelProvider {
  name: string
  set: Record<string, string>
  clear: string[]
}

// 讨论 / 任务 / 阶段的通用类型来自看板核心包（D-108 M0）；Task 在 BoardTask 之上加 Flagship 专属字段
export type { Discussion, DiscussionStatus, Phase, PhaseStatus, Priority, TaskComment, TaskStatus } from '@flagship/board-core'
export type RejectionReason = 'conflict' | 'checks_failed' | 'other'
export interface Rejection {
  reason: RejectionReason
  at: string
  conflicts?: string[]
  note?: string
  /** 失败命令的输出尾部（reason=checks_failed） */
  checkOutput?: string
}
/** reviewer 正在合并（TK-434）或跑压力段（TK-438，kind=stress，taskIds = 覆盖的任务） */
export interface MergingInfo {
  kind?: 'merge' | 'stress'
  taskId?: string
  taskIds?: string[]
  minutes: number
}

export interface Task extends BoardTask {
  /** app 派单的时间（ISO）；worker 用 task_claim 确认后写 confirmedAt，2 分钟内没确认 / 没动静则收回 */
  dispatchedAt?: string
  confirmedAt?: string
  /** architect 自己执行（D-79，task_create selfAssign）：创建即 in_progress、负责人是 architect，不进派单；任务一旦被释放 / 挂起 / 收回（回到 todo）标记即清除，按普通任务处理 */
  selfAssigned?: boolean
  branch?: string
  conflicts?: string[]
  /** 最近一次合并被打回的结构化原因 */
  lastRejection?: Rejection
  /** 连续被打回的次数（合并成功后清零）：连续多次才用警示色 */
  rejectionCount?: number
  /** reviewer 合并通过时附的（非阻塞）需求一致性意见 */
  reviewNote?: string
  /** 合并进主工作分支的提交（merge_result merged=true 时记录；存量任务由 app 回填） */
  mergeCommit?: string
  /** 合并时间（ISO） */
  mergedAt?: string
  /** 无法判定合并提交（存量任务回填不到）：留在待发布组，可手动标为已完成 */
  mergeUnknown?: boolean
  /** 最近一次请求合并时记下的子仓库改动；空数组 = 查过、没有改动，缺省 = 当时没有登记子仓库 */
  subRepoChanges?: import('./subRepos').SubRepoChange[]
  /** reviewer 没按提交号核对、写明理由放行 */
  subRepoWaiver?: string
  /** 已进入发布分支的时间（ISO；merged → released 时写入） */
  releasedAt?: string
  /** 每天时段（TK-103）：只在每天这个时间窗口内派单与执行，窗口结束时 app 通知负责人暂停 */
  schedule?: TaskSchedule
  /** 需要压力段（D-89 / TK-438）：只有 architect / task-manager 能设；合并后进入「待跑压力段」 */
  stressCheck?: boolean
  /** 待跑压力段（TK-438）：标记了 stressCheck 的任务合并后由 app 写入，压力段补跑（通过或失败）后清除 */
  stressPending?: StressPendingInfo
  /** 压力段修复任务（TK-438）：压力段失败时 app 自动建；未完成期间这些用例算「已知失败」，且禁止发布 / 阶段完成 */
  stressFix?: StressFixInfo
  /** 资源声明（TK-492，docs/requirements/resources.md）：不写 = 本机计算资源的共享访问；改成独占需要用户批准 */
  resources?: import('./resources').TaskResourceClaim[]
}
/** 待跑压力段（TK-438）：合并提交与进入清单的时间 */
export interface StressPendingInfo {
  /** 合并进主工作分支的提交（可能缺省） */
  commit?: string
  /** ISO */
  at: string
}
/** 压力段修复任务的标记（TK-438）：失败用例与出问题的那次压力段 */
export interface StressFixInfo {
  /** 第几次压力段（时间线里的「压力段 #n」） */
  run: number
  /** 这个任务负责修的失败用例（已知失败） */
  failedTests: string[]
}
/** 计划任务（scheduler，S-n）生成任务用的模板（正文模板在 Scheduler.body 里） */
/** 被 @ 的配置对象：Monitor 或 scheduler 的名字（TK-149） */
export interface ConfigTarget {
  kind: 'monitor' | 'scheduler'
  name: string
}

export interface SchedulerTaskTemplate {
  title: string
  priority: Priority
  /** 难度级别（D-40）；旧模板的 complexity / clarity 读取时换算 */
  level?: TaskLevel
}
/**
 * 计划任务（S-n）：按 cron 到点新建一个普通任务。
 * body = 任务正文模板 + `## 运行记录`（见 shared/scheduler.ts 的 splitSchedulerBody）。
 */
export interface Scheduler {
  id: string
  /** 名字（TK-149）：@ 解析用，规则同 Monitor 名；项目内唯一且不与会话角色名重名；旧数据缺省补成 `s-<n>` */
  name: string
  title: string
  enabled: boolean
  /** 已归档（删除即归档）：不再触发，文件保留 */
  archived?: boolean
  createdBy: string
  createdAt: string
  updatedAt: string
  /** 5 段 cron，如 `0 9 * * *` */
  cron: string
  /** IANA 时区，缺省本机 */
  tz?: string
  task: SchedulerTaskTemplate
  /** 上次生成的任务还没结束时，本次跳过（默认 true） */
  skipIfOpen: boolean
  lastRunAt?: string
  nextRunAt?: string
  lastTaskId?: string
  body: string
}
/** 任务每天时段：window 为 `HH:MM-HH:MM`（可跨午夜）；tz 为 IANA 时区名，缺省本机 */
export interface TaskSchedule {
  window: string
  tz?: string
  /** 用户点了「立即开始」跳过本次等待（TK-613）：此刻之前都视为在时段内（下一个窗口开始时间，ISO）；过期自然失效 */
  skipUntil?: string
}

export type EventKind =
  | 'user_input'
  /** 跨项目沟通（D-68 / TK-361）：X-n 发起 / 回复 / 结束 / 作废，ref = X-n */
  | 'cross_project'
  | 'routed'
  | 'post_to_user'
  | 'message_to_user'
  | 'question_to_user'
  | 'input_resent'
  | 'input_moved'
  | 'misroute'
  | 'task_review'
  | 'worktree_setup'
  | 'session_restart'
  | 'login'
  | 'intervention'
  | 'memory_updated'
  | 'discussion_created'
  | 'discussion_replied'
  | 'discussion_status'
  | 'discussion_pin'
  | 'scheduler_created'
  | 'scheduler_updated'
  | 'phase_updated'
  | 'scheduler_run'
  | 'monitor_created'
  | 'monitor_updated'
  | 'monitor_run'
  | 'task_created'
  | 'task_updated'
  | 'task_commented'
  /** 执行中任务的负责人闲置，app 已催办（TK-308） */
  | 'task_nudged'
  /** 催办后仍无进展，已通知 architect（TK-308，时间线告警） */
  | 'task_stall_escalated'
  | 'merge_requested'
  | 'merge_result'
  /** 压力段（D-89 / TK-438）：开始 / 结束（覆盖的任务、结果、耗时） */
  | 'stress_check'
  | 'session_started'
  | 'session_status'
  | 'session_env_mismatch'
  | 'release'
  | 'error'
  /** 降噪后的告警（本机看板 TK-27）：不需要用户立刻处理的提示；level 必填，重复问题带 issueKey + repeat */
  | 'notice'
  /** agent 操控（TK-356）：写入类请求卡片（ref = C-n），状态随请求实时变化 */
  | 'agent_request'
  /** agent 操控（TK-356）：请求的结果（允许并执行 / 拒绝 / 作废 / 失败） */
  | 'agent_result'
  /** 资源锁（TK-492）：app 中断了会话的当前一轮（等同按 Esc，不结束进程），ref = 会话名 */
  | 'session_interrupted'
  /** 外部程序经 `flagship send` 发给会话的消息（D-117）：来源、收件会话、正文、是否送达；ref = 会话名 */
  | 'external_message'
  /** 本项目会话之间的消息（TK-560）：从发送方的会话记录读到，actor 发给 to */
  | 'agent_message'
/** 用户消息的图片附件：n 是消息内的编号（文本中的 `[Image #n]`），path 是 app 保存的绝对路径。 */
export interface Attachment {
  n: number
  path: string
  mime: string
}
/** 用户回复主入口里某条消息时的引用快照（TK-147）：excerpt 是原文前 200 字，原消息之后被折叠或归档也能显示。 */
export interface ReplyTo {
  seq: number
  actor: string
  /** 原消息时间（ISO），用于引用前缀 */
  ts?: string
  excerpt: string
}
export interface FlagshipEvent {
  seq: number
  ts: string
  actor: string
  kind: EventKind
  ref?: string
  /** routed 事件：被转发的那条 user_input 的 seq（输入 id）；message_to_user / question_to_user / discussion_created / task_created：回应的是哪条用户输入（D-96 M3） */
  inputSeq?: number
  /** message_to_user / discussion_replied / task_commented：只是先说接下来要做什么，还没给结果（TK-567） */
  ack?: boolean
  /** user_input 事件：用户用 @ 指名的会话名（app 解析，triage 原样转发给它们） */
  mentions?: string[]
  /** @ 的是 Monitor / scheduler 的配置对象（TK-149）：消息改交 architect 调整它们，不发给 Monitor 会话 */
  configTargets?: ConfigTarget[]
  /** user_input 事件：发给哪个对象（D-n / TK-n / P-n，TK-230）：讨论 / 任务直接投递（不经 triage），阶段交 architect */
  targetRef?: string
  /** user_input 事件：targetRef 是用户在输入框里用 @ 选中的，显示时在正文前补上 @；点「回复」、在详情里发的没有（TK-561） */
  viaMention?: true
  /** user_input 事件：直接写进讨论 / 任务时（TK-560），它就是 targetRef 里的第几条记录 */
  entryNo?: number
  /** 读取时补上、不存在事件里：已经送达哪些会话（用户的消息）。note 只有 app 直接送达主入口消息时才有 */
  deliveredTo?: { session: string; at: string; note?: string }[]
  /** 读取时补上、不存在事件里：没带 inputSeq 时，这条答复的是哪一条。guessed = 按送达先后推断的 */
  answers?: { seq: number; guessed?: true }
  /** agent_message 事件：收件会话名 */
  to?: string
  /** input_moved 事件：被移走的那条 user_input 移到了哪个项目（项目名） */
  movedTo?: string
  /** misroute 事件：收件人把用户输入转交给别的会话（TK-300），供 health-monitor 统计分诊盲区 */
  misroute?: Misroute
  /** user_input 事件：这条消息是从哪个项目（项目名）移来的（TK-137） */
  movedFrom?: string
  /** user_input 事件：这条输入是对哪条消息的回复（TK-147） */
  replyTo?: ReplyTo
  /** user_input 事件：architect 标记它接着哪一条主入口消息说（TK-609）；只影响主时间线的分组 */
  followUpOf?: number
  /** user_input 事件：用户把它移出了会话，不再接受 followUp 标记 */
  followUpBlocked?: true
  /** user_input 事件：随消息发送的图片附件 */
  attachments?: Attachment[]
  /** session_status 事件：例行的状态变化（忙闲、休眠、唤醒、压缩），主时间线默认不显示（TK-635） */
  routine?: boolean
  /** notice 事件的级别（必填于 notice；error 事件没有）：warn = 建议关注，info = 仅记录 */
  level?: 'warn' | 'info'
  /** 稳定的问题标识（本机看板 TK-27）：同一问题重复出现时用它合并累计 */
  issueKey?: string
  /** 已有任务 / 讨论在处理这个问题（文本里的 TK-n / D-n 未结束，或调用方显式给出） */
  trackedBy?: string[]
  /** 同一 issueKey 的重复报告：累计次数与首次出现时间（ISO） */
  repeat?: { count: number; since: string }
  text: string
}

/** 终端屏幕快照（TK-167）：headless 终端序列化出的当前屏幕（含 scrollback），与 cols x rows 绑定；回放前 xterm 须先调成该尺寸。 */
export interface ScreenSnapshot {
  data: string
  cols: number
  rows: number
  /** 画面最后更新的时间（毫秒）：休眠 / 结束横幅据此显示"HH:MM 起" */
  at: number
}

/** 「去信任」临时终端（TK-254）的启动结果：已信任时不拉起进程。 */
export type TrustTerminalStart = { trusted: true } | { id: string }

/** 「去信任」临时终端结束：trusted = 结束时仓库已被信任；reason：trusted 检测到信任 / exited 进程自行退出（如拒绝信任）/ closed 用户关闭 */
export interface TrustTerminalEnd {
  trusted: boolean
  reason: 'trusted' | 'exited' | 'closed'
}

/** dormant（休眠）：空闲满约 60 分钟被 Claude Code 守护进程回收；不是异常，有活时由 app 自动 --resume 唤醒 */
export type SessionStatus = 'busy' | 'idle' | 'waiting' | 'offline' | 'starting' | 'failed' | 'dormant'
/** 游离会话（TK-70）：与受管会话同名、但不受 app 管理的后台会话。 */
export interface StrayInfo {
  id: string
  cwd: string
  status?: string
  startedAt?: string | number
  /** 用户选了「忽略」：本次运行不再弹框 */
  ignored?: boolean
}
/** 会话下长时间运行的命令（TK-75）。 */
export interface LongRunningCmd {
  pid: number
  pgid: number
  /** 命令摘要，如 `pnpm test:changed` */
  summary: string
  command: string
  minutes: number
  /** 命令和它全部子进程合计 */
  cpu: number
  startedAt: number
}
/** 系统过载（TK-75）：1 分钟 load average 持续高于 CPU 核数 × 倍数；附 CPU 占用最高的进程。 */
/** 主进程创建子进程的统计（TK-81）：自 since 起按来源标签的次数 */
export interface ExecStatsView {
  since: number
  elapsedMs: number
  total: number
  bySource: Array<{ source: string; count: number; ms?: number }>
}

export interface SystemLoadInfo {
  load: number
  cores: number
  /** 已持续过载的分钟数 */
  minutes: number
  top: Array<{ pid: number; cpu: number; summary: string }>
}
/** 成员「正在做什么」的一行总结（TK-540） */
export interface SessionActivity {
  text: string
  /** 生成时间（毫秒） */
  at: number
}
export interface SessionRuntime {
  name: string
  role: string
  model: string
  cwd: string
  bgId?: string
  sessionId?: string
  status: SessionStatus
  envOk?: boolean
  error?: string
  /** worktree 初始化钩子失败的原因；成功或重跑成功后清除 */
  setupError?: string
  /** 发现的同名游离会话（不受 app 管理、与本会话共用 worktree）：左栏提示，弹确认框让用户处理 */
  strays?: StrayInfo[]
  /** 会话进程（claude 后台会话）的 pid；巡检据此扫描它的子孙进程 */
  pid?: number
  /** reviewer 的主工作目录正在合并（存在 MERGE_HEAD）：任务号与已进行的分钟数；中性信息，不报错 */
  merging?: MergingInfo
  /** 会话下运行时间超过阈值的命令（巡检）：左栏显示 ⏱，可终止 */
  longRunning?: LongRunningCmd[]
  /** 疑似卡住：busy 很久且终端长时间没有输出（巡检判定），值为已无输出的分钟数；显示为错误状态，不触发自动重启 */
  stuckMinutes?: number
  /** 最近活动的一行总结（TK-540）：只在忙碌时显示 */
  activity?: SessionActivity
  /** 该会话输出了认证失效的错误，需要重新登录（TK-63） */
  authRequired?: boolean
  /** 该会话运行的提示词版本落后于当前提示词文件（需要重启才会读到新规则） */
  promptStale?: boolean
  /** 该会话所属 Model Provider（账号）正处于 token 限额（TK-224）：显示「限额中 · HH:MM 重置」徽标；限额解除后清除 */
  quota?: { profile: string; kind: '5h' | 'weekly' | 'other'; resetAt?: number; text: string }
  /** 绑定了 Profile 槽位但 Profile 无法解析（项目未引用 / 不存在 / 槽位 provider 不存在）：回退到默认模型 + claude-official 的说明（TK-288）；左栏显示 ⚠ */
  profileFallback?: string
  /** 使用的智能 Profile 正等待网络确认（TK-333）：值为智能 Profile 名；期间会话不启动（状态保持 dormant），不派单、不催办；左栏显示「等待网络确认」 */
  networkHold?: string
  /** 巡检（watchdog）发现的异常原因：卡住 / 意外离线 / 主工作目录不干净 / MCP 异常；问题消失后清除 */
  alert?: string
  /** 任务一致性提示（TK-49 / TK-100：同时进行多个任务、分支已合入但仍在 review 等）：只是橙色 ⚠ 提示，不是会话异常——不改变状态、不影响忙闲 / 闲置判定；每轮巡检重新计算，条件解除即清除 */
  taskAlert?: string
  /** 当前 context 占用（token 数）、该会话的 context 上限与数据时间（ISO）；读不到 transcript 时为空 */
  contextTokens?: number
  contextLimit?: number
  /** 上限的来源：settings 覆盖 / 官方模型默认 1M / 第三方 [1m] 后缀 / 默认值 / 会话或槽位的 contextLimit（config / slot，TK-59） */
  contextLimitSource?: 'override' | 'official' | 'extended-suffix' | 'default' | 'config' | 'slot'
  /** 会话或槽位配置了 contextLimit（有效上限，TK-59）时，该会话模型本身的窗口（左栏提示「上限 400k（配置）/ 模型窗口 1M」） */
  contextModelWindow?: number
  /** 上限来源为槽位时的槽位名（TK-61）：左栏悬停显示「上限 400k（槽位 worker-high）」 */
  contextLimitSlot?: string
  /** 被模型窗口截断前的原始上限（TK-61）：左栏悬停显示「上限 200k（槽位 worker-low 设 400k，模型窗口 200k）」 */
  contextLimitBeforeWindow?: number
  contextAt?: string
  /** transcript 中最近一条主线回复的真实模型 id（API 返回）与时间（ISO）；没有回复时为空（TK-89） */
  actualModel?: string
  actualModelAt?: string
  /** session_hello 上报的模型（transcript 暂无数据时的补充来源） */
  reportedModel?: string
}
export interface AgentListEntry {
  // `claude agents --json` 一行
  id: string
  sessionId: string
  name?: string
  cwd: string
  kind: string
  pid?: number
  status?: string
  state?: string
  /** 启动时间（claude agents --json 提供时） */
  startedAt?: string | number
}

/** 巡检阈值（分钟 / 次数），settings.json 的 `watchdog` 可覆盖。 */
export interface WatchdogThresholds {
  /** 是否启用，默认 true */
  enabled: boolean
  /** 巡检间隔（秒） */
  intervalSec: number
  /** busy 持续超过多少分钟才可能算"卡住" */
  stuckBusyMin: number
  /** 同时 PTY 超过多少分钟没有任何输出才算卡住 */
  stuckSilentMin: number
  /** 会话离线 / 失败（且不是用户手动停止）持续多少分钟才告警（避开启动 / 重启的瞬时状态） */
  offlineMin: number
  /** reviewer 的主工作目录持续多少分钟不干净才告警 */
  dirtyMin: number
  /** 同一问题多少分钟内不重复告警 */
  dedupeMin: number
  /** MCP 自检连续失败多少次才告警 */
  mcpFailures: number
  /** in_progress / rejected 任务的负责人会话离线超过多少分钟告警 */
  taskOwnerOfflineMin: number
  /** 同一负责人同时有这么多个（及以上）in_progress 任务时告警 */
  taskMultiInProgress: number
  /** 任务处于 review 超过多少分钟还没有合并结果时告警 */
  taskReviewStaleMin: number
  /** review 任务的分支已合入主工作分支，持续多少分钟还没有 merge_result 才告警（给 reviewer 正常合并→记录结果之间留宽限期，TK-153） */
  taskReviewMergedMin: number
  /** 讨论处于 answered（用户已回答）超过多少分钟、订阅者仍没有后续动作时，提醒订阅者处理（每个讨论只提醒一次） */
  discussionAnsweredMin: number
  /** 讨论停在 needs-user（等用户回答）超过多少分钟，提醒 architect 决定催问还是关闭（每个讨论只提醒一次，TK-469；默认 7 天） */
  discussionNeedsUserMin: number
  /** reviewer 的合并进行超过多少分钟才提示"合并长时间未完成"（进行中的合并本身是中性信息） */
  mergeStaleMin: number
  /** 会话的子孙进程运行超过多少分钟，在左栏显示为长时间运行的命令 */
  longRunMin: number
  /** 1 分钟 load average 持续超过 CPU 核数 × 此倍数 达到 overloadMin 分钟，才提示系统过载 */
  overloadFactor: number
  overloadMin: number
}

/** 数据目录下 settings.json 的可选项（R9）。 */
export interface AppSettings {
  claudePath?: string
  mcpPort?: number
  /** 哪个项目的仓库就是 app 自身的源码（用于检查新版本），默认 "flagship"。 */
  selfProject?: string
  /** 发布分支前进时是否自动构建、安装并重启（默认 true）；false 时只提示，用户点击后安装 */
  autoUpdate?: boolean
  /** 用户已选择不再提醒“app 是 ad-hoc 签名”（TK-220） */
  signingNoticeDismissed?: boolean
  /** 自更新跟踪的发布分支，默认 "main" */
  releaseBranch?: string
  /** 是否发 macOS 系统通知，默认 true */
  notifications?: boolean
  /** task-manager 例行走查的间隔（分钟），默认 30，0 = 关闭 */
  taskReviewIntervalMin?: number
  /** Git 状态段自动 fetch 远端的间隔（分钟），默认 0 = 关闭（只在用户点【fetch 远端】时 fetch） */
  gitAutoFetchMin?: number
  /** 会话异常巡检的阈值（缺省项用默认值）；enabled=false 关闭 */
  watchdog?: Partial<WatchdogThresholds>
  /** context 窗口上限（token）：default 默认 200000，extended（模型名带 [1m]）默认 1000000 */
  contextWindow?: { default?: number; extended?: number; models?: Record<string, number> }
  /** 长时间运行命令的额外排除列表（命令里包含任一子串就不算；在内置的 MCP server / 语言服务等之外追加） */
  longRunExclude?: string[]
  /** 会话列表轮询间隔（毫秒，TK-81）：稳态 steadyMs 默认 10000、过渡态 fastMs 2000、窗口不可见或无项目 idleMs 30000、过渡态结束后保持快速 fastHoldMs 30000 */
  agentsPoll?: { steadyMs?: number; fastMs?: number; idleMs?: number; fastHoldMs?: number }
  /** 终端 attach 按需策略（TK-116）：离开可见后多久断开（分钟，默认 5）、非必须挂载的最多保留几个（默认 3，LRU） */
  terminalAttach?: { idleMin?: number; maxResident?: number }
  /** 任务派单（D-32）：maxConcurrent = 同时执行任务数上限（缺省 = worker 数） */
  dispatch?: { maxConcurrent?: number }
  /** 运行模式（TK-365，全局）：决定各档位 worker 可接的任务级别；缺省 = default（H 1–2、M 2–4、L 4–5）；poor = 省成本，efficiency = 效率 */
  runMode?: 'default' | 'poor' | 'efficiency'
  /** triage 路由（TK-467，全局）：haiku = triage 会话分诊（缺省，现状）；jev = 先由 Jev 选收件人，低置信 / 出错 / 超时回落给 triage 会话。选 jev 后用户输入原文与看板任务标题会发给第三方服务 TypeSafe */
  triageRouter?: 'haiku' | 'jev'
  /** 主入口显示方式（D-99，全局）：grouped = 对话分组（缺省，12-16 起；回应紧跟在对应输入下，有新回应时整组移到底部）；timeline = 按时间线（显式选过的保持） */
  mainEntryView?: 'timeline' | 'grouped'
  /** Jev 直接投递的置信度阈值（0.5–1，缺省 0.8）；低于它回落给 triage 会话 */
  jevConfidence?: number
  /** 项目归档压缩包目录（D-69，绝对路径）；缺省 = `<数据目录>/archives/` */
  archiveDir?: string
  /** 成本统计价目覆盖（TK-72）：模型 id → 每百万 token 美元单价；覆盖内置价目表 */
  costPrices?: Record<string, ModelPrice>
  /** 提示词落后的会话空闲时自动重启（默认 true）；关闭后保留"需重启"提示与手动重启入口 */
  autoRestartStaleSessions?: boolean
  /** 全局模型 Profile（TK-278）：profile 名 → 6 个槽位各自的模型与可选 modelProvider */
  modelProfiles?: ModelProfiles
  /** 默认 Model Provider（TK-332）：Profile 槽位的 modelProvider 取 `@default` 时使用；缺省 claude-official */
  defaultModelProvider?: string
  /** 默认模型 Profile（TK-332）：项目的 modelProfile 取 `@default` 时使用；缺省 = 未设置。可以是智能 Profile（TK-333） */
  defaultModelProfile?: string
  /** 智能 Profile（TK-333）：名字 → 网关映射（网关 → 静态 Profile）；与 modelProfiles 共用命名空间 */
  smartProfiles?: SmartProfiles
  /** 后台会话是否跟随用户配置的状态栏（默认 false = 关闭：状态栏刷新会周期性拉起一串进程，而后台会话没人看；TK-83） */
  backgroundStatusLine?: boolean
  /** 左栏显示成员正在做什么（TK-540：Haiku 总结最近活动），默认 true */
  showActivity?: boolean
  /** 跨项目协调者（docs/requirements/coordinator.md），默认 false */
  coordinator?: boolean
  /** 由协调者安排资源：发放独占和互斥资源前先问它（resources.md §6.6）；coordinator 打开才有效，默认 false */
  coordinatorResources?: boolean
  /** 协调者用哪个模型槽位；缺省 worker-middle */
  coordinatorSlot?: ModelSlot
  /** Flagship 启动的会话中禁用的插件（`name@marketplace`）；缺省 = 默认列表（cc-plugin-you-should-know@builtin），空数组 = 不禁用；只写进会话 --settings，不改用户级配置（TK-143） */
  disabledSessionPlugins?: string[]
  /** 有未完成任务时阻止系统空闲休眠（默认 true）；TK-98 */
  preventIdleSleep?: boolean
  /** 主进程连续 3 分钟没有响应时自动留证并重启（TK-564），默认开启 */
  hangGuard?: boolean
  /** 被释放（暂停）的任务 notBefore 距现在超过多少小时就不计入"未完成"（默认 2）；TK-98 */
  sleepGuardNotBeforeHours?: number
  /** 新建项目 / 新增 worker 时的默认模型 */
  defaultModel?: string
  /** 用过的自定义模型（TK-217）：会话配置保存时自动记录非预设模型，模型下拉框在"自定义…"前直接列出；跨项目共享，最多 10 个，最近使用的在前 */
  recentCustomModels?: string[]
  /** 终端字号与行高（缺省用内置默认） */
  terminal?: { fontSize?: number; lineHeight?: number }
  /** 自定义 Model Provider；token 类变量只登记键名，值放加密密钥库 */
  modelProviders?: Record<string, CustomModelProvider>
  /**
   * 覆盖/追加注入每个会话 `--settings` env 的固定条目（默认来自登录 shell 的 PATH/LANG/代理）。
   * 只放非敏感值：ANTHROPIC_* / CLAUDE_*（属于 Model Provider）与名称含 TOKEN/SECRET/KEY/PASSWORD 的键会被拒绝。
   */
  sessionEnv?: Record<string, string>
}

export type SettingsPatch = { [K in keyof AppSettings]?: AppSettings[K] | null }

/** 阻止系统空闲休眠的状态（TK-98）：生效时左栏显示 ☕。 */
export interface SleepGuardInfo {
  /** 是否正在阻止空闲休眠 */
  active: boolean
  /** 未完成任务数（所有已加载项目） */
  count: number
  /** 是否使用电池供电：合盖仍会休眠，需接电源并外接显示器 */
  onBattery: boolean
}

/** app 当前运行位置（界面据此显示"非正式位置"警告与切换入口）。 */
export interface AppLocationInfo {
  /** 是否在正式位置（自更新只在此启用） */
  official: boolean
  /** 横幅文案；official 或 dev 模式时为空 */
  message?: string
  /** 已安装的正式版本路径；有则可切换 */
  installedPath?: string
}
