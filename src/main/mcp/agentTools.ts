import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { AGENT_REQUEST_TTL_MS, agentOpLine, agentResultMessage, type AgentLevel, type AgentOp } from '../../shared/agentControl'
import { labelOfSessionName, resolveSession, sessionLabel } from '../../shared/workerIdentity'
import type { ProjectConfig } from '../../shared/types'
import type { AgentControlService } from '../agentControl/agentControlService'
import { planSessionUpdate, SESSION_UPDATE_TOOL } from '../agentControl/sessionUpdate'
import { PROJECT_UPDATE_TOOL, planProjectUpdate } from '../agentControl/projectUpdate'
import { APP_SETTINGS_TOOL, MODEL_UPSERT_TOOL, planAppSettingsUpdate, planModelUpsert, type ModelUpsertInput } from '../agentControl/settingsTools'
import {
  PROJECT_ARCHIVE_TOOL,
  PROJECT_CLOSE_TOOL,
  PROJECT_CREATE_TOOL,
  RESTART_ALL_TOOL,
  SECRET_SET_TOOL,
  WORKER_ADD_TOOL,
  WORKER_REMOVE_TOOL,
  planProjectArchive,
  planProjectClose,
  planProjectCreate,
  planRestartAll,
  planSecretSet,
  planWorkerAdd,
  planWorkerRemove,
  type ProjectCreateInput
} from '../agentControl/miscTools'
import type { AgentWriteDeps } from '../controller/agentControlOps'
import { MODEL_SLOTS } from '../../shared/modelProfiles'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/**
 * agent 操控 Flagship 的 MCP 工具（D-67 / TK-356）。写入类工具：
 * - 调用方校验：只有 architect；只能改调用者所在的项目（创建新项目除外）——不满足直接拒绝，不进入确认；
 * - 生成待确认请求 C-n 后立即返回；用户在界面允许后由 app 执行，结果以 `[flagship-event] C-n …` 注入调用会话；
 * - R1 在免确认授权期内直接执行，结果同步返回。
 * 工具与级别见 docs/requirements/agent-control.md §3；R3（读取密钥明文、删除项目数据 / worktree / 分支、向其他终端写入、发布）故意不提供工具。
 */

export interface AgentToolContext {
  project: ProjectConfig
  session: string
  sessionNames: Record<string, string>
  agentControl?: AgentControlService
  /** 写入类工具的读写依赖（main 提供） */
  agentWrite?: AgentWriteDeps
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

async function guarded(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: await fn() }] }
  } catch (e) {
    return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
  }
}

/** 写入类工具的调用方校验：只有 architect；project 参数（可选）只能是本项目 */
export function assertAgentWriter(ctx: AgentToolContext, project: string | undefined): void {
  const role = Object.entries(ctx.sessionNames).find(([, name]) => name === ctx.session)?.[0]
  if (role !== 'architect') throw new Error('仅 architect 可用：修改 Flagship 配置的工具只对 architect 开放')
  if (project !== undefined && project.trim() !== '' && project !== ctx.project.slug && project !== ctx.project.name) {
    throw new Error(`只能修改你所在的项目（${ctx.project.name}），不能修改项目 ${project}`)
  }
}

const reasonParam = z.string().trim().min(1).describe('为什么要改（必填，显示在用户的确认弹窗里）')
const projectParam = z.string().optional().describe('目标项目（slug 或名字）；缺省 = 你所在的项目。只能是你所在的项目')

