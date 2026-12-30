import { needsConfirm } from '@flagship/board-core'
import type { ResearchStartInput } from '../research/researchService'
import { freeBranchName } from '../git/branchName'
import { mainClaimText, mainTag, mainTaskLines } from './mainTaskText'
import { relatedText } from './relatedMessages'
import type { ArchitectWaits } from '../project/architectWait'
import { activeSessionConfigs, activeSessionNames, retiredRoles, switchOn } from '../../shared/roleSwitches'
import { QUICK_LIMIT_TEXT, type QuickChangeService } from '../review/quickChangeService'
import { guideIndex, readGuide } from '../project/guides'
import { promptVarsFor } from '../project/prompts'
import { registerAgentTools } from './agentTools'
import type { AgentControlService } from '../agentControl/agentControlService'
import type { AgentWriteDeps } from '../controller/agentControlOps'
import { registerFlagshipReadTools, type FlagshipReadSource } from './flagshipReadTools'
import type { ReviewService } from '../review/reviewService'
import type { RepoDocService, TopicInput } from '../discussionRepo/repoDocService'
import { annotateQuestionComments, assertCanSettle, commentsText, dependencyLabel, DISCUSSION_KIND_LABEL, discussionKindOf, linkedDiscussionIds, PHASE_STATUS_LABEL, phaseProgress, phaseSummaryStats, phaseSummaryText, REVIEW_STATUS_LABEL, tasksLinkedTo, unhandledUserComments, waitingFor, waitingStatus } from '@flagship/board-core'
import { splitDiscussionBody } from '@flagship/board-core'
import { repoBindingState, repoStateText } from '../../shared/discussionRepo'
import { buildMisrouteEvent, handoffFeedback, handoffMessage } from '../../shared/misroute'
import { attachmentSection } from '../../shared/attachments'
import { parseRoute } from '../../shared/routing'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { claimCommentHint, deliveredTo, unhandledCommentsError } from '../../shared/comments'
import { isMonitor, isWorker } from '../../shared/roles'
import { labelOfSessionName, resolveSession, sessionLabel } from '../../shared/workerIdentity'
import { agentListText, buildAgentEntries } from '../project/agents'
import { workerListText } from '../project/dispatch'
import { DEFAULT_LEVEL, DEFAULT_RUN_MODE, levelText, modeRangesText, RUN_MODE_LABEL, RUN_MODES, tiersFor, workerTier, type RunMode, type TaskLevel } from '../../shared/dispatchRules'
import { customProfiles } from '../session/modelProvider'
import { renderReplyBody, splitQuestionBody } from './question'
import { attachImages } from './images'
import { resolveRejectionReason, truncateCheckOutput } from '../../shared/rejection'
import { describeReport, type RestartReport } from '../../shared/restartPlan'
import type { Discussion, Phase, ProjectConfig, Rejection, Task, TaskStatus } from '../../shared/types'
import { MODEL_SLOTS, type ModelProfiles, type ModelSlot, type ModelSlotSpec } from '../../shared/modelProfiles'
import { type BoardStore, slugify, waitingText } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import type { SessionManager } from '../session/sessionManager'
import { type MemoryStore, MemoryConflictError } from '../store/memoryStore'
import { formatInTz } from '../scheduler/cron'
import type { SchedulerService } from '../scheduler/schedulerService'
import type { MonitorService } from '../monitor/monitorService'
import { splitSchedulerBody } from '../../shared/scheduler'
import { registerCrossProjectTools, type CrossProjectApi } from './crossProjectTools'
import { assertMutexExists, conditionReminder, conditionWaitOf, mutexWaitOf, registerResourceTools, type ResourceApi } from './resourceTools'
import { exclusiveClaim, LOCAL_COMPUTE, type TaskResourceClaim } from '../../shared/resources'
import { isMutexId } from '../../shared/mutexResources'
import { isConditionId } from '../../shared/conditionResources'
import type { Scheduler } from '../../shared/types'
import { DEFER_REASON_LABEL, staleLandingText, type DeferReason, type PendingLanding } from '../project/mergeNotice'
import type { LandingResult } from '../git/reviewLanding'
import { recordMerged, withWaiver } from '../project/mergeRecord'
import type { SubRepoService } from '../project/subRepoService'
import { SUB_REPO_STATE_LABEL } from '../../shared/subRepos'
import type { StressService } from '../project/stressRuns'
import { stressGate, stressGateText } from '../../shared/stress'
import { discussionConclusion } from '../project/discussionTaskSync'
import type { ArchivePlanItem } from '../../shared/archiveRequest'

export interface ToolContext {
  project: ProjectConfig
  /** 讨论入库（D-74）：讨论绑定仓库文件；缺省时绑定相关的参数 / 工具报不支持 */
  repoDocs?: RepoDocService
  /** 审查讨论（D-122）；缺省时 review_comment_reply 不可用、discussion_get 不带改动内容 */
  reviews?: ReviewService
  /** 调研助手（docs/requirements/readonly-agents.md）；只有 architect 且项目打开了开关时才注册相应工具 */
  research?: { start: (i: ResearchStartInput) => Promise<string>; get: (id: string) => Promise<string>; cancel: (id: string) => Promise<string> }
  /** 小改动直改（D-122） */
  quick?: QuickChangeService
  /** agent 操控（TK-356）：写入类请求的确认框架；缺省时 flagship_* 写入工具不可用 */
  agentControl?: AgentControlService
  /** flagship_session_update 的读写依赖 */
  agentWrite?: AgentWriteDeps
  /** flagship_* 只读工具的数据源（TK-357 / D-67）；缺省时这些工具报不支持 */
  flagshipRead?: FlagshipReadSource
  session: string
  /** role → 会话名 */
  sessionNames: Record<string, string>
  board: BoardStore
  events: EventLog
  sessions: SessionManager
  /** 各角色的专属 memory */
  memory: MemoryStore
  /** memory 被修改后回调（main 据此重写该角色的提示词文件，让重启后的会话读到最新内容） */
  onMemoryChanged?: (role: string) => void
  /** merge_result merged=true 时读取主工作分支当前提交（失败 / 缺省返回 undefined，之后由 app 回填） */
  resolveMergeCommit?: () => Promise<string | undefined>
  /** 自动重启落后会话是否开启（缺省 true）：开启时待重启的 worker 不算闲置、不派新任务（TK-107） */
  autoRestartStale?: () => boolean
  /** 当前运行模式（TK-365，缺省 default）：决定各档位 worker 可接的级别 */
  runMode?: () => RunMode
  /** 计划任务（scheduler）存储与引擎 */
  schedulers: SchedulerService
  /** monitor（监视型会话）服务 */
  monitors: MonitorService
  /** 计划任务立即运行生成了新任务后回调（main 据此马上检查派单） */
  onSchedulerFired?: () => void
  /** 批量重启会话（main 提供：串行、调用者排最后、写事件）；缺省时 session_restart 不可用 */
  restartSessions?: (opts: { roles: string[]; onlyIdle?: boolean; callerRole?: string; fresh?: boolean }) => Promise<RestartReport>
  /** 唤醒休眠会话并等到它们可接收消息（main 提供）；返回每个会话的结果说明 */
  wakeSessions?: (roles: string[], waitMs?: number) => Promise<string>
  /** 临时禁用 / 启用 worker（TK-215；main 提供：落配置、停会话、写事件），返回结果说明 */
  setWorkerDisabled?: (role: string, input: { disabled: boolean; until?: string; reason?: string }) => Promise<string>
  /** 其他已打开项目的概况（仅 triage 的 project_peers 用） */
  projectPeers?: () => Array<{ slug: string; name: string; goal: string }>
  /** 资源与独占锁（TK-492）：已绑定调用者项目的接口；缺省时 resource_* 不可用、task_update 不能改资源声明 */
  resources?: ResourceApi
  /** 跨项目沟通（D-68 / TK-361）：已绑定调用者项目的服务；缺省时 project_ask 等不可用 */
  crossProject?: CrossProjectApi
  /** 把用户输入移到另一个已打开项目（TK-138，仅 triage 的 input_move 用；复用 TK-137 的移动逻辑） */
  moveInput?: (inputSeq: number, targetSlug: string) => Promise<string>
  /** 把转交的用户消息投递给目标会话（TK-300 input_handoff；main：休眠则唤醒，忙碌时排队，写 PTY） */
  deliverToSession?: (role: string, key: string, text: string) => void
  /** 向 triage 注入一条 app 反馈（TK-300：转交纠错经验；走 triage 的待投递队列） */
  notifyTriage?: (text: string) => void
  /** reviewer 暂缓合并（TK-422）：app 记下原因，条件解除后唤醒并通知 reviewer。返回引导文字 = 新流程（reviewer 在自己的 worktree 合并，TK-46）不需要暂缓——文字直接作为工具结果返回给 reviewer，不记录暂缓；undefined = 已按旧流程记录。缺省时 merge_defer 不可用 */
  deferMerge?: (taskId: string, reason: DeferReason, detail?: string) => string | undefined
  /** 归档前沟通（§11）：architect 提交归档请求 AR-n 的最终清单；缺省时 archive_plan_set 不可用 */
  submitArchivePlan?: (requestId: string, include: ArchivePlanItem[], cleanup: ArchivePlanItem[]) => Promise<string>
  /** 由 app 把主工作分支快进到 reviewer 验证过的提交（TK-514）；被锁 / 主工作目录挡住时 app 记为暂缓、解除后自动完成。缺省时 merge_result 不接受 commit */
  landMerge?: (taskId: string, landing: PendingLanding) => Promise<LandingResult>
  /** 压力段（D-89 / TK-438）：待跑清单、补跑记录与修复任务；缺省时 stress_run 不可用、阶段不受压力段门槛限制 */
  stress?: Pick<StressService, 'start' | 'finish' | 'status'>
  /** 负责人带原因挂起任务时通知 architect 并跟踪到处理为止（TK-563） */
  architectWaits?: Pick<ArchitectWaits, 'raise' | 'handled'>
  /** 合并 / 标记完成前的把关（本机看板 D-10 / TK-62）：任务关联着开着的讨论时，负责人必须先在其中一条里回复过，否则抛错（信息里写明怎么做）。缺省时不把关 */
  discussionGate?: (taskId: string, action: 'merge_request' | 'task_update') => Promise<void>
  /** 子仓库（docs/requirements/multi-repo.md）：请求合并时记录改动，登记「已合并」前核对；缺省时只看主仓库 */
  subRepos?: Pick<SubRepoService, 'collect' | 'gate' | 'view'>
  /** 任意仓库（根仓库 + 嵌套子仓库）里是否已有该本地分支（TK-202：分支撞名检测；缺省视为都不存在） */
  branchExists?: (branch: string) => Promise<boolean>
  /** 项目附件目录（TK-225：images 附图复制到这里）；缺省不支持附图 */
  attachmentsDir?: string
  /** 当前项目 slug（跨项目沟通工具用） */
  currentSlug?: string
  /** 全局模型 Profile 与本项目的引用（TK-278）；缺省时相关工具不可用 */
  modelProfiles?: () => { profiles: ModelProfiles; projectProfile: string | undefined }
  /** 新建 / 覆盖一个模型 Profile（main：经 updateSettings 落盘并让运行中会话标记重启） */
  setModelProfile?: (name: string, slots: Record<ModelSlot, ModelSlotSpec>) => Promise<string>
  /** 删除模型 Profile（main：清除项目引用并落盘） */
  deleteModelProfile?: (name: string) => Promise<string>
  /** 设置本项目引用的模型 Profile（null = 不使用） */
  setProjectModelProfile?: (name: string | null) => Promise<string>
  /** 设置会话绑定的 Profile 槽位（null = 写死模型） */
  setSessionSlot?: (role: string, slot: ModelSlot | null) => Promise<string>
  /** 修改 worker / architect 的显示名（D-56；main：校验唯一、落配置、写事件、刷新提示词） */
  renameWorker?: (role: string, displayName: string) => Promise<string>
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] })

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 统一错误出口：业务错误（含非法状态迁移）以 isError 工具结果返回，而不是 HTTP 错误。 */
async function guarded(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return text(await fn())
  } catch (e) {
    return { content: [{ type: 'text', text: errMsg(e) }], isError: true }
  }
}

/** 任务难度级别（D-40）：1 最难、5 最简单。 */
const levelInput = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)])
/** 选级说明（工具描述共用）。 */
const LEVEL_BASE = 'level 1–5（1 最难）：1=跨模块、需要设计、有不确定性；2=中等改动且需要判断；3=中等改动、做法明确；4=小改动但需要判断；5=小改动、做法明确'
/** 三种运行模式的级别对照（TK-365）：「默认：H 1–2 级、M 2–4 级、L 4–5 级；贫穷：…；效率：…」。 */
const MODE_TABLE = RUN_MODES.map((m) => `${RUN_MODE_LABEL[m]}：${modeRangesText(m)}`).join('；')
/** 工具描述用（注册时模式未知）：列出三种运行模式的对照，当前模式见 worker_list。 */
const LEVEL_GUIDE = `${LEVEL_BASE}。哪个档位的 worker 能做哪个级别取决于运行模式（${MODE_TABLE}），当前模式见 worker_list`
/** 报错 / 回显用：带上当前运行模式的实际范围。 */
const levelGuideFor = (mode: RunMode): string => `${LEVEL_BASE}。当前运行模式「${RUN_MODE_LABEL[mode]}」：${modeRangesText(mode)}`
/** D-40 已废弃的参数：声明出来只为传了时报错（否则会被静默忽略）。 */
const legacyLevelInputs = {
  complexity: z.unknown().optional().describe('已废弃（D-40）：改用 level'),
  clarity: z.unknown().optional().describe('已废弃（D-40）：改用 level'),
  expedite: z.unknown().optional().describe('已废弃（D-40）：用户在等的任务直接定为 P0')
}
/** 能接该级别的档位（「H / M」）。 */
function levelTiersText(level: TaskLevel | undefined, mode: RunMode = DEFAULT_RUN_MODE): string {
  return tiersFor(level ?? DEFAULT_LEVEL, mode).join(' / ')
}
/** 传了 D-40 废弃的 complexity / clarity / expedite 就报错，提示改用 level / P0。 */
function rejectLegacyLevel(args: { complexity?: unknown; clarity?: unknown; expedite?: unknown }): void {
  const used = (['complexity', 'clarity', 'expedite'] as const).filter((k) => args[k] !== undefined)
  if (used.length === 0) return
  throw new Error(`参数 ${used.join(' / ')} 已废弃（D-40）：难度改用 level（1–5，1 最难）${used.includes('expedite') ? '；用户在等的任务直接把优先级定为 P0' : ''}`)
}

/** 回应的是哪条用户输入（处理带 `[input #n]` 的消息时传 n；主入口时间线据此显示处理状态，D-96 M3） */
const inputSeqParam = z.number().int().positive().optional().describe('回应的用户消息编号：处理带 [input #n] 的消息（主入口、讨论回复、任务留言都带）时传 n')
/** 接着上一条说（TK-609）：和 inputSeq 配套 */
const followUpParam = z.boolean().optional().describe('主入口这条消息接着上一条说（追问、补充、更正）传 true，false 撤销；须同时传 inputSeq')
function assertFollowUp(inputSeq: number | undefined, followUp: boolean | undefined): void {
  if (followUp !== undefined && inputSeq === undefined) throw new Error('followUp 要和 inputSeq 一起传：说明是哪条用户消息接着上一条说')
}
const discussionStatus = z.enum(['needs-user', 'answered', 'discussing', 'settled', 'closed'])
/** 结构化题目（TK-223）：与 shared/discussionForm 的 FormQuestion 一致，细节校验（选项数、建议下标）在 validateQuestions 里。 */
const formQuestions = z.array(
  z.object({
    id: z.string().describe('题号，如 q1，同一表单内唯一'),
    prompt: z.string().describe('题干'),
    type: z.enum(['single', 'multi', 'text']).describe('single 单选 / multi 多选 / text 文本'),
    options: z.array(z.string()).optional().describe('single / multi 必填，至少 2 项'),
    recommended: z.array(z.number().int()).optional().describe('建议答案的下标（从 0 起），界面标“建议”并预选'),
    allowOther: z.boolean().optional().describe('是否附“其他”自由输入，默认 true'),
    optional: z.boolean().optional().describe('选填：可以不答的问题标 true，没作答也能提交；默认 false = 必答')
  })
)
/** 附图（TK-225）：本机图片的绝对路径，服务端校验后复制进项目附件目录，并在正文末尾追加 markdown 图片 */
const imagesInput = z.array(z.string().min(1)).max(20).optional().describe('附图：本机图片绝对路径（png / jpg / gif / webp / svg，≤10MB），服务端复制进项目附件目录并在正文末尾追加 ![图 n](attachments/…)')
const DISCUSSIONS_HELP =
  'discussions（可选，D-95）：关联的讨论 D-n 列表（必须存在；task_update 时整体替换，空数组清除，修改自动记进展）——建任务时关联它的来源讨论；用户之后在关联讨论里的回复、讨论定论的结论由 app 自动记进本任务进展并通知负责人，不必手抄；挂起等待的讨论（waitFor.discussions）自动算作关联'
