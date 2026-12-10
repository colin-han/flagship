import type { ProjectIcon } from './projectIcon'
import type { TopicSource } from './discussionRepo'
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
  /** Artifact 目录（TK-339 / D-64）：仓库内相对路径（如 docs/artifacts），以集成目录（检出主工作分支）中的文件为准；缺省 = 不启用 Artifact */
  artifactDir?: string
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

/**
 * needs-user 等待回答 / answered 已回答（用户回复后自动进入，待 agent 确认）/ discussing 讨论中 / settled 已定论（有结论）/
 * closed 已关闭（作废：不再讨论、没有结论，必须写原因；D-95，TK-469）
 */
export type DiscussionStatus = 'needs-user' | 'answered' | 'discussing' | 'settled' | 'closed'
export interface Discussion {
  id: string
  title: string
  status: DiscussionStatus
  createdBy: string
  subscribers: string[]
  linkedDocs: string[]
  /** 被 Pin（TK-91）：不进入已归档组，置顶显示；只能由用户通过界面修改 */
  pinned?: boolean
  /** 主题（原问题陈述）当前版本号（TK-131）：没有该字段 = v1（从未被修改）；每次 discussion_update_topic（或别名 discussion_edit_question）加 1，旧版本存入 history */
  questionVersion?: number
  /** 主题格式（D-73）：缺省 = md；html 时主题放在 `discussions/D-n/topic/`，`body` 的主题位置是自动生成的纯文本摘要 */
  topicFormat?: 'md' | 'html'
  /** 待回答的题数（D-73，读取时按讨论记录计算，不落盘）：未回答的提问评论里的题目总数 */
  pendingQuestions?: number
  /** 「确认」类标记（D-98）：一次性、一张表单问完、答完不再追问；缺省 = false。类别（文档 / 确认 / 讨论）由绑定文件与它派生；agent 再次提问或用户追加文字时自动变回 false */
  quick?: boolean
  /** 绑定的仓库文件（D-74）：相对仓库根目录；没有这个字段 = 不入库的普通讨论 */
  repoPath?: string
  /** 当前主题是未入库的草稿（D-74）：定论时由 app 写进文件并提交一次 */
  repoDraft?: boolean
  /** 草稿开始时文件的版本（git blob 哈希；带资源的 html 为文件夹内容的哈希）；文件当时不存在为空串。定论时用它判断文件有没有被别人改过 */
  repoBase?: string
  /** app 最近一次看到的文件版本（同上；文件不存在为空串） */
  repoSeen?: string
  /** 上次定论因文件被别人改过而失败时文件的版本：agent 合并后再次更新主题时，repoBase 改为它 */
  repoConflict?: string
  /** 当前主题版本的来源（D-74）：来自仓库某次提交 / agent 草稿 / 已入库 */
  topicSource?: TopicSource
  createdAt: string
  updatedAt: string
  body: string // 问题陈述 + "## 讨论记录" 及其下全部条目
}
export type TaskStatus =
  | 'todo'
  | 'in_progress'
  | 'review'
  | 'rejected'
  | 'blocked' // 挂起（TK-159）：等前置任务 / 待拍板的讨论 / 某件事；不派单、不可认领
  | 'merged'
  | 'released'
  | 'done'
  | 'cancelled'
/** 阶段（Roadmap，P-n）状态：planned 未来 / active 进行中（同一时间最多一个）/ done 已完成 / archived 已归档 */
export type PhaseStatus = 'planned' | 'active' | 'done' | 'archived'
export interface Phase {
  id: string
  title: string
  status: PhaseStatus
  /** 排序（小的在前） */
  order: number
  /** 目标日期（可选，YYYY-MM-DD） */
  targetDate?: string
  startedAt?: string
  doneAt?: string
  /** 完成后自动进入下一阶段（TK-233）：阶段任务全部结束时由 architect 核对退出标准，达标即切换，否则仍询问用户；缺省 false */
  autoAdvance?: boolean
  /** 完成检测已通知过用户的时间（ISO）：避免重复提示 */
  completionNotifiedAt?: string
  /** 阶段小结（markdown，阶段完成后由 architect 写） */
  summary?: string
  createdAt: string
  updatedAt: string
  /** 阶段目标与退出标准（markdown，文件正文） */
  goal: string
}
export type RejectionReason = 'conflict' | 'checks_failed' | 'other'
export interface Rejection {
  reason: RejectionReason
  at: string
  conflicts?: string[]
  note?: string
  /** 失败命令的输出尾部（reason=checks_failed） */
  checkOutput?: string
}
export type Priority = 'P0' | 'P1' | 'P2'
/** 任务留言（TK-130）。author 为 `user` 或会话名；replyTo 为被回复的留言序号（回复即视为该条已处理）。 */
export interface TaskComment {
  n: number
  /** ISO 时间 */
  at: string
  author: string
  body: string
  replyTo?: number
  /** 用户留言的投递状态文案，如"已送达 flagship-worker-2" / "待认领后送达" */
  delivery?: string
}

