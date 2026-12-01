import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { AGENT_REQUEST_TTL_MS, agentOpLine, agentResultMessage, type AgentLevel, type AgentOp } from '../../shared/agentControl'
import { labelOfSessionName, resolveSession, sessionLabel } from '../../shared/workerIdentity'
import type { ProjectConfig } from '../../shared/types'
import type { AgentControlService } from '../agentControl/agentControlService'
import { planSessionUpdate, SESSION_UPDATE_TOOL, type SessionUpdateDeps } from '../agentControl/sessionUpdate'

/**
 * agent 操控 Flagship 的 MCP 工具（D-67 / TK-356）。写入类工具：
 * - 调用方校验：只有 architect；只能改调用者所在的项目（创建新项目除外）——不满足直接拒绝，不进入确认；
 * - 生成待确认请求 C-n 后立即返回；用户在界面允许后由 app 执行，结果以 `[flagship-event] C-n …` 注入调用会话；
 * - R1 在免确认授权期内直接执行，结果同步返回。
 * 本任务只实现 R1 示范工具 flagship_session_update，其余工具由后续任务按同一框架补齐。
 */

export interface AgentToolContext {
  project: ProjectConfig
  session: string
  sessionNames: Record<string, string>
  agentControl?: AgentControlService
  /** flagship_session_update 的读写依赖（main 提供） */
  sessionUpdate?: SessionUpdateDeps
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
      `用户允许后由 app 执行，你不用再调用；结果（允许并执行 / 拒绝 / 作废 / 失败）会以 \`[flagship-event] ${r.id} …\` 通知你。${Math.round(AGENT_REQUEST_TTL_MS / 60_000)} 分钟内没有处理会作废。现在请结束本轮，不要轮询。`
    ].join('\n')
  }

  server.registerTool(
    SESSION_UPDATE_TOOL,
    {
      description:
        '修改本项目某个会话的设置（R1，需用户在界面确认后由 app 执行；仅 architect）：displayName 显示名（只有 W-n 会话有）、contextLimit context 上限（tokens，null = 清除）、disabled 临时禁用 / 启用 worker（until = 自动恢复时间 ISO，可选）。只传要改的字段；与当前值相同的忽略。立即返回待确认编号 C-n，结果以 [flagship-event] C-n 通知，发起后结束本轮。session 为 W-n、显示名、角色名或会话名',
      inputSchema: {
        session: z.string().min(1),
        displayName: z.string().optional(),
        contextLimit: z.number().int().positive().nullable().optional(),
        disabled: z.boolean().optional(),
        until: z.string().optional(),
        reason: reasonParam,
        project: projectParam
      }
    },
    ({ session, displayName, contextLimit, disabled, until, reason, project }) =>
      guarded(async () => {
        assertAgentWriter(ctx, project)
        const deps = ctx.sessionUpdate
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
          ...(until !== undefined ? { until } : {})
        })
        return submit(SESSION_UPDATE_TOOL, 'R1', ops, reason)
      })
  )
}
