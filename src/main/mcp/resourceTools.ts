import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { formatHM, lockStatusText, queueOf, type ExclusiveRequest, type ResourceSnapshot } from '../../shared/resources'

/**
 * 资源与独占锁的 MCP 工具（TK-492，docs/requirements/resources.md §8）：
 * resource_list（所有角色）、resource_request / resource_cancel（仅 architect，只能操作本项目）。
 * 锁状态机与持久化在 ResourceService，这里只做角色校验与文本渲染。
 */

/** 绑定了调用者项目的资源接口（main 构造） */
export interface ResourceApi {
  snapshot: () => ResourceSnapshot
  /** 把任务的资源声明改成独占并提交同一批申请（按给出的顺序）；返回新建的申请 */
  request: (tasks: string[], reason: string) => Promise<ExclusiveRequest[]>
  /** 撤回本项目的申请 */
  cancel: (id: string) => Promise<ExclusiveRequest>
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

const STATUS_LABEL: Record<ExclusiveRequest['status'], string> = {
  pending: '待用户批准',
  approved: '已批准（排队）',
  running: '持有独占锁',
  suspended: '已挂起（等下一个可独占期）',
  done: '已结束',
  rejected: '已拒绝',
  cancelled: '已撤回'
}

const fmtTime = (iso: string | undefined): string => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '')

export function requestLine(r: ExclusiveRequest): string {
  const extra = [r.notBefore ? `从 ${fmtTime(r.notBefore)} 起排队` : '', r.note ?? ''].filter(Boolean).join('；')
  return `- ${r.id} ${r.project} ${r.task}：${STATUS_LABEL[r.status]}（批次 ${r.batch}，理由：${r.reason}${extra ? `；${extra}` : ''}）`
}

/** resource_list 的文本：每个资源的定义、当前状态、队列与待批准的申请 */
export function resourceListText(snap: ResourceSnapshot, now: number): string {
  const out: string[] = []
  for (const def of snap.resources) {
    const state = snap.states.find((s) => s.resource === def.id)
    const windows = def.exclusiveWindows.map((w) => `${w.start}–${w.end}`).join('、')
    out.push(`## ${def.name}（${def.id}）`)
    out.push(`可独占期：${windows}；让出宽限 ${def.preemptGraceMin} 分钟；到期前 ${def.expiryWarnMin} 分钟提醒`)
    out.push(`当前：${lockStatusText(def, state, snap.requests, now) ?? '共享（所有任务可正常执行）'}`)
    const queue = queueOf(snap.requests, def.id)
    out.push(`### 独占队列（${queue.length}）`)
    out.push(queue.length === 0 ? '（空）' : queue.map(requestLine).join('\n'))
    const pending = snap.requests.filter((r) => r.resource === def.id && r.status === 'pending')
    if (pending.length > 0) out.push(`### 待用户批准（${pending.length}）\n${pending.map(requestLine).join('\n')}`)
    const running = snap.requests.find((r) => r.resource === def.id && r.status === 'running')
    if (running && state?.windowEnd) out.push(`持锁：${running.project} ${running.task}，至 ${formatHM(Date.parse(state.windowEnd))}`)
  }
  return out.join('\n')
}

export function registerResourceTools(server: McpServer, ctx: { resources?: ResourceApi }, callerRole: () => string | undefined): void {
  const run = async (fn: (api: ResourceApi) => Promise<string>, architectOnly?: string): Promise<ToolResult> => {
    try {
      if (architectOnly && callerRole() !== 'architect') throw new Error(`只有 architect 可以调用 ${architectOnly}`)
      if (!ctx.resources) throw new Error('本环境不支持资源锁')
      return { content: [{ type: 'text', text: await fn(ctx.resources) }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  }

  server.registerTool(
    'resource_list',
    {
      description: '查看本机资源（目前只有 local:compute「本机计算资源」）：可独占期、当前锁状态（共享 / 让出中 / 独占中）、独占队列与待用户批准的申请。所有角色可用。资源是本机级的，所有项目共用一份',
      inputSchema: {}
    },
    () => run(async (api) => resourceListText(api.snapshot(), Date.now()))
  )

  server.registerTool(
    'resource_request',
    {
      description:
        '（仅 architect）为本项目的任务申请独占本机计算资源：tasks 按执行顺序列出（同一批申请内按此顺序排队），reason 写明为什么需要独占（如性能测量要排除其他负载）。会把任务的资源声明改为独占，并弹出确认卡等用户批准（每次都要用户确认）。批准后在可独占期（默认 20:00–08:00）开始时，其他项目的执行中任务会被挂起让出；持锁任务按普通派单规则派给 worker。未批准前任务不会被派。不再需要时用 resource_cancel 撤回',
      inputSchema: { tasks: z.array(z.string().regex(/^TK-\d+$/)).min(1).max(20), reason: z.string().min(1) }
    },
    ({ tasks, reason }) =>
      run(async (api) => {
        const created = await api.request(tasks, reason)
        if (created.length === 0) return `${tasks.join('、')} 都已有进行中的独占申请，未新建（resource_list 查看）`
        const skipped = tasks.filter((t) => !created.some((r) => r.task === t))
        return [`已提交独占申请（批次 ${created[0]?.batch}，等用户在确认卡上批准）：`, ...created.map(requestLine), skipped.length > 0 ? `已有进行中申请、未重复提交：${skipped.join('、')}` : ''].filter(Boolean).join('\n')
      }, 'resource_request')
  )

  server.registerTool(
    'resource_cancel',
    {
      description: '（仅 architect）撤回本项目的一条独占申请（XR-n，resource_list 可查）：待批准 / 排队中 / 已挂起的直接撤回；正在持锁的撤回后释放独占锁，资源回到共享或交给队列下一个。撤回后任务的资源声明保留为独占，如要按共享执行请 task_update(resources=[]) 改回',
      inputSchema: { requestId: z.string().regex(/^XR-\d+$/) }
    },
    ({ requestId }) =>
      run(async (api) => {
        const r = await api.cancel(requestId)
        return `已撤回 ${r.id}（${r.task}）`
      }, 'resource_cancel')
  )
}
