import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { formatMinute, type MemoryStore } from '../store/memoryStore'
import { LIST_DEFAULT, LIST_MAX, type CoordinatorQueries } from './queries'

/** MCP 地址里的项目段：项目标识不能以下划线开头，不会撞上真实项目 */
export const COORDINATOR_MCP_PROJECT = '_coordinator'
export const COORDINATOR_MCP_SESSION = 'coordinator'
/** memory 文件名 */
export const COORDINATOR_MEMORY = 'coordinator'

/** 协调者的全部工具：只有查询和它自己的 memory，没有任何写入项目的 */
export const COORDINATOR_TOOLS = ['project_list', 'waiting_list', 'task_list', 'task_get', 'discussion_list', 'discussion_get', 'session_list', 'scheduler_list', 'resource_list', 'quota_get', 'memory_get', 'memory_append', 'memory_update'] as const

export interface CoordinatorToolContext {
  queries: CoordinatorQueries
  memory: Pick<MemoryStore, 'read' | 'append' | 'update'>
  /** 它自己改了 memory：新版本它已经知道，不用再告诉它 */
  onMemory: (version: string) => void
  redact: (text: string) => string
}

/** 单次返回的上限 */
const RESULT_LIMIT = 60_000

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

export function registerCoordinatorTools(server: McpServer, ctx: CoordinatorToolContext): void {
  const run = async (fn: () => string | Promise<string>): Promise<ToolResult> => {
    try {
      const text = await fn()
      return { content: [{ type: 'text', text: text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT)}\n…（太长，只显示前 ${RESULT_LIMIT} 个字符，请按项目或状态筛选）` : text }] }
    } catch (e) {
      return { content: [{ type: 'text', text: ctx.redact(e instanceof Error ? e.message : String(e)) }], isError: true }
    }
  }
  const q = ctx.queries
  const project = z.string().min(1).max(200).describe('项目标识或名称')
  const anyProject = project.optional().describe('项目标识或名称；不给就查全部项目')
  const limit = z.number().int().min(1).max(LIST_MAX).optional().describe(`每个项目最多列几条，缺省 ${LIST_DEFAULT}`)
  const page = z.number().int().min(1).optional().describe('内容长时分页，缺省第 1 页')

  server.registerTool('project_list', { description: '所有项目的摘要：是否在运行、执行中和待派单的任务数、等用户回答的讨论数、异常会话数、当前阶段', inputSchema: {} }, () => run(() => q.projectList()))
  server.registerTool('waiting_list', { description: '等用户处理的事，按项目列出：待回答的问题、待批准的申请、等待中的任务和它们在等什么、很久没有进展的任务', inputSchema: { project: anyProject } }, (i) => run(() => q.waitingList(i.project)))
  server.registerTool('task_list', { description: '任务列表（只有摘要）。不给 status 时列没有完成的', inputSchema: { project: anyProject, status: z.enum(['todo', 'in_progress', 'review', 'rejected', 'blocked', 'merged', 'released', 'done', 'cancelled']).optional().describe('todo 待派单、review 待合并、rejected 已打回、blocked 等待中（等讨论、前置任务或某件事；其他等待中的任务状态是 todo）、merged 已合并未发布'), limit } }, (i) => run(() => q.taskList(i)))
  server.registerTool('task_get', { description: '一个任务的全文，含进展记录与留言', inputSchema: { project, id: z.string().regex(/^TK-\d+$/), page } }, (i) => run(() => q.task(i.project, i.id, i.page)))
  server.registerTool('discussion_list', { description: '讨论列表（只有摘要）。不给 status 时列进行中的', inputSchema: { project: anyProject, status: z.enum(['needs-user', 'answered', 'discussing', 'settled', 'closed']).optional().describe('needs-user 等用户回答、settled 已定论'), limit } }, (i) => run(() => q.discussionList(i)))
  server.registerTool('discussion_get', { description: '一个讨论的全文：主题与讨论记录', inputSchema: { project, id: z.string().regex(/^D-\d+$/), page } }, (i) => run(() => q.discussion(i.project, i.id, i.page)))
  server.registerTool('session_list', { description: '各项目的会话：状态、模型、在做的任务、异常', inputSchema: { project: anyProject } }, (i) => run(() => q.sessionList(i.project)))
  server.registerTool('scheduler_list', { description: '各项目的计划任务：什么时候运行、上次运行', inputSchema: { project: anyProject } }, (i) => run(() => q.schedulerList(i.project)))
  server.registerTool('resource_list', { description: '全局资源：本机独占、互斥资源、外部条件现在谁在用、谁在排队', inputSchema: {} }, () => run(() => q.resourceList()))
  server.registerTool('quota_get', { description: 'Claude 账号的 5 小时与每周额度用量', inputSchema: {} }, () => run(() => q.quota()))

  server.registerTool('memory_get', { description: '读取你自己的 memory（含 version，memory_update 要用）', inputSchema: {} }, () =>
    run(async () => {
      const m = await ctx.memory.read(COORDINATOR_MEMORY)
      ctx.onMemory(m.version)
      return `version: ${m.version}${m.updatedAt ? `\n最后修改：${formatMinute(new Date(m.updatedAt))}（${m.updatedBy === 'user' ? '用户' : '你'}）` : ''}\n\n${m.content || '（空）'}`
    })
  )
  server.registerTool('memory_append', { description: '在你自己的 memory 末尾追加一条（自动带时间）。只记用户要求以后都遵守的规则与偏好', inputSchema: { note: z.string().min(1).max(4000) } }, ({ note }) =>
    run(async () => {
      const m = await ctx.memory.append(COORDINATOR_MEMORY, note, COORDINATOR_MEMORY)
      ctx.onMemory(m.version)
      return `已记下，version: ${m.version}`
    })
  )
  server.registerTool('memory_update', { description: '整体改写你自己的 memory，用来整理或删除条目；version 取自 memory_get，对不上会被拒绝', inputSchema: { content: z.string().max(20_000), version: z.string() } }, ({ content, version }) =>
    run(async () => {
      const m = await ctx.memory.update(COORDINATOR_MEMORY, content, version, COORDINATOR_MEMORY)
      ctx.onMemory(m.version)
      return `已更新，version: ${m.version}`
    })
  )
}