const discussionsInput = z.array(z.string()).optional().describe('关联的讨论 D-n 列表；task_update 时整体替换，空数组清除')
const QUICK_HELP = '标记为「确认」类（D-98）：一次性、独立、一张表单问完、答完不再追问；定论后立即归档。拿不准不要标；绑定文件的讨论恒为「文档」。之后你再发带问题的提问评论、或用户在答复之外追加文字，会自动升级为普通讨论'
const QUESTIONS_HELP = '结构化选择题（界面渲染成可点选的表单；默认全部题必答，可以不答的问题标 optional: true）。有选择题时用它，不要只写“回复编号”'
const taskStatus = z.enum([
  'todo',
  'in_progress',
  'review',
  'rejected',
  'blocked',
  'merged',
  'released',
  'done',
  'cancelled'
])
/** task_update 可设置的状态：released 只能由 app 根据 git 事实触发。 */
const updatableStatus = taskStatus.exclude(['released'])

/** 旧调用方（旧提示词 / 计划任务模板 / 习惯）仍传 worker 时追加的废弃提示（D-32）。 */
export const WORKER_DEPRECATED_NOTICE = '\n指定执行者已废弃（D-32），已忽略 worker 参数；派单由 app 按任务级别和 worker 档位完成'

const MAIN_TASK_HELP = '父任务与子任务（仅 architect / task-manager）：传 tentative 建父任务，再用 parent="TK-n" 建它的子任务（只有一层，子任务之间用 dependsOn 排先后）；子任务合入父任务自己的分支，全部完成并验收后才一次合回主工作分支；外面的任务只能依赖父任务'