/** reviewer 正在合并（TK-434）或跑压力段（TK-438，kind=stress，taskIds = 覆盖的任务） */
export interface MergingInfo {
  kind?: 'merge' | 'stress'
  taskId?: string
  taskIds?: string[]
  minutes: number
}

export interface Task {
  id: string
  title: string
  status: TaskStatus
  priority: Priority
  createdBy: string
  assignee?: string
  /** 难度级别（D-40）：1 最难、5 最简单；存量任务读取时由 complexity / clarity 换算，都没填按 3 */
  level?: TaskLevel
  /** app 派单的时间（ISO）；worker 用 task_claim 确认后写 confirmedAt，2 分钟内没确认 / 没动静则收回 */
  dispatchedAt?: string
  confirmedAt?: string
  /** architect 自己执行（D-79，task_create selfAssign）：创建即 in_progress、负责人是 architect，不进派单；任务一旦被释放 / 挂起 / 收回（回到 todo）标记即清除，按普通任务处理 */
  selfAssigned?: boolean
  /** 上一位负责人与释放时间：被释放 / 收回的任务优先派回原负责人，等待 15 分钟（D-32） */
  lastAssignee?: string
  unassignedAt?: string
  branch?: string
  conflicts?: string[]
  /** 挂起（blocked）时等待的讨论与原因；前置任务沿用 dependsOn（TK-159） */
  blockedOn?: { discussions?: string[]; reason?: string; /** 已写过「已满足」进展记录的条件号（TK-283，防重复） */ noted?: string[] }
  /** 关联的讨论（D-95 B，TK-468）：D-n 列表；用户在这些讨论里的回复与定论结论由 app 自动记进进展并通知负责人。挂起等待的讨论（blockedOn.discussions）也算关联 */
  discussions?: string[]
  /** 曾进入过 review（提交过合并请求）：此后不能直接标为 done */
  reviewed?: boolean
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
  /** 已进入发布分支的时间（ISO；merged → released 时写入） */
  releasedAt?: string
  /** 留言（TK-130）：用户与负责人 / architect 等的对话，与进展记录分开；存在元数据里，不混进正文 */
  comments?: TaskComment[]
  /** 暂停（释放）原因：进行中的任务被退回 todo 时记录，恢复认领时清除（TK-88） */
  pausedReason?: string
  /** 所属阶段（Roadmap，P-n）：属于 planned 阶段的任务不派单、不可认领（P0 例外）；不指定 = "随时"通道，照常调度 */
  phase?: string
  /** 任务进入 merged / done 时的 active 阶段（只用于阶段小结统计，不影响调度） */
  doneDuringPhase?: string
  /** 依赖的任务号（TK-127）：全部 merged / released / done 才算满足；有依赖的任务只能由 task-manager 派给指定执行者后认领 */
  dependsOn?: string[]
  /** 暂停任务的最早调度时间（ISO）：在此之前调度不派 */
  notBefore?: string
  /** 执行时段（TK-103）：只在每天这个时间窗口内派单与执行，窗口结束时 app 通知负责人暂停 */
  schedule?: TaskSchedule
  /** 需要压力段（D-89 / TK-438）：只有 architect / task-manager 能设；合并后进入「待跑压力段」 */
  stressCheck?: boolean
  /** 待跑压力段（TK-438）：标记了 stressCheck 的任务合并后由 app 写入，压力段补跑（通过或失败）后清除 */
  stressPending?: StressPendingInfo
  /** 压力段修复任务（TK-438）：压力段失败时 app 自动建；未完成期间这些用例算「已知失败」，且禁止发布 / 阶段完成 */
  stressFix?: StressFixInfo
  /** 资源声明（TK-492，docs/requirements/resources.md）：不写 = 本机计算资源的共享访问；改成独占需要用户批准 */
  resources?: import('./resources').TaskResourceClaim[]
  createdAt: string
  updatedAt: string
  body: string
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
/** 任务执行时段：window 为 `HH:MM-HH:MM`（可跨午夜）；tz 为 IANA 时区名，缺省本机 */
export interface TaskSchedule {
  window: string
  tz?: string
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
  /** 来自手机远程的指令（TK-267）：执行结果的审计记录 */
  | 'remote_command'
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
  /** agent 操控（TK-356）：写入类请求卡片（ref = C-n），状态随请求实时变化 */
  | 'agent_request'
  /** agent 操控（TK-356）：请求的结果（允许并执行 / 拒绝 / 作废 / 失败） */
  | 'agent_result'
  /** 资源锁（TK-492）：app 中断了会话的当前一轮（等同按 Esc，不结束进程），ref = 会话名 */
  | 'session_interrupted'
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
  /** user_input 事件：用户用 @ 指名的会话名（app 解析，triage 原样转发给它们） */
  mentions?: string[]
  /** @ 的是 Monitor / scheduler 的配置对象（TK-149）：消息改交 architect 调整它们，不发给 Monitor 会话 */
  configTargets?: ConfigTarget[]
  /** user_input 事件：@ 选中的目标对象（D-n / TK-n / P-n，TK-230）：讨论 / 任务直接投递（不经 triage），阶段交 architect */
  targetRef?: string
  /** input_moved 事件：被移走的那条 user_input 移到了哪个项目（项目名） */
  movedTo?: string
  /** misroute 事件：收件人把用户输入转交给别的会话（TK-300），供 health-monitor 统计分诊盲区 */
  misroute?: Misroute
  /** user_input 事件：这条消息是从哪个项目（项目名）移来的（TK-137） */
  movedFrom?: string
  /** user_input 事件：这条输入是对哪条消息的回复（TK-147） */
  replyTo?: ReplyTo
  /** user_input 事件：随消息发送的图片附件 */
  attachments?: Attachment[]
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
  cpu: number
  startedAt: number
}
/** 系统过载（TK-75）：1 分钟 load average 持续高于 CPU 核数 × 倍数；附 CPU 占用最高的进程。 */
/** 主进程创建子进程的统计（TK-81）：自 since 起按来源标签的次数 */
export interface ExecStatsView {
  since: number
  elapsedMs: number
  total: number
  bySource: Array<{ source: string; count: number }>
}

export interface SystemLoadInfo {
  load: number
  cores: number
  /** 已持续过载的分钟数 */
  minutes: number
  top: Array<{ pid: number; cpu: number; summary: string }>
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
  /** reviewer 的集成目录正在合并（存在 MERGE_HEAD）：任务号与已进行的分钟数；中性信息，不报错 */
  merging?: MergingInfo
  /** 会话下运行时间超过阈值的命令（巡检）：左栏显示 ⏱，可终止 */
  longRunning?: LongRunningCmd[]
  /** 疑似卡住：busy 很久且终端长时间没有输出（巡检判定），值为已无输出的分钟数；显示为错误状态，不触发自动重启 */
  stuckMinutes?: number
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
  /** 巡检（watchdog）发现的异常原因：卡住 / 意外离线 / 集成目录不干净 / MCP 异常；问题消失后清除 */
  alert?: string
  /** 任务一致性提示（TK-49 / TK-100：同时进行多个任务、分支已合入但仍在 review 等）：只是橙色 ⚠ 提示，不是会话异常——不改变状态、不影响忙闲 / 闲置判定；每轮巡检重新计算，条件解除即清除 */
  taskAlert?: string
  /** 当前 context 占用（token 数）、该会话的 context 上限与数据时间（ISO）；读不到 transcript 时为空 */
  contextTokens?: number
  contextLimit?: number
  /** 上限的来源：settings 覆盖 / 官方模型默认 1M / 第三方 [1m] 后缀 / 默认值 */
  contextLimitSource?: 'override' | 'official' | 'extended-suffix' | 'default' | 'config'
  /** 配置了会话 contextLimit 时，该会话模型本身的窗口（左栏提示「上限 400k（配置）/ 模型窗口 1M」） */
  contextModelWindow?: number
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
  /** reviewer 的集成目录持续多少分钟不干净才告警 */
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
  /** 只改前端（src/renderer/**）的新版本走热更新：只构建 renderer、各窗口刷新，不打包不重启（默认 true；D-24 / TK-181） */
  hotUpdate?: boolean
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
  /** 主入口显示方式（D-99，全局）：timeline = 按时间线（缺省）；grouped = 对话分组（回应紧跟在对应输入下，有新回应时整组移到底部） */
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
  /** Flagship 启动的会话中禁用的插件（`name@marketplace`）；缺省 = 默认列表（cc-plugin-you-should-know@builtin），空数组 = 不禁用；只写进会话 --settings，不改用户级配置（TK-143） */
  disabledSessionPlugins?: string[]
  /** 有未完成任务时阻止系统空闲休眠（默认 true）；TK-98 */
  preventIdleSleep?: boolean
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
