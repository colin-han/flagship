import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { EXPORT_KINDS, type AppData } from './appData'
import type { GitReader } from './gitRead'
import { INTERPRETERS, type ScriptRequest } from './sandbox'

/** 调研助手的 MCP 工具：只有这些，与团队会话的工具（mcp/tools.ts）完全分开。都不改任何东西。 */
export interface AssistantToolContext {
  git: GitReader
  data: AppData
  /** 本次查看目标的两端提交 */
  target?: { base: string; head: string }
  exportData: (kinds: ReadonlyArray<(typeof EXPORT_KINDS)[number]>) => Promise<string>
  runScript: (req: ScriptRequest) => Promise<string>
  redact: (text: string) => string
}

export const ASSISTANT_TOOLS = ['git_log', 'git_show', 'git_diff', 'git_blame', 'task_list', 'task_get', 'discussion_list', 'discussion_get', 'timeline_search', 'app_log', 'export_data', 'run_script'] as const

/** 单次返回的上限：太长的让它缩小范围再查 */
const RESULT_LIMIT = 60_000

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

const toolRunner =
  (redact: (text: string) => string) =>
  async (fn: () => Promise<string>): Promise<ToolResult> => {
    try {
      const text = await fn()
      return { content: [{ type: 'text', text: text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT)}\n…（太长，只显示前 ${RESULT_LIMIT} 个字符，请缩小范围）` : text }] }
    } catch (e) {
      return { content: [{ type: 'text', text: redact(e instanceof Error ? e.message : String(e)) }], isError: true }
    }
  }

export interface GitToolContext {
  /** 每次调用时取（建项目助手换仓库后指向新仓库） */
  git: () => GitReader
  redact: (text: string) => string
  /** 工具说明里「ref 缺省为…」 */
  refDefault: string
  target?: { base: string; head: string }
}

/** 只读的 git 查询（调研助手与建项目助手共用）：参数由 app 拼，密钥文件的内容不给。 */
export function registerGitTools(server: McpServer, ctx: GitToolContext): void {
  const run = toolRunner(ctx.redact)
  const secretsOut = (p: Promise<string>): Promise<string> => p.then(ctx.redact)
  const ref = z.string().max(200)
  const path = z.string().max(500)

  server.registerTool('git_log', { description: `提交历史。ref 缺省为${ctx.refDefault}；grep 按提交说明里的文字找`, inputSchema: { ref: ref.optional(), path: path.optional(), grep: z.string().optional(), author: z.string().optional(), since: z.string().optional().describe('如 2026-01-31 或 "2 weeks ago"'), until: z.string().optional(), limit: z.number().int().optional().describe('缺省 30，最多 300'), stat: z.boolean().optional().describe('列出每个提交改了哪些文件') } }, (i) => run(() => secretsOut(ctx.git().log(i))))
  server.registerTool('git_show', { description: '看一个提交的说明与改动（path 可只看某个文件或目录）；file=true 时看那个版本里 path 的文件内容', inputSchema: { commit: ref, path: path.optional(), file: z.boolean().optional() } }, ({ commit, ...o }) => run(() => secretsOut(ctx.git().show(commit, o))))
  server.registerTool('git_diff', { description: `两个提交之间的改动，每行标了行号；path 可只看某个文件或目录${ctx.target ? '。from、to 缺省为这次的查看目标' : ''}`, inputSchema: { from: ctx.target ? ref.optional() : ref, to: ctx.target ? ref.optional() : ref, path: path.optional() } }, (i: { from?: string; to?: string; path?: string }) => run(() => secretsOut(ctx.git().diff(i.from ?? ctx.target?.base ?? '', i.to ?? ctx.target?.head ?? '', i.path))))
  server.registerTool('git_blame', { description: '文件每一行最后由哪个提交改的；缺省看 from 起 200 行', inputSchema: { path, ref: ref.optional(), from: z.number().int().positive().optional(), to: z.number().int().positive().optional() } }, ({ path: p, ...o }) => run(() => secretsOut(ctx.git().blame(p, o))))
}

export function registerAssistantTools(server: McpServer, ctx: AssistantToolContext): void {
  const run = toolRunner(ctx.redact)
  registerGitTools(server, { git: () => ctx.git, redact: ctx.redact, refDefault: '当前主工作分支', ...(ctx.target ? { target: ctx.target } : {}) })

  server.registerTool('task_list', { description: '本项目的任务，每行一个；status 如 todo / in_progress / review / merged / released', inputSchema: { status: z.string().optional() } }, ({ status }) => run(() => ctx.data.taskList(status)))
  server.registerTool('task_get', { description: '任务全文，含进展记录与留言', inputSchema: { id: z.string().regex(/^TK-\d+$/) } }, ({ id }) => run(() => ctx.data.task(id)))
  server.registerTool('discussion_list', { description: '本项目的讨论，每行一个；status 如 needs-user / discussing / settled', inputSchema: { status: z.string().optional() } }, ({ status }) => run(() => ctx.data.discussionList(status)))
  server.registerTool('discussion_get', { description: '讨论全文：主题与讨论记录', inputSchema: { id: z.string().regex(/^D-\d+$/) } }, ({ id }) => run(() => ctx.data.discussion(id)))
  server.registerTool('timeline_search', { description: '搜索本项目时间线（用户与各会话的消息、任务与讨论的变化）；多个词用空格隔开，要同时出现', inputSchema: { query: z.string().min(1).max(200), limit: z.number().int().min(1).max(200).optional().describe('缺省 50') } }, ({ query, limit }) => run(() => ctx.data.timeline(query, limit ?? 50)))
  server.registerTool('app_log', { description: 'app 自己的日志。不给 file 列出有哪些；给了 file 返回末尾的行，contains 只留含这段文字的', inputSchema: { file: z.string().max(200).optional(), contains: z.string().max(200).optional(), lines: z.number().int().min(1).max(1000).optional().describe('缺省 200') } }, ({ file, contains, lines }) => run(() => ctx.data.log(file, { ...(contains !== undefined ? { contains } : {}), lines: lines ?? 200 })))

  server.registerTool('export_data', { description: '要用脚本统计时，先导出本项目的数据（已打码的副本，每行一个 JSON），脚本里在 $DATA 目录下。timeline 时间线、tasks 任务、discussions 讨论、usage 模型用量、runs 执行统计、commits 提交', inputSchema: { kinds: z.array(z.enum(EXPORT_KINDS)).min(1) } }, ({ kinds }) => run(() => ctx.exportData(kinds)))
  server.registerTool(
    'run_script',
    {
      description:
        '在系统沙箱里运行一段脚本，用来统计或批量查找。能读代码目录 $REPO 和导出数据 $DATA，只能写当前目录（临时，用完即删，同一次调研里保留）；不能联网，读不到密钥和 .git（git 历史用 git_* 或导出 commits）。最长 2 分钟，输出最多 64 KB。脚本和输出会记下来供核对，统计口径写在注释里',
      inputSchema: { interpreter: z.enum(INTERPRETERS).describe('sqlite3 时 script 是 SQL 与点命令'), script: z.string().min(1).max(100_000), database: z.string().max(200).optional().describe('仅 sqlite3：当前目录里的数据库文件名，缺省用内存库') }
    },
    (req) => run(() => ctx.runScript(req))
  )
}