const ACK_HELP = 'true = 只是先回一句（说明接下来要做什么），还没给结果；给结果时不传'

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const mode = (): RunMode => ctx.runMode?.() ?? DEFAULT_RUN_MODE
  const { board, events, session } = ctx
  /** 登记「已合并」前核对子仓库；没合入的抛错并写明是哪个。 */
  const assertSubReposMerged = async (t: Task, waiver?: string): Promise<void> => {
    const missing = await ctx.subRepos?.gate(t, waiver !== undefined ? { waiver } : {})
    if (missing !== undefined) throw new Error(missing)
  }
  /** 放行理由：只有 reviewer 能写，不能为空；与子仓库无关的任务不接受。 */
  const checkedWaiver = (t: Task, merged: boolean, raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined
    if (!merged) throw new Error('subRepoWaiver 只在 merged=true 时使用')
    if (callerRole() !== 'reviewer') throw new Error('只有 reviewer 可以放行子仓库的核对')
    if (raw.trim() === '') throw new Error('subRepoWaiver 必须写明放行的理由')
    if (!ctx.project.subRepos?.length && !t.subRepoChanges?.length) throw new Error('本项目没有登记子仓库，不需要 subRepoWaiver')
    return raw.trim()
  }
  const subRepoLines = async (t: Task): Promise<string> => {
    const list = (await ctx.subRepos?.view(t)) ?? []
    return ['子仓库改动：', ...list.map((c) => `- \`${c.path}\`：提交 ${c.commit.slice(0, 7)} → 工作分支 \`${c.branch}\`（${SUB_REPO_STATE_LABEL[c.state]}${c.detail ? `：${c.detail}` : ''}）`), ...(t.subRepoWaiver !== undefined ? [`放行理由：${t.subRepoWaiver}`] : [])].join('\n')
  }
  registerAgentTools(server, ctx)
  registerFlagshipReadTools(server, ctx)

  /** 接着上一条说的标记（TK-609）；返回接在工具结果后面的说明 */
  const markFollowUp = (inputSeq: number | undefined, followUp: boolean | undefined): string =>
    followUp === undefined || inputSeq === undefined ? '' : `。${events.setFollowUp(inputSeq, followUp ? 'on' : 'off')}`

  server.registerTool(
    'project_info',
    { description: '项目目标、主分支、各角色会话名（实时）与需求文档目录' },
    () =>
      guarded(async () => {
        const agents = agentListText(buildAgentEntries(ctx.project, ctx.sessionNames, ctx.sessions.list(), await board.listTasks(), ctx.autoRestartStale?.() ?? true))
        return [
          `# ${ctx.project.name}`,
          `目标：${ctx.project.goal}`,
          `主分支：${ctx.project.mainBranch}`,
          `你的会话：${session}`,
          `会话（实时，与 agent_list 同源）：\n${agents}`,
          '需求文档：docs/requirements/'
        ].join('\n\n')
      })
  )

  const resourcesInput = z.array(z.object({ resource: z.string(), mode: z.enum(['shared', 'exclusive']).optional() }).strict()).max(4).optional()
  const scheduleInput = z.object({ window: z.string(), tz: z.string().optional() })
  /** 每天时段（TK-103）只有 task-manager 与 architect 能设置 / 清除。 */
  const assertScheduleSetter = (): void => {
    const me = callerRole()
    if (me !== 'task-manager' && me !== 'architect') throw new Error('只有 task-manager 与 architect 可以设置或清除任务的每天时段')
  }

  /** 打开「消息直达 Architect」（TK-555）：triage / task-manager 停用，它们的工具权限由 architect 接手 */
  const direct = switchOn(ctx.project, 'directToArchitect')
  /** 能调用 session_restart 的角色：重启会影响其他会话，只开放给 task-manager 与 triage（停用后为 architect）。 */
  const RESTART_CALLERS: readonly string[] = direct ? ['task-manager', 'triage', 'architect'] : ['task-manager', 'triage']
  const RESTART_CALLERS_TEXT = direct ? '只有 architect 可以调用' : '只有 task-manager 与 triage 可以调用'
  const callerRole = (): string | undefined => Object.entries(ctx.sessionNames).find(([, name]) => name === session)?.[0]
  /** 会话参数解析（D-56）：W-n、显示名、角色名、会话名都认；返回内部角色名 */
  const resolveRole = (n: string): string => {
    const hit = resolveSession(n, ctx.project.sessions, ctx.sessionNames)
    if (!hit) {
      const avail = activeSessionConfigs(ctx.project).map((x) => (x.workerId !== undefined ? `${sessionLabel(x)}` : x.role)).join('、')
      throw new Error(`未知的会话：${n}（可用：${avail}；W-n、显示名、角色名、会话名均可）`)
    }
    if (retiredRoles(ctx.project).has(hit.role)) throw new Error(`会话 ${n} 已停用（项目打开了「消息直达 Architect」），请找 architect`)
    return hit.role
  }
  /** 会话名 → 对外标签 `W-n（显示名）`（任务负责人等存的是会话名，输出时映射） */
  const labelOf = (sessionName: string): string => labelOfSessionName(sessionName, ctx.project.sessions, ctx.sessionNames)

  server.registerTool(
    'session_restart',
    {
      description:
        `重启会话（提示词 / 配置更新后让会话读到新内容）。names 为会话数组（W-n、显示名、角色名或会话名均可），或 "all" 表示全部；onlyIdle=true 时跳过正在忙的会话。${RESTART_CALLERS_TEXT}；调用者自己最后重启（在本次调用返回之后）。执行前请先用 agent_list / worker_list 查看忙闲，有忙碌会话时向用户确认是全部重启还是只重启空闲的。fresh=true 以新会话重启（丢弃对话历史、不带 --resume，会话需靠 task_list / task_get 接续手上的活；仅在用户明确要求时使用）${direct ? '' : '；triage 无论是否 fresh 重启都是新会话'}`,
      inputSchema: { names: z.union([z.literal('all'), z.array(z.string()).min(1)]), onlyIdle: z.boolean().optional(), fresh: z.boolean().optional() }
    },
    ({ names, onlyIdle, fresh }) =>
      guarded(async () => {
        const me = callerRole()
        if (!me || !RESTART_CALLERS.includes(me)) throw new Error(`${RESTART_CALLERS_TEXT} session_restart`)
        if (!ctx.restartSessions) throw new Error('当前环境不支持批量重启')
        const roles = names === 'all' ? Object.keys(activeSessionNames(ctx.project, ctx.sessionNames)) : names.map(resolveRole)
        const report = await ctx.restartSessions({ roles: [...new Set(roles)], onlyIdle, callerRole: me, ...(fresh ? { fresh } : {}) })
        return describeReport(report)
      })
  )

  server.registerTool(
    'session_wake',
    {
      description:
        '唤醒休眠（dormant）的会话并等到它能接收消息。项目空闲时所有会话会自动休眠；SendMessage 给 agent_list 里状态为 dormant 的会话之前，必须先调用它（agent 之间的消息无法被 app 拦截，直接发给休眠会话会丢失）。names 为会话数组（W-n、显示名、角色名或会话名均可）；非休眠的会话直接返回。任何角色都可以调用',
      inputSchema: { names: z.array(z.string()).min(1) }
    },
    ({ names }) =>
      guarded(async () => {
        if (!ctx.wakeSessions) throw new Error('当前环境不支持唤醒会话')
        return ctx.wakeSessions([...new Set(names.map(resolveRole))])
      })
  )

  server.registerTool(
    'agent_list',
    {
      description:
        '实时列出项目全部会话（infra 与 worker）：architect / worker 显示为 W-n（显示名），其余为角色名；附 SendMessage 用的会话名、分组、职责一句话、状态（含需要登录 / 异常）、是否闲置。需要联系其他会话时先调用它查对方当前的会话名，不要凭记忆'
    },
    () => guarded(async () => agentListText(buildAgentEntries(ctx.project, ctx.sessionNames, ctx.sessions.list(), await board.listTasks(), ctx.autoRestartStale?.() ?? true)))
  )

  server.registerTool(
    'worker_list',
    { description: '实时列出项目中所有 worker：W-n（显示名）、SendMessage 用的会话名、模型、状态、取任务范围全文、名下未完成任务、是否闲置' },
    () =>
      guarded(async () => {
        const runtimes = ctx.sessions.list()
        const tasks = await board.listTasks()
        const workers = ctx.project.sessions.filter(isWorker).map((s) => {
          const name = ctx.sessionNames[s.role] ?? s.role
          const rt = runtimes.find((r) => r.name === name)
          return { name, ...(s.workerId !== undefined ? { label: sessionLabel(s) } : {}), model: rt?.model ?? s.model, status: rt?.status ?? ('offline' as const), tier: workerTier(s, customProfiles()[s.modelProvider]?.set), ...(s.disabled ? { disabled: s.disabled } : {}) }
        })
        return workerListText(workers, runtimes, tasks, ctx.autoRestartStale?.() ?? true, ctx.runMode?.())
      })
  )

  // ---- 模型 Profile（TK-278）----

  /** 配置类工具只开放给 architect 与 task-manager（改模型影响所有会话）。 */
  const configCaller = (): string => {
    const me = callerRole()
    if (!me || !['architect', 'task-manager'].includes(me)) throw new Error('只有 architect 与 task-manager 可以修改模型 Profile 配置')
    return me
  }

  const slotSpecSchema = z.object({ model: z.string().min(1).max(100), modelProvider: z.string().max(100).optional(), /** 旧参数名别名（TK-285，保留一个版本）：运行中的会话可能还拿着旧工具 schema */ envProfile: z.string().max(100).optional() }).strict()
  const slotsSchema = z.object(Object.fromEntries(MODEL_SLOTS.map((slot) => [slot, slotSpecSchema])) as Record<ModelSlot, typeof slotSpecSchema>)

  server.registerTool(
    'profile_list',
    { description: '列出全局模型 Profile（TK-278）：每个 Profile 的 6 个槽位（模型 + modelProvider）与本项目引用的 Profile。所有角色可读', inputSchema: {} },
    () =>
      guarded(async () => {
        if (!ctx.modelProfiles) throw new Error('当前环境不支持模型 Profile')
        const { profiles, projectProfile } = ctx.modelProfiles()
        const names = Object.keys(profiles)
        if (names.length === 0) return '还没有模型 Profile（设置页或 profile_set 可创建）'
        return [
          ...names.map((n) =>
            MODEL_SLOTS.map((slot) => {
              const spec = profiles[n][slot]
              return `${slot}=${spec.model}@${spec.modelProvider}`
            }).join('，')
          ).map((line, i) => `${names[i]}${names[i] === projectProfile ? '（本项目引用）' : ''}：${line}`),
          `本项目引用：${projectProfile ?? '（不使用）'}`
        ].join('\n')
      })
  )

  server.registerTool(
    'profile_set',
    {
      description:
        '新建或覆盖一个模型 Profile（TK-278；仅 architect 与 task-manager）：slots 的 6 个槽位（plan / triage / reviewer / worker-high / worker-middle / worker-low）各给 { model, modelProvider }（两者都必填）。model 为模型别名（opus / sonnet…）或完整 id；modelProvider 是该槽位使用的 Model Provider 名（官方订阅用 claude-official；绑定槽位的会话不再自选 provider）。保存后引用它的项目里绑定槽位的运行中会话会在当前任务完成后自动应用并重启',
      inputSchema: { name: z.string().min(1).max(100), slots: slotsSchema }
    },
    ({ name, slots }) =>
      guarded(async () => {
        configCaller()
        if (!ctx.setModelProfile) throw new Error('当前环境不支持模型 Profile')
        // 旧参数名 envProfile 已改名为 modelProvider（TK-285）：仍接受，新名优先，并在返回里提示
        let legacy = false
        const normalized = Object.fromEntries(
          MODEL_SLOTS.map((slot) => {
            const { envProfile, ...spec } = slots[slot]
            if (envProfile !== undefined) legacy = true
            const provider = spec.modelProvider ?? envProfile
            if (provider === undefined || provider.trim() === '') throw new Error(`槽位 ${slot} 缺少 modelProvider：每个槽位必须指定 Model Provider（绑定槽位的会话不再自选 provider；用 claude-official 表示官方订阅；@default 表示使用设置里的默认 Model Provider（TK-332））`)
            return [slot, { model: spec.model, modelProvider: provider }]
          })
        ) as Record<ModelSlot, ModelSlotSpec>
        const result = await ctx.setModelProfile(name.trim(), normalized)
        return legacy ? `${result}\n提示：envProfile 已改名为 modelProvider，旧参数名仅保留一个版本，请改用 modelProvider。` : result
      })
  )

  server.registerTool(
    'profile_delete',
    {
      description: '删除一个模型 Profile（TK-278；仅 architect 与 task-manager）：引用它的项目回退为不使用（时间线有提示），绑定槽位的会话回退到默认模型 + claude-official',
      inputSchema: { name: z.string().min(1).max(100) }
    },
    ({ name }) =>
      guarded(async () => {
        configCaller()
        if (!ctx.deleteModelProfile) throw new Error('当前环境不支持模型 Profile')
        return await ctx.deleteModelProfile(name.trim())
      })
  )

  server.registerTool(
    'project_profile_set',
    {
      description: '设置本项目引用的模型 Profile（TK-278；仅 architect 与 task-manager）：name 为 null 或空串 = 不使用（所有会话按各自配置运行）；name 为 @default = 使用设置里的默认 Profile（TK-332）',
      inputSchema: { name: z.string().max(100).nullable() }
    },
    ({ name }) =>
      guarded(async () => {
        configCaller()
        if (!ctx.setProjectModelProfile) throw new Error('当前环境不支持模型 Profile')
        return await ctx.setProjectModelProfile(name === null || name.trim() === '' ? null : name.trim())
      })
  )

  server.registerTool(
    'session_slot_set',
    {
      description:
        '设置会话绑定的模型 Profile 槽位（TK-278；仅 architect 与 task-manager）：role 为会话（W-n、显示名、角色名或会话名均可）；slot 取 plan / triage / reviewer / worker-high / worker-middle / worker-low，null = 写死模型（不跟随 Profile）。绑定 worker-* 槽位的 worker 档位由槽位直接决定（H/M/L）。运行中的会话在有效配置变化后于当前任务完成时自动应用并重启',
      inputSchema: { role: z.string().min(1), slot: z.enum(MODEL_SLOTS).nullable() }
    },
    ({ role, slot }) =>
      guarded(async () => {
        configCaller()
        if (!ctx.setSessionSlot) throw new Error('当前环境不支持模型 Profile')
        return await ctx.setSessionSlot(resolveRole(role), slot)
      })
  )

  server.registerTool(
    'worker_set_disabled',
    {
      description:
        '临时禁用 / 启用 worker（用户的明确指令，如"把 W-2 禁用到明早"；仅 architect 与 task-manager 可调用）：禁用后该 worker 立即不再接受派单，手上的任务做完（进入 review / 被释放 / 合并）后下线，期间不被自动拉起；until（ISO 时间，可选）到点自动恢复，缺省一直禁用到手动启用；reason 可选。disabled=false 启用：启动会话并重新参与派单。name 为 W-n、显示名、角色名或会话名',
      inputSchema: { name: z.string(), disabled: z.boolean(), until: z.string().optional(), reason: z.string().optional() }
    },
    ({ name, disabled, until, reason }) =>
      guarded(async () => {
        const me = callerRole()
        if (me !== 'architect' && me !== 'task-manager') throw new Error('只有 architect 与 task-manager 可以禁用 / 启用 worker')
        if (!ctx.setWorkerDisabled) throw new Error('当前环境不支持禁用 worker')
        return ctx.setWorkerDisabled(resolveRole(name), { disabled, ...(until !== undefined ? { until } : {}), ...(reason !== undefined ? { reason } : {}) })
      })
  )

  server.registerTool(
    'worker_rename',
    {
      description:
        '修改 worker（或 architect）的显示名（D-56；仅 architect 与 task-manager，执行用户的明确指令）：worker 为 W-n、当前显示名、角色名或会话名；displayName 可用中文和特殊字符，≤40 字符，不能含换行等控制字符，不能写成 W-n / M-n / S-n 形式，与项目内其他 worker / Monitor / 计划任务的显示名不重名（大小写不敏感）。编号 W-n 与会话名不变，运行中的会话不受影响',
      inputSchema: { worker: z.string().min(1), displayName: z.string() }
    },
    ({ worker, displayName }) =>
      guarded(async () => {
        const me = callerRole()
        if (me !== 'architect' && me !== 'task-manager') throw new Error('只有 architect 与 task-manager 可以修改显示名')
        if (!ctx.renameWorker) throw new Error('当前环境不支持修改显示名')
        const role = resolveRole(worker)
        const target = ctx.project.sessions.find((x) => x.role === role)
        if (target?.workerId === undefined) throw new Error(`${worker} 没有编号（只有 architect 与 worker 有显示名）`)
        return ctx.renameWorker(role, displayName.trim())
      })
  )

  server.registerTool(
    'session_hello',
    {
      description: '会话自报模型与环境变量状态（set/empty/unset，不含值）',
      inputSchema: {
        model: z.string(),
        env: z.record(z.string(), z.enum(['set', 'empty', 'unset']))
      }
    },
    ({ model, env }) =>
      guarded(async () => {
        const r = ctx.sessions.recordHello(session, { model, env })
        if (r.mismatches.length > 0) return `环境自检不一致：${r.mismatches.join(', ')}`
        if (r.missing.length > 0) {
          return `环境自检不完整：上报缺少 ${r.missing.join(', ')}。请补查这些变量（只输出 set / empty / unset，不要输出值），并按完整名单重新调用 session_hello（env 里每个变量都要上报）：${r.expected.join(', ')}`
        }
        return '环境自检通过'
      })
  )

  const repoDocs = (): RepoDocService => {
    if (!ctx.repoDocs) throw new Error('本项目不支持讨论绑定仓库文件')
    return ctx.repoDocs
  }
  /** 讨论的绑定状态一行（没有绑定返回空串）。 */
  const repoLine = (d: Discussion): string => {
    const st = repoBindingState(d)
    if (!st) return ''
    const flags = repoStateText(st)
    return `绑定文件：${st.path}${flags ? `（${flags}）` : '（主题跟随仓库文件）'}`
  }

  server.registerTool(
    'discussion_create',
    {
      description:
        '创建讨论（D-73）：body 是主题，只写核心内容（md，可用 ```mermaid 代码块画流程图 / 状态图；images 可附本机图片），不要夹带待回答的选择题；需要用户确认的选择题放进 questions，服务端会另起一条「提问评论」，不放进主题（有 questions 时按需要用户参与处理，needsUser 可传 true）。主题以后用 discussion_update_topic 更新，可改成 html。repoPath（D-74，可选）：主题本身是一份文档（需求、设计方案、调研报告、演示大纲与 slides）时绑定仓库里的一个文件——相对仓库根目录，只能是 md / html 文档（代码、配置等其他文件会被拒绝，改它们走直改或任务），不能含 .. 或以 . 开头的路径段，一份文件只能绑定一个讨论；文件已存在且 body 为空时主题直接显示文件内容，否则 body 是未入库的草稿，定论（settled）时由 app 写进文件并提交一次。',
      inputSchema: { title: z.string(), body: z.string(), needsUser: z.boolean(), questions: formQuestions.optional().describe(QUESTIONS_HELP), images: imagesInput, repoPath: z.string().optional().describe('绑定的仓库文件（相对仓库根目录；只能是 md / html 文档）；一次性的确认、排查类讨论不要绑定'), quick: z.boolean().optional().describe(QUICK_HELP), inputSeq: inputSeqParam, followUp: followUpParam }
    },
    ({ title, body, needsUser, questions, images, repoPath, quick, inputSeq, followUp }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        // 先校验路径（规则、是否已被别的讨论绑定），不合格就不建讨论
        if (repoPath !== undefined) await repoDocs().checkPath(repoPath)
        const split = splitQuestionBody(body, undefined, questions)
        const d = await board.createDiscussion({
          title,
          body: await attachImages(split.topic, images, ctx.attachmentsDir),
          needsUser: needsUser || split.questionEntry !== undefined,
          createdBy: session,
          // 绑定文件的讨论类别恒为「文档」，quick 不生效
          ...(quick && repoPath === undefined ? { quick: true } : {}),
          ...(inputSeq !== undefined ? { inputSeq } : {}),
          ...(split.questionEntry ? { questionEntry: split.questionEntry } : {})
        })
        const marked = markFollowUp(inputSeq, followUp)
        if (repoPath === undefined) return `已创建讨论 ${d.id}（${d.status}）${marked}`
        try {
          const r = await repoDocs().bind(d.id, repoPath, session)
          return `已创建讨论 ${d.id}（${r.discussion.status}）。${r.text}${marked}`
        } catch (e) {
          return `已创建讨论 ${d.id}（${d.status}），但绑定 ${repoPath} 失败：${e instanceof Error ? e.message : String(e)}。可稍后用 discussion_bind 重试${marked}`
        }
      })
  )

  const ackParam = z.boolean().optional().describe(ACK_HELP)

  server.registerTool(
    'discussion_reply',
    {
      description:
        '回复讨论，可同时修改状态。status="settled"（定论，D-95）前主题末尾必须已有非空的 `## 结论` 段（html 主题为 <h2>结论</h2>），没有则拒绝——先用 discussion_update_topic 写好结论再定论；定论后 app 把结论记进所有关联的未收尾任务并通知负责人。status="closed"（已关闭 / 作废）：议题过时、不再讨论、没有结论时用，body 必须写关闭原因（不能为空），不要硬标 settled；关闭不检查结论、不提交绑定文件的草稿（草稿留在本机）；等这个讨论的挂起任务不会自动解除（app 给它们追加备注并通知 architect 决定）；之后传别的 status 可重新打开，用户在已关闭的讨论里回复会自动重新打开（answered）。绑定了仓库文件的讨论（D-74）：status="settled" 且主题有未入库的草稿时，app 先把主题写进文件并提交到主工作分支（提交信息 docs(discussion): D-n <标题>），成功后才定论；文件在草稿期间被别人改过时不覆盖，返回错误、状态不变、回复也不写入——按错误里的步骤把两边合到一起后重新定论',
      inputSchema: { id: z.string(), body: z.string(), status: discussionStatus.optional(), questions: formQuestions.optional().describe(QUESTIONS_HELP), images: imagesInput, inputSeq: inputSeqParam, followUp: followUpParam, ack: ackParam }
    },
    ({ id, body, status, questions, images, inputSeq, followUp, ack }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        if (ack && status !== undefined) throw new Error('ack=true（只是先回一句）时不能同时改状态：给出结果时再改')
        const before = status === 'settled' ? await board.getDiscussion(id) : undefined
        if (before && before.status !== 'settled') assertCanSettle(before, await discussionConclusion(board, before))
        const d = await board.replyDiscussion(id, session, await attachImages(renderReplyBody(body, questions), images, ctx.attachmentsDir), status, { ...(inputSeq !== undefined ? { inputSeq } : {}), ...(ack ? { ack } : {}) })
        const committed = before?.repoDraft && d.repoPath && !d.repoDraft ? `；主题已写入 ${d.repoPath}${d.topicSource?.kind === 'committed' && d.topicSource.commit ? `（提交 ${d.topicSource.commit}）` : '（内容与文件相同，没有新提交）'}` : ''
        return `已回复讨论 ${d.id}（${d.status}）${committed}${markFollowUp(inputSeq, followUp)}`
      })
  )

  /** 更新主题：绑定了仓库文件的讨论走草稿（D-74），其余照旧。 */
  const updateTopic = async (id: string, input: TopicInput, reason: string): Promise<{ discussion: Discussion; draft: boolean; reopened: boolean }> =>
    ctx.repoDocs ? ctx.repoDocs.updateTopic(id, session, input, reason) : { discussion: await board.updateTopic(id, session, input, reason), draft: false, reopened: false }
  const topicUpdatedText = (r: { discussion: Discussion; draft: boolean; reopened: boolean }): string => {
    const d = r.discussion
    const st = repoBindingState(d)
    const draft = r.draft
      ? `。这是草稿，未入库：定论（discussion_reply(status="settled")）时由 app 写进 ${d.repoPath} 并提交一次${st?.fileChanged ? '；注意：仓库里的文件在草稿期间已有更新，定论前要把文件里的修改合进主题' : ''}${r.reopened ? '；讨论原来已定论，现在重新打开（discussing）' : ''}`
      : ''
    return `已更新讨论 ${d.id} 的主题（${d.topicFormat ?? 'md'}，v${d.questionVersion}），并自动追加了说明留言${draft}`
  }

  const topicEditor = (): void => {
    const me = ctx.project.sessions.find((s) => s.role === callerRole())
    if (!me || !(me.role === 'architect' || isWorker(me) || isMonitor(me))) throw new Error('只有 architect、worker 与 Monitor 可以修改讨论的主题')
  }

  server.registerTool(
    'discussion_update_topic',
    {
      description:
        '更新讨论的主题（D-73，第一条，`## 讨论记录` 之前的部分；原「问题陈述」）：主题要始终保持最新——用户回答了提问、方案或结论变化后，在同一轮里先更新主题再做别的事；讨论定论前主题必须已经是最终结论。reason 必填：说明改了什么、依据是什么；服务端在同一次写入里自动以你的名义追加一条留言「已更新主题（v<n>）：<reason>」，旧版本整个存为历史版本（html 版本连同整个 topic 目录）供用户查看；讨论记录里已有的留言不可修改。已定论（settled）的讨论也允许更新。格式：format=md（默认）传 content（主题全文）；format=html 传 files（完整的 topic 目录内容，整体替换旧目录，顶层必须有且只有一个主文件：index.html（流式布局，高度随内容）或 index.slide.html（固定 16:9）；每项 {path, content} 文本，或 {path, fromPath} 从本机复制一张图片；path 相对 topic 目录，不得是绝对路径、含 .. 或以 . 开头；单文件 ≤10MB，整个 topic ≤30MB）。md 与 html 可互相切换。不得改动主题的原意或删除用户写的内容，除非 reason 说明理由。绑定了仓库文件的讨论（D-74）：更新的内容只存本机，是「草稿，未入库」，定论时才由 app 写进文件并提交一次；格式必须与文件一致（.md → md，.html → html；html 的主文件仍叫 index.html / index.slide.html，入库时写成绑定的文件名，其余文件是资源，要求该文件独占一个文件夹）；已定论的讨论更新主题后会重新打开（discussing）；discardDraft=true 放弃草稿、回到仓库文件。仅 architect / worker / Monitor 可用',
      inputSchema: {
        id: z.string(),
        reason: z.string().describe('修改原因，非空'),
        content: z.string().optional().describe('format=md：新的主题全文（不含 `## 讨论记录` 及留言）'),
        format: z.enum(['md', 'html']).optional().describe('默认：传了 files 为 html，否则 md'),
        files: z
          .array(z.object({ path: z.string(), content: z.string().optional(), fromPath: z.string().optional() }))
          .optional()
          .describe('format=html：完整的 topic 目录内容，顶层必须有且只有一个主文件 index.html 或 index.slide.html'),
        discardDraft: z.boolean().optional().describe('绑定了仓库文件的讨论：true = 放弃未入库的草稿，主题回到仓库文件（此时不传 content / files）')
      }
    },
    ({ id, reason, content, format, files, discardDraft }) =>
      guarded(async () => {
        topicEditor()
        if (discardDraft) {
          if (content !== undefined || files !== undefined) throw new Error('discardDraft=true 时不要同时传 content / files')
          const d = await repoDocs().discardDraft(id, session)
          return `已放弃讨论 ${d.id} 的草稿，主题回到仓库文件 ${d.repoPath}（v${d.questionVersion ?? 1}）`
        }
        const fmt = format ?? (files !== undefined ? 'html' : 'md')
        let input: TopicInput
        if (fmt === 'html') {
          if (files === undefined) throw new Error('format=html 必须提供 files（含 index.html 或 index.slide.html）')
          if (content !== undefined) throw new Error('format=html 用 files 提供内容，不要同时传 content')
          input = { format: 'html', files }
        } else {
          if (content === undefined) throw new Error(`format=${fmt} 必须提供 content（主题全文）`)
          if (files !== undefined) throw new Error(`format=${fmt} 用 content 提供内容，不要同时传 files`)
          input = { format: fmt, content }
        }
        return topicUpdatedText(await updateTopic(id, input, reason))
      })
  )

  server.registerTool(
    'discussion_edit_question',
    {
      description: '【别名】等价于 discussion_update_topic(format=md)：修改讨论的主题（原问题陈述）。参数 question = 新的主题全文，reason 必填。新会话请直接用 discussion_update_topic',
      inputSchema: { id: z.string(), question: z.string().describe('新的主题全文（替换原主题，不含 `## 讨论记录` 及留言）'), reason: z.string().describe('修改原因，非空') }
    },
    ({ id, question, reason }) =>
      guarded(async () => {
        topicEditor()
        return topicUpdatedText(await updateTopic(id, { format: 'md', content: question }, reason))
      })
  )

  server.registerTool(
    'discussion_bind',
    {
      description:
        '把讨论绑定到仓库里的一个文件、改路径或解除绑定（D-74）。主题本身是一份文档（需求、设计方案、调研报告、演示大纲与 slides）的讨论才绑定；一次性的确认、排查不绑定。repoPath：相对仓库根目录，只能是 md / html 文档（*.slide.html 是固定 16:9 布局；代码、配置等其他文件会被拒绝，改它们走直改或任务，针对它们的讨论在正文里写文件路径），不能含 .. 或以 . 开头的路径段；一份文件只能绑定一个讨论。绑定时：文件存在且讨论还没有主题 → 主题直接显示文件内容；文件存在且讨论已有主题 → 现有主题成为草稿；文件不存在 → 现有主题成为草稿，定论时新建文件。已绑定的讨论再传别的路径 = 改路径：文件存在时 app 在主工作分支上 git mv 并立即提交（新路径已有文件则拒绝；带资源的 html 整个文件夹一起移动）。repoPath=null = 解除绑定：文件留在仓库，讨论保留当前主题、不再同步。仅 architect / worker / Monitor 可用',
      inputSchema: { id: z.string(), repoPath: z.string().nullable().describe('相对仓库根目录的文件路径（只能是 md / html 文档）；null = 解除绑定') }
    },
    ({ id, repoPath }) =>
      guarded(async () => {
        topicEditor()
        return (await repoDocs().bind(id, repoPath, session)).text
      })
  )

  server.registerTool(
    'discussion_get',
    {
      description:
        '读取讨论全文：主题（html 主题给自动摘要；旧的 text 主题给原文全文，只读）+ 讨论记录；每条提问评论标出已回答 / 未回答并附答案摘要；列出关联的任务（任务的 discussions 或挂起等待它，D-95）。审查讨论（D-122）另列合入分支、最新版本、检查结果、改动文件，以及每条按行意见（C-n）的状态和它在最新版里的位置。绑定了仓库文件的讨论（D-74）会标出绑定路径与状态（草稿，未入库 / 仓库里的文件已有更新 / 文件已不在）；没有草稿时主题就是文件的最新内容',
      inputSchema: { id: z.string() }
    },
    ({ id }) =>
      guarded(async () => {
        await ctx.repoDocs?.refresh(id)
        const d = await board.getDiscussion(id)
        const version = d.questionVersion ?? 1
        // 旧的 text 主题（D-151 起只读）：主题位置只有自动摘要，这里换成原文全文
        const text = d.topicFormat === 'text' ? await board.textTopic(d.id) : undefined
        const topic =
          d.topicFormat === 'html'
            ? `\n主题格式：html（v${version}，下面是自动摘要，完整页面在 discussions/${d.id}/topic/）`
            : d.topicFormat === 'text'
              ? `\n主题格式：text（v${version}，旧数据，只读）：原文${d.repoPath ? `（绑定过 ${d.repoPath}）` : ''}放在下面两条标记线之间${text === undefined ? '（原文读不到，只有自动摘要）' : ''}`
              : `\n主题版本：v${version}`
        const pending = d.pendingQuestions ? `\n待回答：${d.pendingQuestions} 题` : ''
        const st = repoBindingState(d)
        const hint = !st
          ? ''
          : st.fileChanged
            ? `\n（仓库里的 ${st.path} 在草稿期间已被修改：定论前请读取主工作目录里的最新文件，把修改合进主题）`
            : st.missing
              ? `\n（${st.path} 已不在仓库里，下面是 app 留存的最后一版；可用 discussion_bind 改路径或解除绑定）`
              : st.draft
                ? '\n（下面的主题是草稿，定论时由 app 写进文件并提交）'
                : ''
        const repo = st ? `\n${repoLine(d)}${hint}` : ''
        const linked = tasksLinkedTo(d.id, await board.listTasks())
        const linkedLine = linked.length > 0 ? `\n关联任务：${linked.map((t) => `${t.id} [${t.status}] ${t.title}${t.assignee ? `（${labelOf(t.assignee)}）` : ''}`).join('；')}` : ''
        // text 主题的原文里可能有像讨论记录条目的行：只对讨论记录区做提问标注
        const log = d.topicFormat === 'text' ? (splitDiscussionBody(d.body)?.log ?? `## 讨论记录\n${d.body}`) : d.body
        const full = text === undefined ? '' : `===== 文件原文开始 =====\n${text}\n===== 文件原文结束 =====\n\n`
        const review = d.review && ctx.reviews ? `\n\n${await ctx.reviews.summary(d.id)}` : ''
        return `# ${d.id} ${d.title}\n\n状态：${d.status}${d.review ? `（${REVIEW_STATUS_LABEL[d.status]}）` : ''} 类别：${DISCUSSION_KIND_LABEL[discussionKindOf(d)]} 发起：${d.createdBy}${topic}${repo}${pending}\n订阅：${d.subscribers.join(', ')}${linkedLine}${review}\n\n${full}${annotateQuestionComments(log)}${relatedText(ctx.events, d.id, labelOf)}`
      })
  )

  server.registerTool(
    'discussion_list',
    { description: '列出讨论（每条带类别：文档 / 确认 / 讨论 / 审查，D-98、D-122；找用户确认前先用它看有没有相关讨论）；bound=true 只列绑定了仓库文件的讨论（D-74，md / html 文档，输出带路径与草稿等状态）', inputSchema: { status: discussionStatus.optional(), bound: z.boolean().optional() } },
    ({ status, bound }) =>
      guarded(async () => {
        const list = (await board.listDiscussions(status)).filter((d) => !bound || d.repoPath)
        return list.length === 0
          ? bound
            ? '（没有绑定仓库文件的讨论）'
            : '（无讨论）'
          : list.map((d) => `- ${d.id} [${d.status}] [${DISCUSSION_KIND_LABEL[discussionKindOf(d)]}] ${d.title}${d.pendingQuestions ? `（待回答 ${d.pendingQuestions} 题）` : ''}${d.repoPath ? ` — ${repoLine(d)}` : ''}`).join('\n')
      })
  )

  /** 直改只给 architect 用；合入没有工具，只能由用户点按钮。 */
  const quickOf = (): QuickChangeService => {
    if (callerRole() !== 'architect') throw new Error('只有 architect 可以使用小改动直改')
    if (!ctx.quick) throw new Error('本项目不支持小改动直改')
    return ctx.quick
  }

  if (switchOn(ctx.project, 'research') && callerRole() === 'architect' && ctx.research) {
    const research = ctx.research
    const researchId = z.string().regex(/^R-\d+$/)
    server.registerTool(
      'research_start',
      {
        description: '派一个只读的调研助手查一个问题，立即返回编号 R-n，不用等。传了 inputSeq 时完整回答由 app 直接发给用户，你收到一份报告。用法见 guide(research)',
        inputSchema: { question: z.string().min(1).max(4000), background: z.string().max(20_000).optional().describe('它看不到你的对话：写必要的已知信息和要看哪里'), inputSeq: inputSeqParam, followUp: followUpParam, target: z.string().max(200).optional().describe('要看改动的提交或分支（代码审查）'), continueFrom: researchId.optional().describe('接着哪一次调研查（追问）') }
      },
      ({ followUp, ...i }) =>
        guarded(async () => {
          assertFollowUp(i.inputSeq, followUp)
          const started = await research.start(i)
          return `${started}${markFollowUp(i.inputSeq, followUp)}`
        })
    )
    server.registerTool('research_get', { description: '调研全文：回答、依据、没把握的地方，以及所用脚本和输出', inputSchema: { id: researchId } }, ({ id }) => guarded(() => research.get(id)))
    server.registerTool('research_cancel', { description: '取消还没结束的调研；app 不会告诉用户，由你回复', inputSchema: { id: researchId } }, ({ id }) => guarded(() => research.cancel(id)))
  }

  server.registerTool(
    'quick_change_start',
    {
      description: `发起小改动直改（仅 architect，D-122；适用条件与步骤见 guide(quick-change)）：预留讨论编号 D-n，从主工作分支最新提交切出独立分支并返回分支名。上限：${QUICK_LIMIT_TEXT}。改完提交后调 quick_change_submit。undoOf = 要撤销的已合入审查 D-n（只在用户点了「撤销」时传）`,
      inputSchema: { title: z.string().min(1).max(200), undoOf: z.string().optional(), inputSeq: inputSeqParam, followUp: followUpParam }
    },
    ({ title, undoOf, inputSeq, followUp }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        const { id, branch } = await quickOf().start({ title, actor: session, ...(undoOf?.trim() ? { undoOf: undoOf.trim() } : {}) })
        return `直改 ${id} 已建立，分支 ${branch}。在你的 worktree 里 git switch ${branch}，修改并提交（提交说明写上 ${id}），再 quick_change_submit(id="${id}", body=…)${markFollowUp(inputSeq, followUp)}`
      })
  )

  server.registerTool(
    'quick_change_submit',
    {
      description:
        '提交直改给用户审查（仅 architect）：分支必须检出在你的 worktree 里且没有未提交的内容。app 统计规模（超限自动转为任务，改动保留），再运行项目设置的直改检查；改了或新增了单元测试时一定运行它们。检查在后台跑，结果以 [flagship-event] 通知，提交后结束本轮。通过后第一次开审查讨论，之后追加新的一版。body = 改了什么、为什么改（第一次必填，写进讨论主题）；note = 这一版改了什么（追加版本时必填）；testCommand = 运行单元测试的命令，只在项目没有设置单元测试命令时用，{files} 表示改动的测试文件（已转义，不要放在引号里）。合入只能由用户在讨论里点按钮',
      inputSchema: { id: z.string(), body: z.string().optional(), note: z.string().optional(), testCommand: z.string().max(500).optional(), inputSeq: inputSeqParam, followUp: followUpParam }
    },
    ({ id, body, note, testCommand, inputSeq, followUp }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        const submitted = await quickOf().submit(id.trim(), { ...(body !== undefined ? { body } : {}), ...(note !== undefined ? { note } : {}), ...(testCommand !== undefined ? { testCommand } : {}), ...(inputSeq !== undefined ? { inputSeq } : {}) })
        return `${submitted}${markFollowUp(inputSeq, followUp)}`
      })
  )

  server.registerTool('quick_change_list', { description: '列出没结束的小改动直改与各自的状态（仅 architect）：会话恢复后用它接着做' }, () =>
    guarded(async () => {
      const list = await quickOf().list()
      return list.length === 0 ? '没有进行中的直改' : list.join('\n')
    })
  )

  server.registerTool(
    'review_comment_reply',
    {
      description:
        '逐条回复审查讨论里用户的按行意见（仅 architect，D-122）：replies 里每条写 comment（意见编号 C-n）、body（怎么改的，或为什么不改）、resolved（true = 标为已解决；用户可以重新打开）。一次可回复多条，有一条不合法则全部不写。回复作为一条记录进入讨论，不改变讨论状态；意见全文与位置见 discussion_get',
      inputSchema: { id: z.string(), replies: z.array(z.object({ comment: z.string(), body: z.string(), resolved: z.boolean().optional() }).strict()).min(1).max(100) }
    },
    ({ id, replies }) =>
      guarded(async () => {
        if (callerRole() !== 'architect') throw new Error('只有 architect 可以回复审查意见')
        if (!ctx.reviews) throw new Error('本项目不支持审查讨论')
        const open = (await ctx.reviews.replyThreads(id, session, replies)).filter((t) => !t.resolved).map((t) => t.id)
        return `已回复 ${replies.length} 条意见；${open.length > 0 ? `还没解决：${open.join('、')}` : '全部意见都已解决'}`
      })
  )

  server.registerTool(
    'discussion_subscribe',
    { description: '订阅讨论', inputSchema: { id: z.string() } },
    ({ id }) =>
      guarded(async () => {
        const d = await board.subscribe(id, session)
        return `已订阅讨论 ${d.id}`
      })
  )

  server.registerTool(
    'task_create',
    {
      description:
        `创建任务（D-40：任务由 app 按规则派给能做该级别的 worker，不能指定执行者）；${LEVEL_GUIDE}（必填）；用户直接提出、想尽快看到效果的任务直接定为 P0；dependsOn（可选）为依赖的任务号列表（必须存在、不能依赖自己、不能成环）：依赖全部 merged / released / done 才算满足；phase（可选，仅 architect / task-manager 可设）为所属路线图阶段 P-n：属于计划中（planned）阶段的任务不派单（P0 例外），不传="随时"通道照常调度；schedule（可选，仅 task-manager / architect 可设）为每天时段 {window: "18:00-09:00"（每天重复，可跨午夜）, tz?: IANA 时区，缺省本机}：窗口外不派单，窗口结束时 app 通知负责人暂停；selfAssign（可选，D-79，仅 architect 可传，其他角色传了报错）：architect 自己要执行的事（发布、文档、配置类）传 true，任务创建后直接是 in_progress、负责人是你、不进派单，返回分支名（等价于建完立即 task_claim，中间没有派单窗口）；任务被释放回 todo 后不再保留这个标记，按普通任务派单；stressCheck（可选，D-89，仅 architect / task-manager 可设）：任务需要压力段（项目设置里声明的慢护栏）时传 true，按本项目约定判断——合并时只跑轻量段，标记的任务合并后进入待跑压力段，没有合并排队时补跑；${DISCUSSIONS_HELP}；${MAIN_TASK_HELP}`,
      inputSchema: { title: z.string(), body: z.string(), priority: z.enum(['P0', 'P1', 'P2']), level: levelInput.optional().describe('难度级别 1–5（必填，1 最难）'), ...legacyLevelInputs, schedule: scheduleInput.optional(), dependsOn: z.array(z.string()).optional(), phase: z.string().optional(), selfAssign: z.boolean().optional().describe('仅 architect：自己执行，创建即 in_progress、不进派单'), stressCheck: z.boolean().optional().describe('仅 architect / task-manager：需要压力段'), resources: resourcesInput.describe('仅 architect / task-manager：开工前就要的互斥资源或条件资源，如 [{resource:"MX-1"},{resource:"CD-1"}]，拿到 / 可用才派单，条件不可用时自动挂起、恢复后自动继续；只在从头到尾都要用时声明，只有某一步要用的由 worker 中途 resource_acquire。独占本机计算资源请建好后用 resource_request'), discussions: discussionsInput, parent: z.string().optional().describe('所属父任务 TK-n：建成它的子任务'), tentative: z.boolean().optional().describe('传了就是父任务：true = 尝试性（合回前要用户确认），false = 普通'), worker: z.string().optional().describe('已废弃（D-32）：传了会被忽略并提示'), inputSeq: inputSeqParam, followUp: followUpParam }
    },
    ({ title, body, priority, level, complexity, clarity, expedite, schedule, dependsOn, phase, selfAssign, stressCheck, resources, discussions, parent, tentative, worker, inputSeq, followUp }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        if (stressCheck !== undefined) assertStressSetter()
        if (parent?.trim() || tentative !== undefined) assertMainTaskSetter()
        const claims = checkedClaims(resources)
        if (claims?.some((c) => !isMutexId(c.resource) && !isConditionId(c.resource))) throw new Error('建任务时只能声明互斥资源（MX-n）或条件资源（CD-n）；要独占本机计算资源，建好任务后用 resource_request 申请')
        if (selfAssign && callerRole() !== 'architect') throw new Error('只有 architect 可以用 selfAssign 建「自己执行」的任务；其他角色建的任务由 app 按规则派单')
        if (schedule?.window.trim()) assertScheduleSetter()
        if (phase?.trim()) assertPhaseWriter()
        rejectLegacyLevel({ complexity, clarity, expedite })
        if (level === undefined) throw new Error(`缺少 level：建任务必须填难度级别。${levelGuideFor(mode())}`)
        const t = await board.createTask({ title, body, priority, createdBy: session, level, ...(inputSeq !== undefined ? { inputSeq } : {}), ...(phase?.trim() ? { phase: phase.trim() } : {}), ...(schedule?.window.trim() ? { schedule } : {}), ...(dependsOn?.length ? { dependsOn } : {}), ...(selfAssign ? { selfAssign: true } : {}), ...(stressCheck ? { stressCheck: true } : {}), ...(claims?.length ? { resources: claims } : {}), ...(discussions?.length ? { discussions } : {}), ...(parent?.trim() ? { parentId: parent.trim() } : {}), ...(tentative !== undefined ? { tentative } : {}) })
        const marked = markFollowUp(inputSeq, followUp)
        if (selfAssign) {
          const branch = await freeBranchName(`task/${t.id}-${slugify(t.title)}`, ctx.project.slug, ctx.branchExists)
          const c = await board.claimTask(t.id, session, branch)
          return `已创建任务 ${t.id}（${c.priority}，${levelText(c)}${c.phase ? `，阶段 ${c.phase}` : ''}，architect 自己执行，in_progress）。分支：${c.branch ?? branch}（自己执行的任务不派单）${worker !== undefined ? WORKER_DEPRECATED_NOTICE : ''}${conditionReminder(ctx.resources, c, 'create')}${marked}`
        }
        return `已创建${t.main ? `${t.main.tentative ? '尝试性' : ''}父任务` : t.parentId ? ` ${t.parentId} 的子任务` : '任务'} ${t.id}（${t.priority}，${levelText(t)}${t.stressCheck ? '，需要压力段' : ''}${t.resources?.length ? `，开工前需要 ${t.resources.map((c) => c.resource).join('、')}` : ''}${t.schedule ? `，每天时段 ${t.schedule.window}` : ''}${t.dependsOn?.length ? `，依赖 ${t.dependsOn.join(', ')}` : ''}${t.phase ? `，阶段 ${t.phase}` : ''}${t.discussions?.length ? `，关联讨论 ${t.discussions.join(', ')}` : ''}）${t.main ? `。接着用 task_create(parent="${t.id}") 建子任务；没有子任务前不会派单` : ''}${worker !== undefined ? WORKER_DEPRECATED_NOTICE : ''}${conditionReminder(ctx.resources, t, 'create')}${marked}`
      })
  )

  server.registerTool(
    'guide',
    {
      description: '低频流程的完整说明；模板里出现「详见 guide(<topic>)」时调用。不传 topic 列出全部 topic 及一句话说明；内容按调用者角色替换占位符',
      inputSchema: { topic: z.string().optional() }
    },
    ({ topic }) =>
      guarded(async () => {
        if (topic === undefined || topic.trim() === '') return guideIndex(promptVarsFor(ctx.project, ctx.sessionNames))
        const role = callerRole()
        if (role === undefined) throw new Error('无法识别调用者角色')
        return readGuide(topic.trim(), role, promptVarsFor(ctx.project, ctx.sessionNames))
      })
  )

  server.registerTool(
    'task_list',
    {
      description: '列出任务。updatedSince（ISO 时间）= 只列出该时间之后有过任何变化（状态、进展记录、留言、依赖等）的任务；例行走查只看自上次走查以来有变化的任务，不要每次读全部',
      inputSchema: { status: taskStatus.optional(), updatedSince: z.string().optional() }
    },
    ({ status, updatedSince }) =>
      guarded(async () => {
        const since = updatedSince === undefined || updatedSince.trim() === '' ? undefined : Date.parse(updatedSince)
        if (since !== undefined && Number.isNaN(since)) throw new Error(`updatedSince 不是合法的 ISO 时间：${updatedSince}`)
        const full = await board.listTasks(status)
        const list = since === undefined ? full : full.filter((t) => Date.parse(t.updatedAt) > since)
        const all = status === undefined ? full : await board.listTasks()
        const discussions = list.some((t) => t.status === 'blocked') ? await board.listDiscussions() : []
        return list.length === 0
          ? '（无任务）'
          : list
              .map(
                (t) =>
                  `- ${t.id} [${t.status}] ${t.priority} ${t.title}${mainTag(t, all)}${t.phase ? ` [${t.phase}]` : ''}${t.dependsOn?.length ? ` ${dependencyLabel(t, all)}` : ''}${t.assignee ? `（${labelOf(t.assignee)}）` : ''}${t.selfAssigned ? '（architect 自己执行）' : ''} ${levelText(t)}${t.schedule ? `（每天时段 ${t.schedule.window}${t.schedule.tz ? ` ${t.schedule.tz}` : ''}）` : ''}${t.pausedReason ? `（已暂停：${t.pausedReason}${t.notBefore ? `；${t.notBefore} 之前不派` : ''}）` : ''}${t.status === 'blocked' ? `（挂起：${blockedSummary(t, all, discussions)}）` : ''}`
              )
              .join('\n')
      })
  )

  server.registerTool(
    'task_get',
    { description: '读取任务全文', inputSchema: { id: z.string() } },
    ({ id }) =>
      guarded(async () => {
        const t = await board.getTask(id)
        const lines = [
          `# ${t.id} ${t.title}`,
          `状态：${t.status} 优先级：${t.priority} 创建：${labelOf(t.createdBy)}`
        ]
        if (t.main || t.parentId) lines.push(...mainTaskLines(t, await board.listTasks()))
        if (t.assignee) lines.push(`负责人：${labelOf(t.assignee)}${labelOf(t.assignee) !== t.assignee ? `（会话名 \`${t.assignee}\`）` : ''}`)
        else if (t.lastAssignee) lines.push(`上一任负责人：${labelOf(t.lastAssignee)}`)
        lines.push(`级别：${levelText(t)}（可接档位：${levelTiersText(t.level, mode())}）`)
        if (t.selfAssigned) lines.push('执行方式：architect 自己执行（selfAssign），不进派单')
        if (t.phase) lines.push(`所属阶段：${t.phase}`)
        if (t.doneDuringPhase) lines.push(`完成于阶段：${t.doneDuringPhase}`)
        if (t.branch) lines.push(`分支：${t.branch}`)
        if (t.subRepoChanges?.length) lines.push(await subRepoLines(t))
        if (t.schedule) lines.push(`每天时段：${t.schedule.window}${t.schedule.tz ? `（${t.schedule.tz}）` : '（本机时区）'}，窗口外不派单；窗口结束时 app 会通知负责人暂停${t.schedule.skipUntil && Date.parse(t.schedule.skipUntil) > Date.now() ? `；用户要求跳过本次等待，${t.schedule.skipUntil} 前视为在时段内` : ''}`)
        if (t.pausedReason) lines.push(`已暂停：${t.pausedReason}${t.notBefore ? `（${t.notBefore} 之前不派）` : ''}`)
        if (t.status === 'blocked') lines.push(`挂起：${blockedSummary(t, await board.listTasks(), await board.listDiscussions())}${waitingFor(t).resources.length > 0 ? `（${mutexWaitOf(ctx.resources, t.id) ?? conditionWaitOf(ctx.resources, waitingFor(t).resources) ?? '等独占申请'}；轮到时由 app 自动解除）` : waitingFor(t).tasks.length + waitingFor(t).discussions.length > 0 && !waitingFor(t).reason ? '（条件全部满足后自动解除）' : '（只有原因或带原因，需手动 task_update(status="todo") 解除）'}`)
        if (t.dependsOn?.length) lines.push(dependencyLabel(t, await board.listTasks()) ?? '')
        if (t.conflicts?.length) lines.push(`冲突文件：${t.conflicts.join(', ')}`)
        const linkedIds = linkedDiscussionIds(t)
        if (linkedIds.length > 0) {
          const all = await board.listDiscussions()
          lines.push(
            `关联讨论：${linkedIds
              .map((d) => {
                const x = all.find((y) => y.id === d)
                return x ? `${d} [${x.status}] ${x.title}` : `${d}（不存在）`
              })
              .join('；')}（用户在这些讨论里的回复与定论结论由 app 自动记进进展记录）`
          )
        }
        const comments = commentsText(t.comments)
        return `${lines.join('\n')}\n\n${t.body}${comments ? `\n\n${comments}` : ''}${relatedText(ctx.events, t.id, labelOf)}`
      })
  )

  server.registerTool(
    'task_claim',
    { description: '确认接受 app 派给你的任务（architect 可直接认领自己建的 todo 任务；D-32：任务由 app 按规则派单，已处于 in_progress 且负责人是你；不能自己认领没派给你的任务），返回服务端生成的分支名；暂停后恢复的任务沿用已有分支。派单后 2 分钟内没有确认会被收回、改派给别人', inputSchema: { id: z.string() } },
    ({ id }) =>
      guarded(async () => {
        const me = ctx.project.sessions.find((s) => s.role === callerRole())
        if (me && isMonitor(me)) throw new Error('monitor 不认领任务：你只处理 app 注入的监视批次，需要修复的问题用 task_create 建任务交给 worker')
        let current = await board.getTask(id)
        const branch = current.branch ?? (await freeBranchName(`task/${id}-${slugify(current.title)}`, ctx.project.slug, ctx.branchExists))
        // architect 不在派单名单里（不是 worker）：它给自己建的任务（文档 / 需求任务）自行认领，等同于自派自确认
        if (callerRole() === 'architect' && current.status === 'todo') {
          if (current.main || current.parentId) throw new Error(`${id} 是${current.main ? '父任务' : '子任务'}，由 app 派给 worker，不能自行认领`)
          await board.dispatchTask(id, session, 'architect 自行认领')
          current = await board.getTask(id)
        }
        const t = await board.claimTask(id, session, branch)
        const architectName = ctx.sessionNames['architect']
        const hint = claimCommentHint(t.id, t.comments, new Set(architectName ? [deliveredTo(architectName)] : []))
        if (hint) await board.markCommentsDelivered(t.id, session).catch(() => undefined)
        const parent = t.parentId === undefined ? undefined : await board.getTask(t.parentId)
        const reminder = conditionReminder(ctx.resources, t, 'claim')
        if (t.main || parent) return `已确认任务 ${t.id}（in_progress，开始执行）。${mainClaimText(t, parent, ctx.project, current.branch !== undefined)}${hint}${reminder}`
        if (current.branch) {
          return `已确认任务 ${t.id}（in_progress，开始执行），沿用已有分支：${t.branch}。请先 git switch 到该分支并合并主工作分支（git merge ${ctx.project.mainBranch}），在已有提交的基础上继续，不要重新切分支${hint}${reminder}`
        }
        return `已确认任务 ${t.id}（in_progress，开始执行），分支：${t.branch ?? branch}${hint}${reminder}`
      })
  )

  server.registerTool(
    'task_update',
    {
      description:
        '更新任务：状态（done=没有代码改动、没有分支提交的任务直接标为已完成，如发布、数据导入；任务关联着开着的讨论（needs-user / answered / discussing）时，负责人必须先在标记完成前用 discussion_reply 在其中至少一条里写明结果（调研类：结论摘要、调研文档路径、需要用户决定的事项；其他：一句话说明做了什么；不要改讨论状态），否则会被拒绝；曾提交过合并请求的任务不能标 done，有代码改动的任务必须走 merge_request；todo=释放/暂停进行中或被打回的任务：必须附 note 说明原因，可选 notBefore（ISO 时间，此前调度不派），保留分支、清空负责人，仅负责人本人、task-manager、architect 可以释放；任务已是 todo 时可以只传 notBefore 来修改它，传空字符串清除，非 todo 状态传 notBefore 会报错）、优先级（P0/P1/P2）、标题、难度级别（level 1–5，1 最难；仅 architect / task-manager 可改，worker 发现任务比声明的难请用 task_escalate）、每天时段（schedule={window:"18:00-09:00",tz?}；window 传空字符串清除；仅 task-manager / architect 可改）、依赖（dependsOn=任务号列表，整体替换，空数组清除；必须存在、不能依赖自己、不能成环；依赖由 task-manager 统一维护）、所属阶段（phase="P-n"，传空字符串清除=回到"随时"通道；仅 architect / task-manager 可改）、是否需要压力段（stressCheck=true/false，D-89；仅 architect / task-manager 可改）、资源声明（resources=[{resource:"local:compute",mode:"exclusive"}] 改为独占并提交独占申请（等用户批准，note 作为申请理由）；传 [] 改回共享并撤回申请；互斥资源写 [{resource:"MX-n"}] = 开工前就要、拿到才派单；条件资源写 [{resource:"CD-n"}] = 可用才派单、不可用时自动挂起；整体替换；仅 architect / task-manager 可改，TK-492）、关联讨论（${DISCUSSIONS_HELP}），或追加进展记录；blocked=挂起：等前置任务（dependsOn）/ 待拍板的讨论 / 某件事时用，必须说明等什么——waitFor={discussions?:["D-n"],resources?:["XR-n"、"MX-n" 或 "CD-n"],note?:"…",reason?:"…"}，前置任务用 dependsOn 设置，前置任务、discussions、resources、reason 至少一项。note 是说明：只解释为什么等，不算条件，默认写它；reason 是还要等的事：app 判断不了的事才写；等外部条件（如 VPN 连不上）且 resource_list 里有对应的条件资源 CD-n 时用 waitFor.resources=["CD-n"]，恢复后自动继续；等本机独占（独占申请 XR-n）用 waitFor.resources，授锁时 app 自动解除挂起并派单（不要用自由文本 reason，那样授锁后无法自动解除）；挂起保留分支、清空负责人，不派单；没有 reason 的，条件满足后自动解除回 todo，note 记进进展告诉接手的人；带 reason 的（含只有 reason 的）条件满足后不自动开工，app 通知 architect 核对后用 task_update(status="todo") 解除；要等用户做事就用关联讨论提问来等（waitFor.discussions），不要只写成 reason：只有前者会标成需要用户处理；architect、task-manager 可挂起任何任务，worker 只能挂起自己名下的任务；要等某个时间用 todo+notBefore，要等某件事用 blocked，禁止“暂停但保持 in_progress”；优先级、标题、级别的修改会自动记入进展；还没开工的普通任务可以传 parent="TK-n" 改成那个父任务的子任务，或传 tentative 变成父任务；父任务的 tentative 只能由 false 改成 true，改回普通只有用户可以（仅 architect / task-manager）',
      inputSchema: {
        id: z.string(),
        status: updatableStatus.optional(),
        note: z.string().optional(),
        priority: z.enum(['P0', 'P1', 'P2']).optional(),
        title: z.string().min(1).optional(),
        level: levelInput.optional(),
        ...legacyLevelInputs,
        notBefore: z.string().optional(),
        schedule: scheduleInput.optional(),
        dependsOn: z.array(z.string()).optional(),
        phase: z.string().optional(),
        stressCheck: z.boolean().optional(),
        resources: resourcesInput,
        discussions: discussionsInput,
        parent: z.string().optional(),
        tentative: z.boolean().optional(),
        waitFor: z.object({ discussions: z.array(z.string()).optional(), resources: z.array(z.string()).optional(), note: z.string().optional(), reason: z.string().optional() }).optional(),
        worker: z.string().optional().describe('已废弃（D-32）：传了会被忽略并提示')
      }
    },
    ({ id, status, note, priority, title, level, complexity, clarity, expedite, notBefore, schedule, dependsOn, phase, stressCheck, resources, discussions, parent, tentative, waitFor, worker }) =>
      guarded(async () => {
        if (stressCheck !== undefined) assertStressSetter()
        if (parent !== undefined || tentative !== undefined) assertMainTaskSetter()
        const claims = checkedClaims(resources)
        assertMutexExists(ctx.resources, waitFor?.resources ?? [])
        if (schedule) assertScheduleSetter()
        if (phase !== undefined) assertPhaseWriter()
        rejectLegacyLevel({ complexity, clarity, expedite })
        if (level !== undefined) {
          const me = callerRole()
          if (me !== 'task-manager' && me !== 'architect') throw new Error('只有 architect 与 task-manager 可以修改任务的级别；worker 发现任务比声明的难请用 task_escalate')
        }
        if (status === 'todo' || notBefore !== undefined) {
          // 释放（暂停）与单独修改 / 清除 notBefore（TK-104）：负责人本人、task-manager、architect 可以做（TK-88）。
          const cur = await board.getTask(id)
          const me = callerRole()
          if (cur.assignee !== session && me !== 'task-manager' && me !== 'architect') throw new Error('只有任务负责人本人、task-manager 和 architect 可以释放（暂停）任务或修改 notBefore')
        }
        let wasBlocked = false
        if (status === 'blocked' || waitFor !== undefined) {
          // 挂起（TK-159）：architect / task-manager 可挂起任何任务；worker 只能挂起自己名下的任务
          const cur = await board.getTask(id)
          const me = callerRole()
          if (cur.assignee !== session && me !== 'task-manager' && me !== 'architect') throw new Error('只有任务负责人本人、task-manager 和 architect 可以挂起任务或修改挂起条件')
          wasBlocked = cur.status === 'blocked'
        }
        // 标记完成前的把关（本机看板 D-10 / TK-62）：关联着开着的讨论时，负责人要先在里面回复过
        if (status === 'done' && ctx.discussionGate) await ctx.discussionGate(id, 'task_update')
        // 手动标「已合并」同样要核对子仓库；放行只能由 reviewer 用 merge_result
        if (status === 'merged') await assertSubReposMerged(await board.getTask(id))
        const t = await board.updateTask(id, session, {
          ...(waitFor !== undefined ? { waitFor } : {}),
          notBefore,
          ...(dependsOn !== undefined ? { dependsOn } : {}),
          ...(phase !== undefined ? { phase: phase.trim() } : {}),
          ...(schedule ? { schedule: schedule.window.trim() === '' ? null : schedule } : {}),
          status: status as TaskStatus | undefined,
          note,
          priority,
          title,
          level,
          ...(stressCheck !== undefined ? { stressCheck } : {}),
          ...(claims !== undefined ? { resources: claims } : {}),
          ...(discussions !== undefined ? { discussions } : {}),
          ...(parent !== undefined ? { parentId: parent } : {}),
          ...(tentative !== undefined ? { tentative } : {})
        })
        // 挂起等 architect 的跟踪（TK-563）：architect 更新过或任务不再挂起 = 处理过；负责人带原因挂起 = 通知
        if (ctx.architectWaits) {
          const me = callerRole()
          if (me === 'architect' || t.status !== 'blocked') await ctx.architectWaits.handled(id)
          else if (me !== 'task-manager' && status === 'blocked' && !wasBlocked && t.blockedOn?.reason) await ctx.architectWaits.raise(t, labelOf(session))
        }
        // 改成独占：提交独占申请（已有进行中申请的不重复）；改回共享的撤回由 app 在任务事件里处理
        let extra = ''
        if (resources !== undefined && ctx.resources && exclusiveClaim(t.resources, LOCAL_COMPUTE)) {
          const created = await ctx.resources.request([t.id], note?.trim() || '通过 task_update 声明独占')
          extra = created.length > 0 ? `；已提交独占申请 ${created.map((r) => r.id).join('、')}，等用户在确认卡上批准` : '；已有进行中的独占申请'
        }
        return `已更新任务 ${t.id}（${t.status}）${extra}${worker !== undefined ? WORKER_DEPRECATED_NOTICE : ''}`
      })
  )

  server.registerTool(
    'task_escalate',
    {
      description:
        '升级难度（D-40）：你发现自己手上的任务比声明的难（需要跨模块设计、要调查根因 / 取舍方案、需求有歧义）时调用——把 level 调小（更难；不传则调小一级），任务释放回 todo（保留分支与已有提交），由能做新级别的 worker 接手；reason 必填，写明为什么。先提交已有进度再调用。level 只能调小，不能调大；仅负责人本人、task-manager、architect 可用',
      inputSchema: { id: z.string(), reason: z.string().min(1), level: levelInput.optional().describe('新的级别，必须比原来小（更难）'), complexity: legacyLevelInputs.complexity, clarity: legacyLevelInputs.clarity }
    },
    ({ id, reason, level, complexity, clarity }) =>
      guarded(async () => {
        const cur = await board.getTask(id)
        const me = callerRole()
        rejectLegacyLevel({ complexity, clarity })
        if (cur.assignee !== session && me !== 'task-manager' && me !== 'architect') throw new Error('只有任务负责人本人、task-manager 和 architect 可以升级难度')
        const t = await board.escalateTask(id, session, { reason, ...(level !== undefined ? { level } : {}) })
        return `已升级难度 ${t.id}：${levelText(t)}（可接档位：${levelTiersText(t.level, mode())}），已释放回 todo，app 会派给能做该级别的 worker；你可以结束本轮或等新派单`
      })
  )

  // ---------- 路线图阶段（phase，P-n，TK-182） ----------

  /** 阶段与任务阶段归属的写入：只有 architect 与 task-manager；其他角色只读（triage 也不能写）。 */
  /** 资源声明的角色与存在性校验；互斥资源可以不写 mode */
  const checkedClaims = (resources: z.infer<typeof resourcesInput>): TaskResourceClaim[] | undefined => {
    if (resources === undefined) return undefined
    const me = callerRole()
    if (me !== 'task-manager' && me !== 'architect') throw new Error('只有 architect 与 task-manager 可以修改任务的资源声明（resources）')
    if (!ctx.resources) throw new Error('本环境不支持资源锁')
    assertMutexExists(ctx.resources, resources.map((c) => c.resource))
    return resources.map((c) => {
      if (c.mode === undefined && !isMutexId(c.resource) && !isConditionId(c.resource)) throw new Error(`${c.resource} 必须写明 mode（shared / exclusive）`)
      return { resource: c.resource, mode: c.mode ?? (isConditionId(c.resource) ? 'shared' : 'exclusive') }
    })
  }
  const assertStressSetter = (): void => {
    const me = callerRole()
    if (me !== 'task-manager' && me !== 'architect') throw new Error('只有 architect 与 task-manager 可以设置任务是否需要压力段（stressCheck）')
  }
  const assertMainTaskSetter = (): void => {
    const me = callerRole()
    if (me !== 'task-manager' && me !== 'architect') throw new Error('只有 architect 与 task-manager 可以建父任务和子任务')
  }
  const assertPhaseWriter = (): void => {
    const me = callerRole()
    if (me !== 'task-manager' && me !== 'architect') throw new Error('只有 architect 与 task-manager 可以创建 / 修改路线图阶段，或设置任务的所属阶段；其他角色只读')
  }
  const phaseHead = (p: Phase, tasks: Task[]): string => {
    const g = phaseProgress(p.id, tasks)
    return `${p.id} [${PHASE_STATUS_LABEL[p.status]}] ${p.title}（order ${p.order}${p.targetDate ? `，目标 ${p.targetDate}` : ''}${p.autoAdvance ? '，完成后自动进入下一阶段 ⏭' : ''}；任务 ${g.finished}/${g.total} 已收尾）`
  }
  const phaseStatus = z.enum(['planned', 'active', 'done', 'archived'])

  const autoAdvanceParam = z.boolean().optional().describe('完成后自动进入下一阶段：阶段任务全部结束时 app 通知 architect 核对退出标准，达标即完成本阶段并切到下一阶段，否则仍问用户；缺省 false')
  const tasksParam = z.array(z.string()).optional().describe('把这些任务（TK-n 列表）归属到该阶段，每个任务的进展记录各追加一条；任务号不存在则整体拒绝')
  const assignText = (r: { moved: string[]; already: string[] }, phaseId: string): string =>
    `归属到 ${phaseId}：${r.moved.length > 0 ? r.moved.join('、') : '无'}${r.already.length > 0 ? `（本来就在该阶段：${r.already.join('、')}）` : ''}`

  server.registerTool(
    'phase_create',
    {
      description:
        '创建路线图阶段 P-n（仅 architect / task-manager）：title 标题；tasks（可选）把已有任务批量归属到新阶段（项目里已有属于该阶段的任务时必须传，或之后逐个 task_update(phase)）；goal 阶段目标（正文，含退出标准）；order 排序号（越小越靠前，缺省排最后）；status 缺省 planned（同一时间最多一个 active，已有 active 时设 active 会被拒绝）；targetDate（可选，YYYY-MM-DD）',
      inputSchema: { title: z.string().min(1), goal: z.string().optional(), order: z.number().optional(), status: z.enum(['planned', 'active']).optional(), targetDate: z.string().optional(), autoAdvance: autoAdvanceParam, tasks: tasksParam }
    },
    ({ title, goal, order, status, targetDate, autoAdvance, tasks }) =>
      guarded(async () => {
        assertPhaseWriter()
        // 先校验任务号：有不存在的就不建阶段，避免建出"空阶段"
        const ids = tasks?.length ? await board.validateTaskIds(tasks) : []
        const p = await board.createPhase({ title, goal: goal ?? '', order, status, targetDate, ...(autoAdvance !== undefined ? { autoAdvance } : {}), actor: session })
        const head = `已创建阶段 ${p.id}（${PHASE_STATUS_LABEL[p.status]}，order ${p.order}）`
        return ids.length > 0 ? `${head}；${assignText(await board.assignTasksToPhase(p.id, ids, session), p.id)}` : `${head}。注意：阶段下还没有任务；已有属于该阶段的任务请用 tasks 参数或 task_update(phase="${p.id}") 归属，阶段正文里提到的 TK-n 也必须实际归属`
      })
  )

  server.registerTool('phase_list', { description: '列出路线图阶段（按 order 排序）：状态、进度（已收尾任务数 / 总数）。所有角色可读', inputSchema: { status: phaseStatus.optional() } }, ({ status }) =>
    guarded(async () => {
      const all = await board.listPhases()
      const tasks = await board.listTasks()
      const list = status ? all.filter((p) => p.status === status) : all
      return list.length === 0 ? '（无阶段）' : list.map((p) => `- ${phaseHead(p, tasks)}`).join('\n')
    })
  )

  server.registerTool('phase_get', { description: '读取阶段全文：目标、状态、时间、总结、阶段下任务清单，以及计划内完成 / 计划外插入的统计。所有角色可读', inputSchema: { id: z.string() } }, ({ id }) =>
    guarded(async () => {
      const p = await board.getPhase(id)
      const tasks = await board.listTasks()
      const lines = [`# ${phaseHead(p, tasks)}`]
      if (p.startedAt) lines.push(`开始：${p.startedAt}`)
      if (p.doneAt) lines.push(`完成：${p.doneAt}`)
      lines.push(`完成后自动进入下一阶段：${p.autoAdvance ? '开启' : '关闭'}`)
      const own = tasks.filter((t) => t.phase === p.id)
      lines.push(`## 阶段内任务\n${own.length === 0 ? '（无）' : own.map((t) => `- ${t.id} [${t.status}] ${t.priority} ${t.title}`).join('\n')}`)
      lines.push(`## 统计\n${phaseSummaryText(phaseSummaryStats(p.id, tasks))}`)
      if (p.summary) lines.push(`## 总结\n${p.summary}`)
      return `${lines.join('\n\n')}\n\n## 目标\n${p.goal}`
    })
  )

  server.registerTool(
    'phase_update',
    {
      description:
        '更新阶段（仅 architect / task-manager）：压力段未清零（有待跑项或未完成的压力段修复任务）时不能把阶段设为 done；tasks（可选）把任务批量归属到该阶段；title / goal / order / targetDate / summary；status：planned→active=开始阶段（同一时间只能有一个 active，已有 active 会被拒绝并提示先完成它）、active→done=完成阶段（自动记 doneAt；用户确认后由 architect 写 summary 并同步 docs/requirements/roadmap.md）、archived=归档；targetDate 传空字符串清除',
      inputSchema: { id: z.string(), title: z.string().min(1).optional(), goal: z.string().optional(), order: z.number().optional(), status: phaseStatus.optional(), targetDate: z.string().optional(), summary: z.string().optional(), autoAdvance: autoAdvanceParam, tasks: tasksParam }
    },
    ({ id, tasks, ...patch }) =>
      guarded(async () => {
        assertPhaseWriter()
        if (patch.status === 'done' && ctx.stress) {
          // 阶段结束前压力段必须清零（D-89 / TK-438）：待跑项跑完、修复任务收尾
          const blocked = stressGateText(stressGate(await board.listTasks()))
          if (blocked) throw new Error(`${blocked}。阶段结束前必须跑完压力段并修复全部问题`)
        }
        const ids = tasks?.length ? await board.validateTaskIds(tasks) : []
        const p = await board.updatePhase(id, session, patch)
        const head = `已更新阶段 ${p.id}（${PHASE_STATUS_LABEL[p.status]}）`
        return ids.length > 0 ? `${head}；${assignText(await board.assignTasksToPhase(p.id, ids, session), p.id)}` : head
      })
  )

  // ---------- 计划任务（scheduler，S-n） ----------

  /** 计划任务的建 / 改 / 运行 / 归档：triage 只转发用户的要求，不自己建（交给 task-manager 或 architect）。 */
  const assertSchedulerWriter = (): void => {
    if (callerRole() === 'triage') throw new Error('triage 不创建 / 修改计划任务：请把用户的要求转给 task-manager（指令明确时）或 architect（需要设计判断时）')
  }
  const fmtTime = (d: Date | string | undefined, tz?: string): string => (d === undefined ? '无' : formatInTz(typeof d === 'string' ? new Date(d) : d, tz))
  const schedulerHead = (s: Scheduler): string =>
    `${s.id}（${s.name}）[${s.archived ? '已归档' : s.enabled ? '启用' : '停用'}] ${s.title}（cron ${s.cron}${s.tz ? ` ${s.tz}` : '，本机时区'}；下次 ${s.enabled ? fmtTime(s.nextRunAt, s.tz) : '无'}）`
  const upcomingText = (s: Scheduler): string => {
    const runs = s.enabled ? ctx.schedulers.upcoming(s, 3) : []
    return runs.length === 0 ? '无' : runs.map((d) => fmtTime(d, s.tz)).join('、')
  }

  const schedulerTaskInput = z.object({
    worker: z.string().optional().describe('已废弃（D-32）：传了会被忽略并提示'),
    title: z.string().min(1).describe('生成任务的标题模板；每次生成时自动追加 " (YYYY-MM-DD HH:mm)"'),
    body: z.string().describe('生成任务的正文模板（## 背景 / ## 要做什么 / ## 验收条件）'),
    priority: z.enum(['P0', 'P1', 'P2']),
    level: levelInput.optional().describe('难度级别 1–5（创建时必填，1 最难）'),
    ...legacyLevelInputs
  })

  server.registerTool(
    'scheduler_create',
    {
      description:
        '创建计划任务（scheduler，编号 S-n）：name（显示名，可选，缺省 s-<n>；可用中文和特殊字符，≤40 字符，不能写成 W-n / M-n / S-n 形式，与项目内其他 worker / Monitor / 计划任务的显示名不重名（大小写不敏感）；用户在输入框 @ 它时消息会交给 architect 调整它）；按 5 段 cron（分 时 日 月 周，如 "0 9 * * *" = 每天 9:00）到点按模板新建一个普通任务，由 app 按规则派单（模板必须填 level 1–5，1 最难）。tz 为 IANA 时区，缺省本机；skipIfOpen 默认 true（上次生成的任务还没结束时本次跳过）。返回 S-n、下次触发时间与未来 3 次触发时间，请据此向用户确认 cron 的含义。triage 不能创建，请转给 task-manager / architect',
      inputSchema: { title: z.string().min(1), name: z.string().optional(), cron: z.string().min(1), tz: z.string().optional(), task: schedulerTaskInput, skipIfOpen: z.boolean().optional() }
    },
    ({ title, name, cron, tz, task: { worker, complexity, clarity, expedite, ...task }, skipIfOpen }) =>
      guarded(async () => {
        assertSchedulerWriter()
        rejectLegacyLevel({ complexity, clarity, expedite })
        if (task.level === undefined) throw new Error(`任务模板缺少 level。${levelGuideFor(mode())}`)
        const s = await ctx.schedulers.create({ title, name, cron, tz, skipIfOpen, createdBy: session, task })
        return `已创建计划任务 ${schedulerHead(s)}\n未来 3 次触发：${upcomingText(s)}${worker !== undefined ? WORKER_DEPRECATED_NOTICE : ''}`
      })
  )

  server.registerTool('scheduler_list', { description: '列出计划任务（不含已归档）：编号、状态、cron、下次触发时间' }, () =>
    guarded(async () => {
      const list = await ctx.schedulers.list()
      return list.length === 0 ? '（无计划任务）' : list.map((s) => `- ${schedulerHead(s)}${s.lastTaskId ? `；上次生成 ${s.lastTaskId}` : ''}`).join('\n')
    })
  )

  server.registerTool('scheduler_get', { description: '读取计划任务全文（模板、运行记录）与未来 3 次触发时间', inputSchema: { id: z.string() } }, ({ id }) =>
    guarded(async () => {
      const s = await ctx.schedulers.get(id)
      const { template, log } = splitSchedulerBody(s.body)
      return [
        `# ${schedulerHead(s)}`,
        `创建：${s.createdBy}；skipIfOpen：${s.skipIfOpen}；上次触发：${fmtTime(s.lastRunAt, s.tz)}${s.lastTaskId ? `（${s.lastTaskId}）` : ''}`,
        `任务模板：${s.task.title}（${s.task.priority}，${levelText(s.task)}）`,
        `未来 3 次触发：${upcomingText(s)}`,
        `## 任务正文模板\n\n${template}`,
        `## 运行记录\n\n${log || '（尚无）'}`
      ].join('\n\n') + relatedText(ctx.events, s.id, labelOf)
    })
  )

  server.registerTool(
    'scheduler_update',
    {
      description:
        '修改计划任务：name（改显示名；规则同 worker / Monitor：≤40 字符，不能写成 W-n / M-n / S-n 形式，与项目内其他 worker / Monitor / 计划任务不重名）/ cron / tz（空字符串清除，回到本机时区）/ 标题 / 任务模板（title、body、priority、level）/ skipIfOpen / enabled（false=停用，不再触发）。改 cron、tz 或重新启用会重算下次触发时间。triage 不能修改',
      inputSchema: {
        id: z.string(),
        title: z.string().min(1).optional(),
        name: z.string().optional(),
        cron: z.string().min(1).optional(),
        tz: z.string().optional(),
        task: schedulerTaskInput.partial().optional(),
        skipIfOpen: z.boolean().optional(),
        enabled: z.boolean().optional()
      }
    },
    ({ id, task, ...rest }) =>
      guarded(async () => {
        assertSchedulerWriter()
        const { worker, complexity, clarity, expedite, ...template } = task ?? {}
        rejectLegacyLevel({ complexity, clarity, expedite })
        const s = await ctx.schedulers.update(id, session, { ...rest, ...(task ? { task: template } : {}) })
        return `已更新计划任务 ${schedulerHead(s)}\n未来 3 次触发：${upcomingText(s)}${worker !== undefined ? WORKER_DEPRECATED_NOTICE : ''}`
      })
  )

  server.registerTool('scheduler_run_now', { description: '立即运行一次计划任务：按模板新建一个任务（不影响下次触发时间，不受 skipIfOpen 限制）。triage 不能调用', inputSchema: { id: z.string() } }, ({ id }) =>
    guarded(async () => {
      assertSchedulerWriter()
      const r = await ctx.schedulers.runNow(id, session)
      ctx.onSchedulerFired?.()
      return r.task ? `已运行计划任务 ${id}，生成任务 ${r.task.id}` : `计划任务 ${id} 未生成任务：${r.skipped ?? ''}`
    })
  )

  server.registerTool(
    'scheduler_delete',
    { description: '删除计划任务：实际是归档（停用并标记 archived，文件保留），归档后不再触发、不能修改。triage 不能调用', inputSchema: { id: z.string() } },
    ({ id }) =>
      guarded(async () => {
        assertSchedulerWriter()
        const s = await ctx.schedulers.archive(id, session)
        return `已归档计划任务 ${s.id}：${s.title}`
      })
  )

  // ---------- Monitor（原 Monitor，监视型会话，TK-120 / TK-293） ----------

  /** monitor_* 只开放给 architect、worker 与 Monitor；triage / reviewer / task-manager 不可用（改名 monitor_rename 另有规则）。 */
  const assertMonitorAccess = (): void => {
    const me = ctx.project.sessions.find((s) => s.role === callerRole())
    if (!me || !(me.role === 'architect' || isWorker(me) || isMonitor(me))) throw new Error('只有 architect、worker 与 Monitor 可以使用 monitor_* 工具')
  }
  const throttleInput = {
    debounceSec: z.number().int().min(1).optional().describe('首行到达后等待多久合批（秒），默认 30'),
    minIntervalSec: z.number().int().min(0).optional().describe('两批之间的最小间隔（秒），期间的输出并入下一批，默认 120'),
    maxBatchLines: z.number().int().min(1).optional().describe('每批最多行数，超出只保留最新的并注明省略行数，默认 500')
  }
  const MONITOR_REF_HINT = 'M-n 编号（推荐）、显示名、内部名或会话名均可'

  /** 注册 Monitor 工具 monitor_*（旧名已移除，不保留别名）。 */
  const registerMonitorTools = (): void => {
    const prefix = 'monitor'
    const refKey = 'monitor'
    const refInput = { monitor: z.string().describe(MONITOR_REF_HINT) }
    const refOf = (input: Record<string, unknown>): string => String(input[refKey] ?? '')

    server.registerTool(
      `${prefix}_create`,
      {
        description: '创建 Monitor（监视型会话，原 Monitor）：不取任务，app 常驻运行 watch 脚本（bash，cwd 为该 Monitor 的数据目录，读仓库用 $FLAGSHIP_INTEGRATION_DIR 即主工作目录、不要往里写，另有其他 FLAGSHIP_* 环境变量），脚本每有输出就按节流合并成批次注入给它，它按 instructions 分析并处理（如发现问题就 task_create）。script 必须轻量：优先 `tail -F` 或事件订阅，禁止高频轮询，轮询间隔不低于 30 秒。新建的 Monitor 待用户在界面批准后才会启动脚本。系统自动分配编号 M-n（项目内自增，删除后不复用）。仅 architect / worker / Monitor 可用',
        inputSchema: {
          name: z.string().describe('显示名（必填，可用中文和特殊字符，≤40 字符，不能写成 W-n / M-n / S-n 形式，与项目内其他 worker / Monitor / 计划任务的显示名不重名（大小写不敏感），之后可用 monitor_rename 改）；内部名按编号自动生成'),
          script: z.string().describe('watch.sh 全文'),
          instructions: z.string().describe('处理要求（instructions.md）：怎么判断、什么情况建任务 / 告知用户、建任务的优先级与正文要求'),
          model: z.string().optional().describe('默认 sonnet'),
          ...throttleInput
        }
      },
      (input) =>
        guarded(async () => {
          assertMonitorAccess()
          const v = await ctx.monitors.create(session, input)
          return `已创建 Monitor ${v.label}（会话 ${v.sessionName}）：${v.summary}。节流：debounce ${v.config.debounceSec}s，最小间隔 ${v.config.minIntervalSec}s，每批最多 ${v.config.maxBatchLines} 行。请 message_to_user 告知用户到界面批准`
        })
    )

    server.registerTool(`${prefix}_list`, { description: '列出 Monitor（不含已归档）：编号、显示名、状态、最近批次、最近错误' }, () =>
      guarded(async () => {
        assertMonitorAccess()
        const list = await ctx.monitors.list()
        return (
          (list.length === 0
            ? '（无 Monitor）'
            : list.map((w) => `- ${w.label}（${w.sessionName}）：${w.summary}${w.status.lastBatchAt ? `；批次 ${w.status.batches}` : ''}${w.status.lastError ? `；最近错误：${w.status.lastError.slice(0, 120)}` : ''}`).join('\n'))
        )
      })
    )

    server.registerTool(`${prefix}_get`, { description: '读取 Monitor 全文：脚本、处理要求、节流参数、运行状态、最近批次、最近错误、历史版本', inputSchema: refInput }, (input) =>
      guarded(async () => {
        assertMonitorAccess()
        const w = await ctx.monitors.get(await ctx.monitors.resolve(refOf(input)))
        const st = w.status
        return [
          `# Monitor ${w.label}（${w.sessionName}）：${w.summary}`,
          `创建：${w.config.createdBy}；debounce ${w.config.debounceSec}s，最小间隔 ${w.config.minIntervalSec}s，每批最多 ${w.config.maxBatchLines} 行；enabled=${w.config.enabled} approved=${w.config.approved}`,
          `运行：${st.state}${st.pid ? `（pid ${st.pid}）` : ''}；已注入批次 ${st.batches}；缓冲 ${st.buffered} 行${st.lastError ? `\n最近错误：${st.lastError}` : ''}`,
          `最近批次：${w.batches.length === 0 ? '（无）' : w.batches.slice(-5).map((b) => `#${b.n}（${b.lines} 行${b.omitted ? `，省略 ${b.omitted}` : ''}）`).join('、')}`,
          `历史版本：${w.history.length === 0 ? '（无）' : w.history.slice(0, 5).map((h) => `${h.kind}@${h.version}`).join('、')}`,
          `## watch.sh\n\n\`\`\`bash\n${w.script.trimEnd()}\n\`\`\``,
          `## instructions.md\n\n${w.instructions.trimEnd()}`
        ].join('\n\n') + (w.config.monitorId === undefined ? '' : relatedText(ctx.events, `M-${w.config.monitorId}`, labelOf))
      })
    )

    server.registerTool(
      `${prefix}_update`,
      {
        description: '修改 Monitor：script（改脚本 → 已有批准失效，脚本进程停止，需用户在界面重新批准后才重新运行）/ instructions（下一批生效，附新版全文）/ enabled（false=停用）/ 节流参数。每次改动旧版本存入 history，时间线记录谁改了什么与 diff 摘要，用户可在界面回退。改显示名用 monitor_rename。仅 architect / worker / Monitor 可用',
        inputSchema: { ...refInput, script: z.string().optional(), instructions: z.string().optional(), enabled: z.boolean().optional(), ...throttleInput }
      },
      (input) =>
        guarded(async () => {
          assertMonitorAccess()
          const { [refKey]: ref, ...patch } = input as Record<string, unknown> & Parameters<typeof ctx.monitors.update>[2]
          const v = await ctx.monitors.update(await ctx.monitors.resolve(String(ref)), session, patch)
          return `已更新 Monitor ${v.label}：${v.summary}`
        })
    )

    server.registerTool(`${prefix}_delete`, { description: '删除 Monitor：实际是归档（停止脚本与会话，文件保留，编号不复用）。仅 architect / worker / Monitor 可用', inputSchema: refInput }, (input) =>
      guarded(async () => {
        assertMonitorAccess()
        const name = await ctx.monitors.resolve(refOf(input))
        const label = (await ctx.monitors.get(name)).label
        await ctx.monitors.remove(name, session)
        return `已归档 Monitor ${label}`
      })
    )
  }
  registerMonitorTools()

  server.registerTool(
    'monitor_rename',
    {
      description:
        '修改 Monitor 的显示名（D-56；仅 architect 与 task-manager，执行用户的明确指令）：Monitor 为 M-n 编号（推荐）、当前显示名、内部名或会话名；displayName 可用中文和特殊字符，≤40 字符，不能写成 W-n / M-n / S-n 形式，与项目内其他 worker / Monitor / 计划任务的显示名不重名（大小写不敏感）。改名不检查引用，编号 M-n 与会话名不变',
      inputSchema: { monitor: z.string().min(1), displayName: z.string() }
    },
    ({ monitor, displayName }) =>
      guarded(async () => {
        const me = callerRole()
        if (me !== 'architect' && me !== 'task-manager') throw new Error('只有 architect 与 task-manager 可以修改显示名')
        const v = await ctx.monitors.rename(await ctx.monitors.resolve(monitor), session, displayName)
        return `已把 Monitor 显示名改为 ${v.label}`
      })
  )

  server.registerTool(
    'task_comment',
    {
      description:
        '在任务上留言（与进展记录分开，用户在任务详情里能看到）。用于回复用户的留言：replyTo=被回复的用户留言序号（留言 #k，不是 [input #n] 的 n），被回复的留言视为已处理；任务有未处理的用户留言时 merge_request 会被拒绝。不要用 message_to_user 代替。负责人本人、architect、task-manager、reviewer 可用；任务进入 review（提交合并）及之后留言关闭，被打回（rejected）时重新开放',
      inputSchema: { id: z.string(), body: z.string().min(1), replyTo: z.number().int().min(1).optional(), images: imagesInput, inputSeq: inputSeqParam, followUp: followUpParam, ack: ackParam }
    },
    ({ id, body, replyTo, images, inputSeq, followUp, ack }) =>
      guarded(async () => {
        const t = await board.getTask(id)
        const me = callerRole()
        const allowed = t.assignee === session || (me !== undefined && ['architect', 'task-manager', 'reviewer'].includes(me))
        if (!allowed) throw new Error(`只有任务 ${id} 的负责人、architect、task-manager 与 reviewer 可以留言`)
        const { comment } = await board.addComment(id, session, await attachImages(body, images, ctx.attachmentsDir), { ...(replyTo !== undefined ? { replyTo } : {}), ...(inputSeq !== undefined ? { inputSeq } : {}), ...(ack ? { ack } : {}) })
        return `已在 ${id} 留言 #${comment.n}${comment.replyTo !== undefined ? `（回复 #${comment.replyTo}）` : ''}${markFollowUp(inputSeq, followUp)}`
      })
  )

  server.registerTool(
    'merge_request',
    {
      description:
        '请求合并：任务进入 review。app 会自动安排检查与合并，合并结果也由 app 通知负责人（TK-422）。' +
        '任务关联着开着的讨论（needs-user / answered / discussing）时，负责人必须先在 merge_request 前用 discussion_reply 在其中至少一条里写明结果（调研类：结论摘要、调研文档路径、需要用户决定的事项；其他：一句话说明做了什么；不要改讨论状态），否则会被拒绝；用户留言也都回复之后才能请求合并',
      inputSchema: { taskId: z.string() }
    },
    ({ taskId }) =>
      guarded(async () => {
        // 提交合并前必须处理完用户留言（TK-130）：每条用户留言要有负责人的回复。
        const pending = unhandledUserComments((await board.getTask(taskId)).comments)
        if (pending.length > 0) throw new Error(unhandledCommentsError(taskId, pending))
        // 关联着开着的讨论时，负责人要先在其中一条里回复过（本机看板 D-10 / TK-62）
        // 子任务只是先把主线冲突的解决交上来，自己的内容还没做，不用回复
        const before = await board.getTask(taskId)
        if (ctx.discussionGate && !before.syncFix) await ctx.discussionGate(taskId, 'merge_request')
        // 登记了子仓库的项目：查负责人目录里各子仓库改了什么，有没提交或放错分支的改动就拒绝
        const changes = await ctx.subRepos?.collect(before, session)
        const recorded = changes ?? (before.subRepoChanges !== undefined ? null : undefined)
        const t = await board.updateTask(taskId, session, { status: 'review', ...(recorded !== undefined ? { subRepoChanges: recorded } : {}) })
        await events.append({
          actor: session,
          kind: 'merge_requested',
          ref: taskId,
          text: `请求合并 ${taskId}（分支 ${t.branch ?? '未知'}）`
        })
        if (needsConfirm(t)) return `已提交 ${taskId}：这是尝试性的父任务，app 会先问用户要不要合回；用户答复前不会合并，你不用等，结束本轮即可`
        if (before.syncFix) return `已请求把主工作分支的同步合入父任务 ${t.parentId ?? ''} 的分支；合入后 ${taskId} 会回到执行中，app 会通知你接着做`
        return `已请求合并 ${taskId}${t.parentId ? `（合入父任务 ${t.parentId} 的分支）` : ''}${changes ? `；子仓库改动：${changes.map((c) => `${c.path}（${c.commit.slice(0, 7)}）`).join('、') || '无'}` : ''}`
      })
  )

  server.registerTool(
    'merge_defer',
    {
      description:
        '暂缓合并（仅 reviewer；TK-422）：TK-514 起合并在合并目录（reviewer 自己的 worktree）里进行，发布锁 / 文档锁 / 主工作目录不干净只影响最后的快进，由 merge_result 带 commit 时 app 自动暂缓与重试，一般**不需要**调用本工具；仅在旧流程（直接在主工作目录合并）时使用——新流程（reviewer 的 cwd 是合并目录）下调用本工具不会记录暂缓，app 直接返回新流程的合并引导（TK-46）。旧流程下主工作目录暂时不能合并时调用，任务保持 review。reason：release_lock（存在 flagship-release.lock，发布同步中）/ artifact_lock（存在 flagship-artifact.lock，app 正在写文档）/ dirty（主工作目录有未提交改动、不在主工作分支或正在合并）。app 记下原因并自动检查：锁文件消失或目录恢复干净后，会向 reviewer 注入「合并暂缓的原因已解除，可以继续合并 TK-n」（休眠则先唤醒）；主工作目录不干净超过 30 分钟会通知 architect。不需要再 SendMessage 通知负责人，也不需要自己定时重试',
      inputSchema: { taskId: z.string(), reason: z.enum(['release_lock', 'artifact_lock', 'dirty']), detail: z.string().optional() }
    },
    ({ taskId, reason, detail }) =>
      guarded(async () => {
        if (callerRole() !== 'reviewer') throw new Error('只有 reviewer 可以暂缓合并')
        if (!ctx.deferMerge) throw new Error('当前环境不支持 merge_defer')
        const t = await board.getTask(taskId)
        if (t.status !== 'review') throw new Error(`${taskId} 当前是 ${t.status}，不是待合并（review）状态`)
        const guided = ctx.deferMerge(taskId, reason, detail?.trim() || undefined)
        if (guided !== undefined) return guided // 新流程（reviewer 在自己的 worktree 合并）：不记录暂缓，直接给引导（TK-46）
        await board.updateTask(taskId, session, { note: `合并暂缓：${DEFER_REASON_LABEL[reason]}${detail?.trim() ? `（${detail.trim()}）` : ''}` })
        return `已记录 ${taskId} 合并暂缓（${DEFER_REASON_LABEL[reason]}）；原因解除后 app 会通知你继续合并`
      })
  )

  server.registerTool(
    'archive_plan_set',
    {
      description:
        '提交归档清单（仅 architect；归档前沟通，用户 12-18）：收到「归档请求 AR-n」后，先 guide(topic="archive") 读步骤，在 app 建的「归档准备」讨论里和用户确认后调用。include = 额外打包的路径，cleanup = 归档时删除的路径；每项 {path, reason}，path 用绝对路径（相对路径按主仓库解析，~/ 按 home）。app 按白名单校验，任一项不合格整份拒绝并列出原因：可打包 = 本项目仓库与各 worktree 内任意路径（含被忽略的日志、test-results/ 等）、本项目各会话的 Claude Code 会话记录目录；可清理 = 仓库 / worktree 内被 .gitignore 忽略且不含已跟踪文件的路径、本项目会话记录（必须同时在 include 里）；绝不允许清理已跟踪文件、.git、主仓库目录本身、worktree 根目录（默认就删）、仓库外路径。默认的数据目录、未提交改动、全部 worktree 不用列。没有额外项就传两个空数组。可以重复提交（以最后一次为准）；讨论定论（settled）后 app 弹确认框，讨论已定论时提交会立即弹框',
      inputSchema: {
        requestId: z.string(),
        include: z.array(z.object({ path: z.string(), reason: z.string() })),
        cleanup: z.array(z.object({ path: z.string(), reason: z.string() }))
      }
    },
    ({ requestId, include, cleanup }) =>
      guarded(async () => {
        if (callerRole() !== 'architect') throw new Error('只有 architect 可以提交归档清单')
        if (!ctx.submitArchivePlan) throw new Error('当前环境不支持 archive_plan_set')
        return ctx.submitArchivePlan(requestId.trim(), include, cleanup)
      })
  )

  server.registerTool(
    'stress_run',
    {
      description:
        '压力段（仅 reviewer；D-89 / TK-438）：合并时只跑轻量段；标记了需要压力段的任务合并后进入待跑清单，没有待合并请求时 app 通知你补跑。action=start：开始一次（覆盖当前全部待跑项，返回要执行的命令；已在跑时重新开始）；然后在主工作分支顶端按顺序执行压力段命令；action=finish：上报结果——passed=true 清掉覆盖的待跑项；passed=false 时 failedTests 列出失败用例名，并尽量附 output（输出末尾）、screenshots（截图路径）、note（失败的命令）。失败**不打回、不回滚**：app 对新出现的失败用例自动建 P0 修复任务（已知失败只追加进展），修复并重跑通过前不许发布、阶段不能完成。action=status：正在跑的压力段、待跑清单与修复中的任务（恢复工作时先查）',
      inputSchema: {
        action: z.enum(['start', 'finish', 'status']),
        passed: z.boolean().optional(),
        failedTests: z.array(z.string()).optional(),
        output: z.string().optional(),
        screenshots: z.array(z.string()).optional(),
        note: z.string().optional()
      }
    },
    ({ action, passed, failedTests, output, screenshots, note }) =>
      guarded(async () => {
        if (callerRole() !== 'reviewer') throw new Error('只有 reviewer 可以使用 stress_run')
        if (!ctx.stress) throw new Error('当前环境不支持 stress_run')
        if (action === 'status') return ctx.stress.status()
        if (action === 'start') return ctx.stress.start(session)
        if (passed === undefined) throw new Error('action=finish 时必须给 passed（true / false）')
        return ctx.stress.finish({ passed, ...(failedTests ? { failedTests } : {}), ...(output ? { output } : {}), ...(screenshots ? { screenshots } : {}), ...(note ? { note } : {}) }, session)
      })
  )

  server.registerTool(
    'merge_result',
    {
      description:
        '记录合并结果（app 随后自动通知任务负责人已合并 / 被打回及原因，TK-422）：merged=true 为验证通过（note 为非阻塞的需求一致性意见时会存为任务的审查意见），否则为驳回。' +
        'merged=true 时传 commit = 临时分支 review/TK-n-… 验证通过后的 HEAD（git rev-parse HEAD；TK-514）：app 持锁把主工作分支快进到它并删除临时分支；验证期间主工作分支前进了则拒绝（要在临时分支上合入最新主工作分支后重新验证）；发布锁 / 文档锁 / 主工作目录不干净挡住时记为暂缓，解除后 app 自动快进并记录，不用再调用。' +
        '驳回时用 reason 标明类型：conflict（合并冲突，同时传 conflicts）、checks_failed（合并前检查失败，checkOutput 传失败命令及其输出末尾，超过 8000 字符只保留尾部）、other；传了 conflicts 且未给 reason 时默认 conflict。' +
        '登记了子仓库的项目：merged=true 时 app 先核对任务改过的子仓库都已合入各自的工作分支，缺了就拒绝并写明是哪个；用压缩提交等改变提交号的方式合入、确认内容已在的，传 subRepoWaiver=理由放行（仅 reviewer，理由记进任务进展）',
      inputSchema: {
        taskId: z.string(),
        merged: z.boolean(),
        commit: z.string().optional(),
        conflicts: z.array(z.string()).optional(),
        note: z.string().optional(),
        reason: z.enum(['conflict', 'checks_failed', 'other']).optional(),
        checkOutput: z.string().optional(),
        subRepoWaiver: z.string().optional()
      }
    },
    ({ taskId, merged, commit, conflicts, note, reason, checkOutput, subRepoWaiver }) =>
      guarded(async () => {
        const own = await board.getTask(taskId)
        const waiver = checkedWaiver(own, merged, subRepoWaiver)
        if (own.parentId || own.main) throw new Error(`${taskId} 是${own.main ? '父任务' : '子任务'}，只能由 app 自动合并`)
        if (merged && commit?.trim()) {
          // TK-514：reviewer 在自己的 worktree 验证完，由 app 快进主工作分支
          if (!ctx.landMerge) throw new Error('当前环境不支持由 app 快进（不要传 commit）')
          const t = await board.getTask(taskId)
          if (t.status !== 'review') throw new Error(`${taskId} 当前是 ${t.status}，不是待合并（review）状态`)
          const landing: PendingLanding = { commit: commit.trim(), actor: session, ...(note?.trim() ? { note: note.trim() } : {}), ...(waiver !== undefined ? { subRepoWaiver: waiver } : {}) }
          const r = await ctx.landMerge(taskId, landing)
          if (r.kind === 'invalid') throw new Error(r.message)
          if (r.kind === 'stale') throw new Error(staleLandingText(r.main, r.files))
          if (r.kind === 'blocked') {
            await board.updateTask(taskId, session, { note: `验证通过，主工作分支快进暂缓：${r.detail}（原因解除后 app 自动快进到 ${landing.commit.slice(0, 7)} 并记录合并结果）` })
            return `${taskId} 已验证通过，但主工作分支暂时不能快进（${r.detail}）。app 已记为暂缓，原因解除后自动快进并通知负责人；你不需要再调用 merge_result，临时分支保留到快进完成，可以继续处理下一个任务`
          }
          const detail = await recordMerged({ board, events }, session, { taskId, mergeCommit: r.commit, ...(note ? { note } : {}), ...(waiver !== undefined ? { subRepoWaiver: waiver } : {}) })
          return `${detail}（主工作分支已快进到 ${r.commit.slice(0, 7)}${r.removed.length > 0 ? `，已删除临时分支 ${r.removed.join('、')}` : ''}）`
        }
        const rejection: Rejection | undefined = merged
          ? undefined
          : {
              reason: resolveRejectionReason(reason, conflicts),
              at: new Date().toISOString(),
              ...(conflicts && conflicts.length > 0 ? { conflicts } : {}),
              ...(note?.trim() ? { note: note.trim() } : {}),
              ...(checkOutput?.trim() ? { checkOutput: truncateCheckOutput(checkOutput) } : {})
            }
        if (merged) await assertSubReposMerged(own, waiver)
        const mergeCommit = merged ? await ctx.resolveMergeCommit?.().catch(() => undefined) : undefined
        await board.updateTask(taskId, session, {
          status: merged ? 'merged' : 'rejected',
          ...(mergeCommit ? { mergeCommit } : {}),
          conflicts: merged ? [] : (conflicts ?? []),
          note: withWaiver(note, waiver),
          ...(waiver !== undefined ? { subRepoWaiver: waiver } : {}),
          ...(rejection ? { lastRejection: rejection } : {}),
          ...(merged && note?.trim() ? { reviewNote: note.trim() } : {})
        })
        const detail = merged
          ? `已合并 ${taskId}`
          : `合并 ${taskId} 被驳回，冲突文件：${(conflicts ?? []).join(', ') || '无'}`
        await events.append({ actor: session, kind: 'merge_result', ref: taskId, text: detail })
        return detail
      })
  )

  /** 本会话对应的角色名（memory 按角色存）。 */
  const roleOfSession = (): string => {
    const role = Object.entries(ctx.sessionNames).find(([, name]) => name === session)?.[0]
    if (!role) throw new Error(`无法确定会话 ${session} 的角色`)
    return role
  }

  const formatMemory = (m: { content: string; version: string; updatedBy?: string; updatedAt?: string }): string =>
    `version: ${m.version}${m.updatedBy ? `\n最后修改：${m.updatedBy}${m.updatedAt ? `（${m.updatedAt}）` : ''}` : ''}\n\n${m.content === '' ? '（空）' : m.content}`

  server.registerTool(
    'memory_get',
    { description: '读取你自己的专属 memory 全文与 version（改写前先读，memory_update 需要这个 version）' },
    () => guarded(async () => formatMemory(await ctx.memory.read(roleOfSession())))
  )

  server.registerTool(
    'memory_append',
    {
      description:
        '往你的专属 memory 追加一条（自动加时间戳）。用于记录用户或其他会话给你的持久性指令与偏好、被纠正过的做法、项目约定；不要记一次性任务细节、代码结构或 git 历史。文件上限 16KB，超出时先用 memory_update 整理',
      inputSchema: { note: z.string().min(1) }
    },
    ({ note }) =>
      guarded(async () => {
        const role = roleOfSession()
        const m = await ctx.memory.append(role, note, session)
        await events.append({ actor: session, kind: 'memory_updated', ref: role, text: `追加 memory：${note.trim().split('\n')[0].slice(0, 60)}` })
        ctx.onMemoryChanged?.(role)
        return `已记入 memory（version: ${m.version}）`
      })
  )

  server.registerTool(
    'memory_update',
    {
      description:
        '整体改写你的专属 memory（整理、去重、删除过时或冲突的条目）。version 必须是最近一次 memory_get 返回的值；不符说明 memory 刚被改过（可能是用户在界面编辑），会拒绝并返回当前内容，请据此重新整理',
      inputSchema: { content: z.string(), version: z.string().min(1) }
    },
    ({ content, version }) =>
      guarded(async () => {
        const role = roleOfSession()
        try {
          const m = await ctx.memory.update(role, content, version, session)
          await events.append({ actor: session, kind: 'memory_updated', ref: role, text: '整理 memory（改写）' })
          ctx.onMemoryChanged?.(role)
          return `已更新 memory（version: ${m.version}）`
        } catch (e) {
          if (e instanceof MemoryConflictError) throw new Error(`${e.message}\n\n当前内容（version: ${e.current.version}）：\n${e.current.content || '（空）'}`, { cause: e })
          throw e
        }
      })
  )

  server.registerTool(
    'message_to_user',
    {
      description: '向用户发布一条 markdown 消息（仅知会 / 汇报进展，也用来直接回答只读的简单问题）；需要用户回答或决策的事不要用它，改用 question_to_user。回应带 [input #n] 的用户消息时传 inputSeq=n',
      inputSchema: { markdown: z.string(), inputSeq: inputSeqParam, followUp: followUpParam, ack: ackParam }
    },
    ({ markdown, inputSeq, followUp, ack }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        await events.append({ actor: session, kind: 'message_to_user', text: markdown, ...(inputSeq !== undefined ? { inputSeq } : {}), ...(ack ? { ack } : {}) })
        return `已发送给用户${markFollowUp(inputSeq, followUp)}`
      })
  )

  server.registerTool(
    'question_to_user',
    {
      description:
        `向用户提问：新建一个 needs-user 讨论（进入右栏讨论列表并置顶）并在时间线显示提问卡片；用户的答复走讨论回复流程，由 ${direct ? 'app 直接' : 'triage '}转给讨论订阅者（你自动是订阅者）。body 是讨论主题，只写核心内容；有选择题时用 questions 结构化提问——服务端另起一条「提问评论」（界面渲染成可点选的表单，支持单选 / 多选 / 文本，回答后自动收起），不会放进主题，不要只写“回复编号”；options 是旧参数（≥2 项时自动转成一道单选题）。问题属于已有讨论（先看 discussion_list / 任务关联的讨论）时改用 discussion_reply(status="needs-user", questions=…)；没有相关讨论时，仅当「独立、一张表单问完、答完不再追问」才传 quick=true（确认类，定论后立即归档），拿不准不要标`,
      inputSchema: { title: z.string().min(1), body: z.string(), options: z.array(z.string()).optional(), questions: formQuestions.optional().describe(QUESTIONS_HELP), images: imagesInput, quick: z.boolean().optional().describe(QUICK_HELP), inputSeq: inputSeqParam, followUp: followUpParam }
    },
    ({ title, body, options, questions, images, quick, inputSeq, followUp }) =>
      guarded(async () => {
        assertFollowUp(inputSeq, followUp)
        const split = splitQuestionBody(body, options, questions)
        const d = await board.createDiscussion({ title, body: await attachImages(split.topic, images, ctx.attachmentsDir), needsUser: true, createdBy: session, ...(quick ? { quick: true } : {}), ...(split.questionEntry ? { questionEntry: split.questionEntry } : {}) })
        await events.append({ actor: session, kind: 'question_to_user', ref: d.id, text: title, ...(inputSeq !== undefined ? { inputSeq } : {}) })
        return `已向用户提问（讨论 ${d.id}），等待答复；用户回复后会${direct ? '由 app 直接' : '经 triage '}转给你${markFollowUp(inputSeq, followUp)}`
      })
  )

  server.registerTool(
    'post_to_user',
    {
      description: '【已废弃】等同 message_to_user，仅为兼容尚未重启的旧会话；请改用 message_to_user（知会）或 question_to_user（提问）',
      inputSchema: { markdown: z.string() }
    },
    ({ markdown }) =>
      guarded(async () => {
        await events.append({ actor: session, kind: 'message_to_user', text: markdown })
        return '已发送给用户'
      })
  )

  const requireTriage = (tool: string): void => {
    if (callerRole() !== 'triage') throw new Error(`只有 triage 可以调用 ${tool}`)
  }

  server.registerTool(
    'project_peers',
    {
      description:
        '（triage / architect）triage：列出其他已打开项目的名称、slug、目标摘要，用来给 input_move 选目标项目。architect：列出可联系的其他项目及运行状态（运行中才能 project_ask）。没有时返回空'
    },
    () =>
      guarded(async () => {
        if (callerRole() === 'architect') {
          const list = (await ctx.crossProject?.peers()) ?? []
          if (list.length === 0) return '（没有其他项目）'
          return list.map((p) => `- ${p.name}（slug: ${p.slug}）${p.running ? '运行中' : '未运行'}\n  目标：${p.goal}`).join('\n')
        }
        requireTriage('project_peers')
        const peers = ctx.projectPeers?.() ?? []
        if (peers.length === 0) return '（没有其他已打开的项目）'
        return peers
          .map((p) => `- ${p.name}（slug: ${p.slug}）\n  目标：${p.goal}`)
          .join('\n')
      })
  )

  registerCrossProjectTools(server, ctx, callerRole)
  registerResourceTools(server, ctx, callerRole)

  server.registerTool(
    'input_move',
    {
      description:
        '（仅 triage）把用户输入 #inputSeq 移到另一个已打开项目（project 为 slug 或项目名）：原项目标记已移走，目标项目的 triage 会收到原文。只在用户明确选了"移到 <项目>"之后调用',
      inputSchema: { inputSeq: z.number().int().positive(), project: z.string() }
    },
    ({ inputSeq, project }) =>
      guarded(async () => {
        requireTriage('input_move')
        if (!ctx.moveInput) throw new Error('当前环境不支持移动用户输入')
        const peer = ctx.projectPeers?.().find((p) => p.slug === project || p.name === project)
        if (!peer) throw new Error(`项目 ${project} 不是已打开的其他项目（可用 project_peers 查看）`)
        return ctx.moveInput(inputSeq, peer.slug)
      })
  )

  server.registerTool(
    'input_handoff',
    {
      description:
        '（除 triage 外的会话可用）把你收到的用户输入 #inputSeq 转交给更合适的会话（to：W-n、显示名、角色名或会话名；通常是 architect）。适用于：收到的消息超出你的职责范围、或依据你手头的记录不足以回答（不要猜）。app 会把用户原文连同「由你转交、原因」直接投递给目标，时间线上给用户消息补一个转发角标，并把纠错经验反馈给 triage。只能转交你自己收到的输入（triage 转给你的、或用户 @ 你的）；转交后不要再自己回答用户',
      inputSchema: { inputSeq: z.number().int().positive(), to: z.string(), reason: z.string().min(1) }
    },
    ({ inputSeq, to, reason }) =>
      guarded(async () => {
        const me = callerRole()
        if (me === undefined) throw new Error('未知的调用者会话')
        if (me === 'triage') throw new Error('triage 不能调用 input_handoff（请直接用 SendMessage + route_note 转发）')
        if (!ctx.deliverToSession) throw new Error('当前环境不支持转交用户输入')
        const targetRole = resolveRole(to)
        if (targetRole === me) throw new Error('不能转交给自己')
        if (targetRole === 'triage') throw new Error('不能把输入转交回 triage')
        const all = await events.list()
        const input = all.find((e) => e.seq === inputSeq && e.kind === 'user_input')
        if (!input) throw new Error(all.some((e) => e.seq === inputSeq && e.actor === 'user' && ['discussion_replied', 'task_commented'].includes(e.kind)) ? `#${inputSeq} 是用户在讨论或任务里说的话，不能转交：在原处答复，需要别的会话处理就用 SendMessage` : `找不到用户输入 #${inputSeq}`)
        // 只能转交自己收到的输入：triage 的 route_note（或此前的转交）记录里目标是我，或用户直接 @ 了我
        const received = (input.mentions ?? []).includes(session) || (input.deliveredTo ?? []).some((d) => d.session === session) || all.some((e) => e.kind === 'routed' && e.inputSeq === inputSeq && parseRoute(e).target === session)
        if (!received) throw new Error(`用户输入 #${inputSeq} 不是转给你的，不能转交（triage 的 route_note 还没落账时，稍后重试）`)
        const targetName = ctx.sessionNames[targetRole]
        if (targetName === undefined) throw new Error(`会话 ${to} 不存在`)
        // 去重：已经转交过给同一目标则不再重复投递
        if (all.some((e) => e.kind === 'routed' && e.inputSeq === inputSeq && e.actor === session && parseRoute(e).target === targetName)) throw new Error(`#${inputSeq} 已经转交给 ${targetName}`)
        const original = `${input.text}${attachmentSection(input.attachments)}`
        ctx.deliverToSession(targetRole, `handoff:${inputSeq}:${me}:${targetRole}`, handoffMessage(me, reason, original))
        await events.append({ actor: session, kind: 'routed', text: `→ ${targetName}: 由 ${me} 转交，原因：${reason}`, inputSeq })
        await events.append(buildMisrouteEvent(session, { inputSeq, from: me, to: targetRole, reason, text: input.text }))
        ctx.notifyTriage?.(handoffFeedback(inputSeq, me, targetRole, reason))
        return `已把用户输入 #${inputSeq} 转交给 ${targetName}${direct ? '' : '；已反馈给 triage'}。不要再自己回答用户。`
      })
  )

  server.registerTool(
    'route_note',
    {
      description:
        'triage 记录转发给其他会话的摘要；inputSeq 是被转发的用户输入编号（注入消息首行 [input #n] 里的 n），ref 是转发的讨论 id（如 D-2）',
      inputSchema: {
        target: z.string(),
        summary: z.string(),
        inputSeq: z.number().int().positive().optional(),
        ref: z.string().optional()
      }
    },
    ({ target, summary, inputSeq, ref }) =>
      guarded(async () => {
        await events.append({
          actor: session,
          kind: 'routed',
          text: `→ ${target}: ${summary}`,
          ...(ref ? { ref } : {}),
          ...(inputSeq !== undefined ? { inputSeq } : {})
        })
        return '已记录转发'
      })
  )
}

/** 挂起摘要：正在等什么 + 已满足的条件（TK-283）。 */
function blockedSummary(t: Task, tasks: readonly Task[], discussions: readonly Discussion[]): string {
  const st = waitingStatus(t, tasks, discussions)
  const waiting = waitingText(t, { tasks, discussions })
  const done = [...st.doneTasks, ...st.doneDiscussions]
  return `等待 ${waiting || '（无）'}${done.length > 0 ? `；已满足：${done.join('、')}` : ''}`
}