export function registerAgentTools(server: McpServer, ctx: AgentToolContext): void {
  /** 提交请求并组织返回文本 */
  const submit = async (tool: string, level: AgentLevel, ops: AgentOp[], reason: string): Promise<string> => {
    const svc = ctx.agentControl
    if (!svc) throw new Error('当前环境不支持 agent 操控')
    const callerLabel = labelOfSessionName(ctx.session, ctx.project.sessions, ctx.sessionNames)
    const r = await svc.submit({ caller: ctx.session, callerLabel, tool, level, ops, reason })
    if (r.status !== 'pending') return agentResultMessage(r).replace(/^\[flagship-event\] /, '')
    return [
      `已提交 ${r.id}（${tool}，${level}），等用户在界面确认：`,
      ...r.ops.map((op) => `- ${agentOpLine(op)}`),
      `用户允许后由 app 执行，你不用再调用；结果（允许并执行 / 拒绝 / 作废 / 失败）会以 \`${FLAGSHIP_EVENT} ${r.id} …\` 通知你。${Math.round(AGENT_REQUEST_TTL_MS / 60_000)} 分钟内没有处理会作废。现在请结束本轮，不要轮询。`
    ].join('\n')
  }

  server.registerTool(
    SESSION_UPDATE_TOOL,
    {
      description:
        '修改本项目某个会话的设置（R1，需用户在界面确认后由 app 执行；仅 architect）：displayName 显示名（只有 W-n 会话有）、contextLimit context 上限（tokens；绑定槽位的会话不传 = 跟随槽位，传 null = 清除会话设置回到跟随槽位）、disabled 临时禁用 / 启用 worker（until = 自动恢复时间 ISO，可选）、model / modelProvider、profileSlot（Profile 槽位绑定，null = 写死模型）、tier（worker 档位）。只传要改的字段；与当前值相同的忽略。立即返回待确认编号 C-n，结果以 [flagship-event] C-n 通知，发起后结束本轮。session 为 W-n、显示名、角色名或会话名',
      inputSchema: {
        session: z.string().min(1),
        displayName: z.string().optional(),
        contextLimit: z.number().int().positive().nullable().optional().describe('context 上限（tokens）；不传 = 跟随槽位，传 null = 清除会话设置回到跟随槽位'),
        disabled: z.boolean().optional(),
        until: z.string().optional(),
        model: z.string().min(1).optional(),
        modelProvider: z.string().min(1).optional(),
        profileSlot: z.enum(MODEL_SLOTS).nullable().optional().describe('绑定的模型 Profile 槽位；null = 写死模型（解除绑定）'),
        tier: z.enum(['H', 'M', 'L']).nullable().optional().describe('worker 档位；null = 清除（按模型自动推断）'),
        reason: reasonParam,
        project: projectParam
      }
    },
    ({ session, displayName, contextLimit, disabled, until, model, modelProvider, profileSlot, tier, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        const deps = ctx.agentWrite?.session
        if (!deps) throw new Error('当前环境不支持修改会话设置')
        const hit = resolveSession(session, ctx.project.sessions, ctx.sessionNames)
        if (!hit) {
          const avail = ctx.project.sessions.map((x) => (x.workerId !== undefined ? sessionLabel(x) : x.role)).join('、')
          throw new Error(`未知的会话：${session}（可用：${avail}）`)
        }
        const ops = await planSessionUpdate(deps, hit.role, {
          ...(displayName !== undefined ? { displayName } : {}),
          ...(contextLimit !== undefined ? { contextLimit } : {}),
          ...(disabled !== undefined ? { disabled } : {}),
          ...(until !== undefined ? { until } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(modelProvider !== undefined ? { modelProvider } : {}),
          ...(profileSlot !== undefined ? { profileSlot } : {}),
          ...(tier !== undefined ? { tier } : {})
        })
        return submit(SESSION_UPDATE_TOOL, 'R1', ops, reason)
      })
  )

  const need = (): AgentWriteDeps => {
    if (!ctx.agentWrite) throw new Error('当前环境不支持 agent 写入类工具')
    return ctx.agentWrite
  }
  // 合并前检查（TK-421）：形状在这里声明，细节（单行、条数、重名等）由 normalizeMergeChecks 校验
  const mergeChecksParam = z.object({
    commands: z.array(z.string()),
    tiers: z.array(z.object({ name: z.string(), when: z.array(z.string()).min(1), commands: z.array(z.string()) })).optional(),
    full: z
      .object({ commands: z.array(z.object({ run: z.string(), retry: z.string().optional() })).min(1), nightly: z.boolean().optional(), nightlyAt: z.string().optional(), autoRelease: z.boolean().optional() })
      .optional(),
    verify: z
      .object({ enabled: z.boolean().optional(), required: z.array(z.string()), groups: z.array(z.object({ name: z.string(), files: z.array(z.string()), run: z.string() })), reference: z.string().optional(), slot: z.enum(MODEL_SLOTS).optional() })
      .optional(),
    notes: z.string().optional(),
    quick: z.object({ commands: z.array(z.string()).optional(), testCommand: z.string().optional(), testFiles: z.array(z.string()).optional() }).optional()
  })
  const MERGE_CHECKS_DESC =
    'R2：合并前检查，写进 reviewer / worker 提示词。commands = 默认档命令（按顺序，任一失败打回）；tiers = 分档（改动文件全部命中 when 里的 glob 时改用该档 commands，按顺序取第一个命中的；commands 为空 = 该档不跑检查）；full = 全量测试（由 app 在单独的目录里测主工作分支，阶段完成前自动跑，也可以手动开始）：commands 至少一条，run 是命令，retry（可选）是只重跑失败测试的命令，{files} 换成失败的测试文件，不填就重跑整条命令；nightly=true 每晚自动跑，默认关闭；nightlyAt 是时间 HH:mm（本机时区），默认 20:00；verify = 合并前验证（要先打开 appMerge）：任务请求合并后，验证 agent 按改动选测试，由 app 在单独的目录里运行；enabled=true 打开，默认关闭；required 是验证通过后合并时仍要跑的命令（lint、类型检查等）；groups 是可选的测试：name 名称、files 哪些文件是测试（glob）、run 运行选中文件的命令（要有 {files}）；reference（可选）是列出现有规则会选哪些测试的命令，输出每行一个文件；slot（可选）是模型槽位，默认 reviewer；notes = 补充说明；quick = 小改动直改的检查（由 app 执行）：commands 直改检查、testCommand 运行单元测试的命令、testFiles 哪些文件是单元测试（glob，不填按常见写法），命令里的 {files} 换成相关文件，不能放在引号里；只设 quick 或 full 时 commands 可为空数组。整体替换，改一项时把其余的一起传。null = 清除（回退读仓库 CLAUDE.md）'
  const COMMON = '需用户在界面确认后由 app 执行（仅 architect）；立即返回待确认编号 C-n，结果以 [flagship-event] C-n 通知，发起后结束本轮。'

  server.registerTool(
    PROJECT_UPDATE_TOOL,
    {
      description: `修改本项目设置（R1；含 worktreeSetup、mergeChecks、appMerge、pushAfterMerge 或 subRepos 时整个请求为 R2，因为它们会执行命令或把代码推到远端）。${COMMON}只传要改的字段，null = 清除该设置，与当前值相同的忽略。`,
      inputSchema: {
        name: z.string().optional(),
        goal: z.string().optional(),
        releaseBranch: z.string().nullable().optional(),
        icon: z.union([z.object({ kind: z.literal('library').optional(), name: z.string(), color: z.string() }), z.object({ kind: z.literal('file'), path: z.string() })]).nullable().optional(),
        themeColor: z.string().nullable().optional().describe('#rrggbb'),
        extraPrompts: z.record(z.string(), z.string().optional()).nullable().optional().describe('各角色附加提示词：common / worker / 角色名 → markdown'),
        autoHibernate: z.object({ enabled: z.boolean().optional(), idleMin: z.number().int().positive().optional() }).nullable().optional(),
        modelProfile: z.string().nullable().optional(),
        worktreeSetup: z.object({ command: z.string().min(1), timeoutSec: z.number().int().positive().optional() }).nullable().optional().describe('R2：新建 worktree 后执行的命令'),
        mergeChecks: mergeChecksParam.nullable().optional().describe(MERGE_CHECKS_DESC),
        directToArchitect: z.boolean().nullable().optional().describe('「消息直达 Architect」：true = 停用 triage 与 task-manager，用户消息直接送给 architect'),
        appMerge: z.boolean().nullable().optional().describe('R2：「app 自动合并」：true = 停用 reviewer，由 app 在本机合并并执行合并检查；必须先设置 mergeChecks，合并后还要部署或验证的项目不适合打开。有子仓库的项目一律由 app 合并，这一项不起作用'),
        pushAfterMerge: z.boolean().nullable().optional().describe('R2：「合入后推送工作分支」：true = 任务合入主工作分支后，app 把主仓库和全部子仓库的工作分支推到远端（不强制推送）；缺省关闭'),
        subRepos: z.array(z.object({ path: z.string().min(1), checks: z.union([z.array(z.string()), z.literal('none')]).optional(), landing: z.enum(['merge', 'rebase']).optional(), remote: z.string().optional() })).nullable().optional().describe('R2：子仓库列表，整体替换，改一项时把其余的一起传（先用 flagship_project_get 读）。path = 相对仓库目录的路径；checks = 改了它的任务合并时在它目录里依次执行的检查命令，"none" = 明确不需要检查；landing = 合入方式，缺省 merge，不允许合并提交的仓库用 rebase；remote = 用哪个远端，缺省 origin。改了它而没有设 checks 的任务会等着，设好后自动继续。自动找到的子仓库都在列表里、不能去掉；可以加更深目录里的（必须是独立的 git 仓库，不能是 submodule），加的可以去掉。工作分支一律和主工作分支同名，不能单独设置'),
        reason: reasonParam,
        project: projectParam
      }
    },
    ({ reason, project, ...input }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        const patch = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))
        const { ops, level } = planProjectUpdate(need().project, patch)
        return submit(PROJECT_UPDATE_TOOL, level, ops, reason)
      })
  )

  server.registerTool(
    WORKER_ADD_TOOL,
    {
      description: `新增 worker（R1）。${COMMON}model / modelProvider 必填（绑定 profileSlot 时由槽位决定，但仍需给回退值）；name 缺省自动命名；contextLimit 不传 = 跟随槽位（槽位缺省 400k）。`,
      inputSchema: {
        model: z.string().min(1),
        modelProvider: z.string().min(1),
        name: z.string().optional(),
        tier: z.enum(['H', 'M', 'L']).optional(),
        contextLimit: z.number().int().positive().optional().describe('context 上限（tokens）；不传 = 跟随槽位（槽位缺省 400k）'),
        profileSlot: z.enum(MODEL_SLOTS).optional(),
        reason: reasonParam,
        project: projectParam
      }
    },
    ({ reason, project, ...input }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        const clean = { model: input.model, modelProvider: input.modelProvider, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.tier ? { tier: input.tier } : {}), ...(input.contextLimit !== undefined ? { contextLimit: input.contextLimit } : {}), ...(input.profileSlot ? { profileSlot: input.profileSlot } : {}) }
        return submit(WORKER_ADD_TOOL, 'R1', await planWorkerAdd(need().misc, clean), reason)
      })
  )

  server.registerTool(
    WORKER_REMOVE_TOOL,
    {
      description: `删除 worker（R2，始终逐次确认）：停止会话并移出配置，worktree 与分支保留；有未完成任务的 worker 不能删。${COMMON}worker 为 W-n、显示名、角色名或会话名。`,
      inputSchema: { worker: z.string().min(1), reason: reasonParam, project: projectParam }
    },
    ({ worker, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        const hit = resolveSession(worker, ctx.project.sessions, ctx.sessionNames)
        if (!hit) throw new Error(`未知的会话：${worker}`)
        return submit(WORKER_REMOVE_TOOL, 'R2', await planWorkerRemove(need().misc, hit.role), reason)
      })
  )

  server.registerTool(
    PROJECT_CREATE_TOOL,
    {
      description: `新建项目（R2，始终逐次确认；唯一可以操作其他项目的工具）：对已有 git 仓库建项目，会建 worktree、拉起会话并持续产生费用。新项目属于另一个项目，你之后不能再改它，所以请一次带齐初始配置。worktreeRoot 缺省为 ~/.flagship/worktrees/<slug>；sessions 缺省为默认会话组；给 modelProfile 时会话按槽位绑定。新项目在后台运行，用户从项目列表打开。${COMMON}`,
      inputSchema: {
        slug: z.string().min(1),
        name: z.string().min(1),
        repoPath: z.string().min(1).describe('已有 git 仓库的绝对路径'),
        mainBranch: z.string().min(1),
        goal: z.string(),
        worktreeRoot: z.string().optional(),
        releaseBranch: z.string().optional(),
        icon: z.union([z.object({ kind: z.literal('library').optional(), name: z.string(), color: z.string() }), z.object({ kind: z.literal('file'), path: z.string() })]).optional(),
        themeColor: z.string().optional(),
        modelProfile: z.string().optional(),
        worktreeSetup: z.object({ command: z.string().min(1), timeoutSec: z.number().int().positive().optional() }).optional(),
        mergeChecks: mergeChecksParam.optional().describe(MERGE_CHECKS_DESC),
        sessions: z.array(z.object({ role: z.string(), model: z.string(), cwd: z.enum(['repo', 'worktree', 'integration']), modelProvider: z.string() }).passthrough()).optional(),
        createMainBranchFrom: z.string().optional().describe('主工作分支本地和远端都不存在时从该分支创建；远端已有时直接用远端的'),
        remote: z.string().optional().describe('主仓库用哪个远端查主工作分支，缺省 origin'),
        useLastFetch: z.boolean().optional().describe('连不上远端时按上次拉取的结果继续；只在用户明确同意时传'),
        reason: reasonParam
      }
    },
    ({ reason, ...input }) =>
      guarded(async () => {
        assertAgentWriter(ctx, undefined)
        const clean = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as unknown as ProjectCreateInput
        return submit(PROJECT_CREATE_TOOL, 'R2', await planProjectCreate(need().misc, clean), reason)
      })
  )

  server.registerTool(
    PROJECT_CLOSE_TOOL,
    {
      description: `停止本项目（R2，始终逐次确认）：停止全部会话，窗口一起关闭，数据保留，下次打开可接着做。你自己的会话也会停止，不会收到结果通知。${COMMON}`,
      inputSchema: { reason: reasonParam, project: projectParam }
    },
    ({ reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        return submit(PROJECT_CLOSE_TOOL, 'R2', planProjectClose(need().misc), reason)
      })
  )

  server.registerTool(
    PROJECT_ARCHIVE_TOOL,
    {
      description: `归档 / 取消归档本项目（R2，始终逐次确认）：归档会先停止项目（你自己的会话也会停止），再打包项目数据、删除全部 worktree（未提交改动先打包保存，恢复时放回）以释放磁盘空间，可恢复（D-69）；确认弹窗会展示预检结果。${COMMON}archived 缺省 true。`,
      inputSchema: { archived: z.boolean().optional(), reason: reasonParam, project: projectParam }
    },
    ({ archived, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        return submit(PROJECT_ARCHIVE_TOOL, 'R2', await planProjectArchive(need().misc, archived ?? true), reason)
      })
  )

  server.registerTool(
    RESTART_ALL_TOOL,
    {
      description: `重启本项目全部会话（R2，始终逐次确认）；你自己的会话最后重启。${COMMON}fresh = 以新会话重启（不恢复对话历史）；onlyIdle = 跳过忙碌的会话。`,
      inputSchema: { fresh: z.boolean().optional(), onlyIdle: z.boolean().optional(), reason: reasonParam, project: projectParam }
    },
    ({ fresh, onlyIdle, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        return submit(RESTART_ALL_TOOL, 'R2', planRestartAll(need().misc, { ...(fresh ? { fresh } : {}), ...(onlyIdle ? { onlyIdle } : {}) }), reason)
      })
  )

  server.registerTool(
    APP_SETTINGS_TOOL,
    {
      description: `修改应用设置（R2，始终逐次确认，全局生效）：settings 是「设置键 → 新值」，null = 恢复默认。可改的键：自动更新 / 通知 / 巡检间隔 / 终端 / 派单并发 / 会话环境等；Model Provider / Profile 用 flagship_model_upsert，密钥用 flagship_secret_set，claudePath 等不开放。${COMMON}`,
      inputSchema: { settings: z.record(z.string(), z.unknown()), reason: reasonParam, project: projectParam }
    },
    ({ settings, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        return submit(APP_SETTINGS_TOOL, 'R2', planAppSettingsUpdate(need().settings, settings), reason)
      })
  )

  server.registerTool(
    MODEL_UPSERT_TOOL,
    {
      description: `新建 / 修改 / 删除 Model Provider、模型 Profile、智能 Profile，以及默认 Provider / Profile（R2，始终逐次确认；Provider 的 base URL 变更会在确认弹窗里红色标出）。providers 的 set 只放非敏感值，token 类变量只登记在 secretKeys，值用 flagship_secret_set 写。各项值为 null = 删除。${COMMON}`,
      inputSchema: {
        providers: z.record(z.string(), z.object({ set: z.record(z.string(), z.string()).optional(), clear: z.array(z.string()).optional(), secretKeys: z.array(z.string()).optional() }).nullable()).optional(),
        profiles: z.record(z.string(), z.record(z.string(), z.object({ model: z.string(), modelProvider: z.string() })).nullable()).optional(),
        smartProfiles: z.record(z.string(), z.unknown()).optional(),
        defaultModelProvider: z.string().nullable().optional(),
        defaultModelProfile: z.string().nullable().optional(),
        reason: reasonParam,
        project: projectParam
      }
    },
    ({ reason, project, ...input }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        return submit(MODEL_UPSERT_TOOL, 'R2', planModelUpsert(need().settings, input as ModelUpsertInput), reason)
      })
  )

  server.registerTool(
    SECRET_SET_TOOL,
    {
      description: `写入密钥到加密密钥库（R2，始终逐次确认）：只写不读，确认弹窗、时间线、日志、返回值里都没有值，只显示变量名与长度。值只在 app 内存里停留，app 重启或超过约 40 分钟后失效需重新发起。${COMMON}`,
      inputSchema: { name: z.string().min(1).describe('变量名，如 GLM_TOKEN'), value: z.string().min(1), reason: reasonParam, project: projectParam }
    },
    ({ name, value, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        return submit(SECRET_SET_TOOL, 'R2', planSecretSet(need().misc, name, value), reason)
      })
  )
}
