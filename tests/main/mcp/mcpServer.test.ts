import { enableTimeline } from '../../helpers/timelineBackend'
import { mkdtemp, rm, stat, readFile, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildRouting } from '../../../src/shared/routing'
import { ASSISTANT_TOOLS, type AssistantToolContext } from '../../../src/main/research/assistantTools'
import { startMcpServer, tokenMatches, writeMcpConfig } from '../../../src/main/mcp/mcpServer'
import { TaskDiscussionSync } from '../../../src/main/project/taskDiscussionSync'
import type { ToolContext } from '../../../src/main/mcp/tools'
import type { LandingResult } from '../../../src/main/git/reviewLanding'
import type { PendingLanding } from '../../../src/main/project/mergeNotice'
import type { SessionManager } from '../../../src/main/session/sessionManager'
import { BoardStore } from '../../../src/main/store/boardStore'
import { assembleAnswer, entryFormKey, initialAnswers, parseDiscussionBody, parseForm, QUESTION_FORM_KEY, questionComments } from '@flagship/board-core'
import { MemoryStore } from '../../../src/main/store/memoryStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { SchedulerService } from '../../../src/main/scheduler/schedulerService'
import { MonitorRunner } from '../../../src/main/monitor/monitorRunner'
import { MonitorService } from '../../../src/main/monitor/monitorService'
import { MonitorStore } from '../../../src/main/monitor/monitorStore'
import type { ProjectConfig } from '../../../src/shared/types'
import type { ConditionView } from '../../../src/shared/conditionResources'

const TOKENS: Record<string, string> = { 'p-architect': 'tok-arch', 'p-mon': 'tok-mon', 'p-worker': 'tok-w', 'p-reviewer': 'tok-r', 'p-ui-worker': 'tok-u', 'p-task-manager': 'tok-tm', 'p-triage': 'tok-t' }
const project: ProjectConfig = {
  slug: 'p',
  name: 'P',
  repoPath: '/tmp/x',
  mainBranch: 'develop',
  goal: 'ship it',
  worktreeRoot: '/tmp/wt',
  sessions: [
    { role: 'worker', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', kind: 'worker', workerId: 1, displayName: 'W-H-1' },
    { role: 'ui-worker', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', kind: 'worker', workerId: 2, displayName: '前端' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', modelProvider: 'claude-official' },
    { role: 'task-manager', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' },
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' },
    { role: 'mon', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', kind: 'monitor' },
    { role: 'architect', model: 'opus', cwd: 'repo', modelProvider: 'claude-official', workerId: 0, displayName: 'Architect' }
  ],
  nextWorkerId: 3
}

let dir: string
let events: EventLog
let board: BoardStore
let memory: MemoryStore
let schedulers: SchedulerService
let monitors: MonitorService
let monitorSessions: string[]
let schedulerFired = 0
let memoryChanges: string[]
let moves: Array<[number, string]>
let delivered: Array<{ role: string; key: string; text: string }>
let triageNotices: string[]
let profileSets: Array<Record<string, { model: string; modelProvider?: string }>>
let deferred: Array<{ taskId: string; reason: string; detail?: string }>
/** 非 null 时 deferMerge 返回这段引导文字（TK-46 新流程），且不记录暂缓 */
let deferGuide: string | null = null
let archivePlans: Array<[string, unknown, unknown]> = []
/** 本用例的项目设置覆盖 */
let projectOver: Partial<ProjectConfig> = {}
let researchCalls: unknown[][] = []
let stressCalls: unknown[][]
/** landMerge 的下一次结果（TK-514）与收到的调用 */
let landNext: LandingResult
let landCalls: Array<[string, PendingLanding]>
/** 子仓库核对的替身；undefined = 不接 */
let subRepos: ToolContext['subRepos']
let wakes: string[][]
let renames: Array<[string, string]>
let disables: string[]
let conditions: ConditionView[]
let restarts: Array<{ roles: string[]; onlyIdle?: boolean; callerRole?: string; fresh?: boolean }>
let server: { close(): Promise<void> } | undefined
let port: number
const clients: Client[] = []

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

const existingBranches = new Set<string>()
const hellos: { session: string; model: string }[] = []
const sessions = {
  list: () => [
    { name: 'p-worker', role: 'worker', model: 'opus', cwd: '', status: 'busy' },
    { name: 'p-ui-worker', role: 'ui-worker', model: 'sonnet', cwd: '', status: 'idle' }
  ],
  recordHello: (session: string, r: { model: string }) => {
    hellos.push({ session, model: r.model })
    return { ok: true, mismatches: [], missing: [], expected: [] }
  }
} as unknown as SessionManager

beforeEach(async () => {
  conditions = []
  dir = await mkdtemp(join(tmpdir(), 'mcp-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
  memory = new MemoryStore(dir)
  schedulers = new SchedulerService(dir, events, board, Date.now)
  monitorSessions = []
  monitors = new MonitorService({
    slug: 'p',
    store: new MonitorStore(dir),
    runner: new MonitorRunner({ spawn: async () => undefined, config: async () => ({ debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, label: 'M-1（t）', instructionsVersion: 1 }), canInject: () => true, inject: () => undefined, event: () => undefined, alert: () => undefined }),
    events,
    foreignNames: async () => [],
    roles: () => project.sessions.map((x) => x.role),
    sessionName: (role) => `p-${role}`,
    createSession: async (role) => void monitorSessions.push(role),
    removeSession: async (role) => void (monitorSessions = monitorSessions.filter((r) => r !== role)),
    refreshPrompt: async () => undefined
  })
  schedulerFired = 0
  existingBranches.clear()
  memoryChanges = []
  restarts = []
  wakes = []
  renames = []
  disables = []
  moves = []
  delivered = []
  triageNotices = []
  profileSets = []
  deferred = []
  deferGuide = null
  archivePlans = []
  projectOver = {}
  researchCalls = []
  stressCalls = []
  landCalls = []
  landNext = { kind: 'landed', commit: 'f00dfeed', removed: ['review/TK-1-20260101000000'] }
  port = await freePort()
  server = await startMcpServer({
    port,
    resolveResearch: (proj, session, token) =>
      proj === 'p' && session === 'research-R-1' && tokenMatches('tok-research', token)
        ? ({ git: { log: async () => 'abc 提交' }, data: { task: async (id: string) => `任务 ${id}` }, exportData: async () => '', runScript: async () => { throw new Error('系统沙箱不可用 SECRET') }, redact: (s: string) => s.replaceAll('SECRET', '***') } as unknown as AssistantToolContext)
        : undefined,
    resolve: (proj, session, token) => {
      const expected = TOKENS[session]
      if (proj !== 'p' || expected === undefined || !tokenMatches(expected, token)) return undefined
      return {
        project: { ...project, ...projectOver },
        research: {
          start: async (i) => {
            researchCalls.push(['start', i])
            return '已派出 R-1'
          },
          get: async (id) => `全文 ${id}`,
          cancel: async (id) => `已取消 ${id}`
        },
        session,
        sessionNames: { worker: 'p-worker', 'ui-worker': 'p-ui-worker', reviewer: 'p-reviewer', 'task-manager': 'p-task-manager', triage: 'p-triage', mon: 'p-mon', architect: 'p-architect' },
        board,
        schedulers,
        monitors,
        onSchedulerFired: () => void schedulerFired++,
        events,
        sessions,
        memory,
        onMemoryChanged: (role) => void memoryChanges.push(role),
        resolveMergeCommit: () => Promise.resolve('cafebabe'),
        deferMerge: (taskId, reason, detail) => {
          if (deferGuide !== null) return deferGuide // 新流程（TK-46）：返回引导文字，不记录暂缓
          deferred.push({ taskId, reason, ...(detail ? { detail } : {}) })
          return undefined
        },
        submitArchivePlan: async (id, include, cleanup) => {
          archivePlans.push([id, include, cleanup])
          return `已保存归档请求 ${id} 的清单`
        },
        landMerge: async (taskId, landing) => {
          landCalls.push([taskId, landing])
          return landNext
        },
        stress: {
          start: async (actor) => {
            stressCalls.push(['start', actor])
            return '已开始压力段 #1'
          },
          finish: async (input, actor) => {
            stressCalls.push(['finish', input, actor])
            return '已记录'
          },
          status: async () => '没有正在跑的压力段'
        },
        // 与 appController 相同的接线：把关用真实的 TaskDiscussionSync（本机看板 D-10 / TK-62）
        discussionGate: async (taskId, action) => {
          const gate = new TaskDiscussionSync({
            board,
            architect: () => 'p-architect',
            wake: () => undefined,
            enqueue: () => undefined,
            log: () => undefined
          })
          await gate.assertAssigneeReplied(await board.getTask(taskId), action)
        },
        // 互斥资源（TK-544）：快照里故意留着检查命令，断言任何工具都不会把它带出来
        resources: {
          project: 'p',
          submitCondition: async () => ({ id: 'CD-1' }),
          snapshot: () => ({
            conditions,
            resources: [],
            states: [],
            requests: [],
            history: [],
            mutexes: [{ id: 'MX-1', host: 'local', kind: 'mutex', name: '本地栈', usage: '用 start 启动', remindAfterMin: 120, checkCommand: 'secret-check-command', holder: { resource: 'MX-1', project: 'demo', task: 'TK-9', worker: 'demo-w1', acquiredAt: new Date(Date.now() - 65 * 60_000).toISOString() }, queue: [{ resource: 'MX-1', project: 'p', task: 'TK-1', cls: 2, priority: 'P1', pos: 1, enqueuedAt: new Date().toISOString() }] }]
          }),
          acquire: async (taskId, resource) => `acquire ${session} ${taskId} ${resource}`,
          release: async (taskId, resource) => `release ${session} ${taskId} ${resource}`,
          request: async () => [],
          cancel: async () => {
            throw new Error('未用到')
          }
        },
        ...(subRepos ? { subRepos } : {}),
        branchExists: (b) => Promise.resolve(existingBranches.has(b)),
        currentSlug: 'p',
        attachmentsDir: join(dir, 'attachments'),
        projectPeers: () => [{ slug: 'demo', name: 'Demo', goal: '示例目标' }],
        deliverToSession: (role, key, text) => void delivered.push({ role, key, text }),
        notifyTriage: (text) => void triageNotices.push(text),
        moveInput: async (seq, slug) => {
          moves.push([seq, slug])
          return `已移到 ${slug}`
        },
        renameWorker: async (role, name) => {
          renames.push([role, name])
          return `${role} → ${name}`
        },
        setWorkerDisabled: async (role) => {
          disables.push(role)
          return `${role} 已禁用`
        },
        wakeSessions: async (roles) => {
          wakes.push(roles)
          return roles.map((r) => `${r}：已就绪`).join('\n')
        },
        setModelProfile: async (_name, slots) => {
          profileSets.push(slots)
          return '已保存'
        },
        restartSessions: async (o) => {
          restarts.push(o)
          return { restarted: o.roles.filter((r) => r !== o.callerRole), skippedBusy: [], failed: [], ...(o.callerRole && o.roles.includes(o.callerRole) ? { deferred: o.callerRole } : {}) }
        }
      } satisfies ToolContext
    }
  })
})
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()))
  await server?.close()
  await rm(dir, { recursive: true, force: true })
})

async function connect(session: string, token = TOKENS[session]): Promise<Client> {
  const c = new Client({ name: 't', version: '1' })
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/p/${session}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  clients.push(c)
  sessionOf.set(c, session)
  return c
}
const sessionOf = new WeakMap<Client, string>()

interface CallResult {
  isError?: boolean
  content: { type: string; text: string }[]
}
async function callRaw(c: Client, name: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  return (await c.callTool({ name, arguments: args })) as unknown as CallResult
}
/** 便捷调用：task_create 缺省补 level（D-40）；worker 的 task_claim 先按 D-32 由 app 派给它再确认。 */
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  if (name === 'task_create') return callRaw(c, name, { level: 5, ...args })
  if (name === 'scheduler_create' && typeof args.task === 'object' && args.task !== null) return callRaw(c, name, { ...args, task: { level: 5, ...args.task } })
  if (name === 'task_claim' && typeof args.id === 'string') {
    const me = sessionOf.get(c)
    const t = await board.getTask(args.id).catch(() => undefined)
    if (me && ['p-worker', 'p-ui-worker'].includes(me) && t?.status === 'todo' && !t.assignee && !t.dependsOn?.some(() => true)) await board.dispatchTask(args.id, me, '测试派单').catch(() => undefined)
  }
  return callRaw(c, name, args)
}

describe('mcp server', () => {
  it('rejects wrong token with 401', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/p/p-worker`, {
      method: 'POST',
      headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' },
      body: '{}'
    })
    expect(res.status).toBe(401)
    const none = await fetch(`http://127.0.0.1:${port}/mcp/p/p-worker`, { method: 'POST', body: '{}' })
    expect(none.status).toBe(401)
  })

  it('malformed or odd paths return uniform 401', async () => {
    for (const path of ['/mcp/p/%zz', '/mcp/%zz/p-worker', '//', '/mcp//p-worker', '/mcp/p/p-worker/x']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-w', 'Content-Type': 'application/json' },
        body: '{}'
      })
      expect(res.status, path).toBe(401)
    }
  })

  it('小改动直改（D-122）：只有 architect 能用，且没有合入工具', async () => {
    for (const s of ['p-worker', 'p-reviewer', 'p-task-manager', 'p-triage', 'p-mon']) {
      const c = await connect(s)
      for (const [name, args] of [['quick_change_start', { title: 'x' }], ['quick_change_submit', { id: 'D-1' }], ['quick_change_list', {}]] as const) {
        const r = await callRaw(c, name, args)
        expect(r.isError, `${s} ${name}`).toBe(true)
        expect(r.content[0]?.text).toContain('只有 architect')
      }
    }
    const { tools } = await (await connect('p-architect')).listTools()
    expect(tools.map((t) => t.name).filter((n) => n.startsWith('quick_change')).sort()).toEqual(['quick_change_list', 'quick_change_start', 'quick_change_submit'])
  })

  it('oversize body gets 413', async () => {
    // 等整个上传写完且连接关闭后再结束用例，避免 afterEach 关服务时客户端仍在写而产生 EPIPE。
    const status = await new Promise<number>((resolve, reject) => {
      let code: number | undefined
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/mcp/p/p-worker',
          method: 'POST',
          agent: false,
          headers: { Authorization: 'Bearer tok-w', 'Content-Type': 'application/json' }
        },
        (res) => {
          code = res.statusCode
          res.resume()
        }
      )
      req.on('error', reject)
      req.on('close', () => (code === undefined ? reject(new Error('no response')) : resolve(code)))
      req.end(Buffer.alloc(5 * 1024 * 1024, 120))
    })
    expect(status).toBe(413)
  })

  it('worker_list 返回自定义 worker 的实时状态、闲置判定与取任务范围', async () => {
    const w = await connect('p-worker')
    const t = await call(w, 'task_create', { title: '占用', body: 'x', priority: 'P1' })
    const id = /TK-\d+/.exec(t.content[0].text)?.[0] as string
    await call(w, 'task_claim', { id })
    const text = (await call(w, 'worker_list')).content[0].text
    expect(text).toContain('### W-2（前端）\n- 会话名（SendMessage 用）：`p-ui-worker`')
    expect(text).toMatch(/### W-2（前端）[\s\S]*闲置：是/)
    expect(text).toMatch(/### W-1（W-H-1）\n- 会话名（SendMessage 用）：`p-worker`\n- 模型：opus\n- 档位：M（可做 2、3、4 级）\n- 状态：busy\n- 闲置：否\n- 名下未完成任务：TK-\d+\[in_progress\]/)
    expect(text).not.toContain('p-reviewer')
  })

  it('agent_list 实时列出全部会话：分组、职责、状态（含离线）与闲置', async () => {
    const w = await connect('p-worker')
    const text = (await call(w, 'agent_list')).content[0].text
    expect(text).toMatch(/## infra[\s\S]*## worker/)
    expect(text).toContain('- reviewer：`p-reviewer`｜职责：把任务分支合并进主工作分支；有冲突就打回｜状态：offline｜闲置：否')
    expect(text).toContain('- W-2（前端）：`p-ui-worker`｜职责：通用（M 档）｜状态：idle｜闲置：是')
    expect(text).toContain('- W-1（W-H-1）：`p-worker`｜职责：通用（M 档）｜状态：busy｜闲置：否')
    expect(text).toContain('- W-0（Architect）：`p-architect`')
    expect(text).toContain('- mon：`p-mon`') // Monitor 不编号
    for (const n of ['p-task-manager', 'p-triage']) expect(text).toContain(n)
  })

  it('project_info 的会话名单与 agent_list 同源（实时）', async () => {
    const w = await connect('p-worker')
    const text = (await call(w, 'project_info', {})).content[0].text
    expect(text).toContain('- W-2（前端）：`p-ui-worker`｜职责：通用（M 档）｜状态：idle｜闲置：是')
  })

  it('merge_result merged=true 记录合并提交；task_update 不接受 released（TK-67）', async () => {
    const w = await connect('p-worker')
    const r = await connect('p-reviewer')
    await call(w, 'task_create', { title: 'x', body: 'b', priority: 'P1' })
    await call(w, 'task_claim', { id: 'TK-1' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    await call(r, 'merge_result', { taskId: 'TK-1', merged: true })
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'merged', mergeCommit: 'cafebabe' })
    const res = await call(w, 'task_update', { id: 'TK-1', status: 'released' })
    expect(res.isError).toBe(true)
    expect((await board.getTask('TK-1')).status).toBe('merged')
  })

  it('merge_result 带 commit（TK-514）：app 快进后记录合并提交；主工作分支前进则拒绝并提示；暂缓时任务留在 review', async () => {
    const w = await connect('p-worker')
    const r = await connect('p-reviewer')
    await call(w, 'task_create', { title: 'x', body: 'b', priority: 'P1' })
    await call(w, 'task_claim', { id: 'TK-1' })
    await call(w, 'merge_request', { taskId: 'TK-1' })

    landNext = { kind: 'stale', main: 'abcdef1234', files: ['docs/a.md'] }
    const stale = await call(r, 'merge_result', { taskId: 'TK-1', merged: true, commit: 'c0ffee' })
    expect(stale.isError).toBe(true)
    expect(stale.content[0].text).toContain('主工作分支已前进，请在临时分支上合入最新主工作分支后重新验证')
    expect(stale.content[0].text).toContain('docs/a.md')
    expect((await board.getTask('TK-1')).status).toBe('review')

    landNext = { kind: 'blocked', block: 'release_lock', detail: '发布脚本正在同步主工作分支（flagship-release.lock）' }
    const blocked = await call(r, 'merge_result', { taskId: 'TK-1', merged: true, commit: 'c0ffee', note: '意见' })
    expect(blocked.isError).toBeFalsy()
    expect(blocked.content[0].text).toContain('不需要再调用 merge_result')
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'review' })
    expect((await board.getTask('TK-1')).body).toContain('验证通过，主工作分支快进暂缓')

    landNext = { kind: 'landed', commit: 'f00dfeed', removed: ['review/TK-1-20260101000000'] }
    const ok = await call(r, 'merge_result', { taskId: 'TK-1', merged: true, commit: 'c0ffee', note: '意见' })
    expect(ok.content[0].text).toContain('review/TK-1-20260101000000')
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'merged', mergeCommit: 'f00dfeed', reviewNote: '意见' })
    expect(landCalls.map(([id, l]) => [id, l.commit, l.actor])).toEqual([
      ['TK-1', 'c0ffee', 'p-reviewer'],
      ['TK-1', 'c0ffee', 'p-reviewer'],
      ['TK-1', 'c0ffee', 'p-reviewer']
    ])
    // 已不在 review：不再快进
    expect((await call(r, 'merge_result', { taskId: 'TK-1', merged: true, commit: 'c0ffee' })).isError).toBe(true)
    expect(landCalls).toHaveLength(3)
  })

  describe('子仓库（docs/requirements/multi-repo.md）', () => {
    const change = { path: 'libs/web', branch: 'develop', commit: 'abcdef1234567' }
    let missing: string | undefined
    const gates: unknown[] = []
    const inReview = async (): Promise<{ w: Client; r: Client }> => {
      const w = await connect('p-worker')
      const r = await connect('p-reviewer')
      await call(w, 'task_create', { title: 'x', body: 'b', priority: 'P1' })
      await call(w, 'task_claim', { id: 'TK-1' })
      return { w, r }
    }
    beforeEach(() => {
      projectOver = { subRepos: [{ path: 'libs/web' }] }
      missing = undefined
      gates.length = 0
      subRepos = {
        collect: async () => [change],
        gate: async (t, o) => {
          gates.push([t.id, o])
          return o?.waiver !== undefined ? undefined : missing
        },
        view: async (t) => (t.subRepoChanges ?? []).map((c) => ({ ...c, state: 'missing' as const, detail: '还没合入' }))
      }
    })
    afterEach(() => {
      projectOver = {}
      subRepos = undefined
    })

    it('请求合并：记下改动并在 task_get 里列出；重新请求整体替换；有问题时拒绝，任务不进 review', async () => {
      const { w, r } = await inReview()
      subRepos = { ...subRepos!, collect: async () => { throw new Error('`libs/web`：有 1 个文件的改动没提交') } }
      const refused = await call(w, 'merge_request', { taskId: 'TK-1' })
      expect(refused.isError).toBe(true)
      expect(refused.content[0].text).toContain('没提交')
      expect((await board.getTask('TK-1')).status).toBe('in_progress')

      subRepos = { ...subRepos, collect: async () => [change] }
      expect((await call(w, 'merge_request', { taskId: 'TK-1' })).content[0].text).toContain('libs/web（abcdef1）')
      expect((await board.getTask('TK-1')).subRepoChanges).toEqual([change])
      expect((await call(r, 'task_get', { id: 'TK-1' })).content[0].text).toContain('`libs/web`：提交 abcdef1 → 工作分支 `develop`（未合入：还没合入）')

      await call(r, 'merge_result', { taskId: 'TK-1', merged: false, reason: 'other', note: '改一下' })
      subRepos = { ...subRepos, collect: async () => [] }
      await call(w, 'task_update', { id: 'TK-1', status: 'in_progress' })
      await call(w, 'merge_request', { taskId: 'TK-1' })
      expect((await board.getTask('TK-1')).subRepoChanges).toEqual([])
    })

    it('不带 commit 登记和手动改成「已合并」都要核对：漏合被拒，任务留在 review；补上后通过', async () => {
      const { w, r } = await inReview()
      await call(w, 'merge_request', { taskId: 'TK-1' })
      missing = 'libs/web 还没合入'
      for (const res of [await call(r, 'merge_result', { taskId: 'TK-1', merged: true }), await call(w, 'task_update', { id: 'TK-1', status: 'merged' })]) {
        expect(res.isError).toBe(true)
        expect(res.content[0].text).toContain('libs/web 还没合入')
      }
      expect((await board.getTask('TK-1')).status).toBe('review')
      missing = undefined
      // 只改了子仓库：不带 commit 也能登记
      expect((await call(r, 'merge_result', { taskId: 'TK-1', merged: true })).isError).toBeFalsy()
      expect((await board.getTask('TK-1')).status).toBe('merged')
    })

    it('放行：只有 reviewer 能用，理由必填；理由记进进展；带 commit 时交给快进前的核对', async () => {
      const { w, r } = await inReview()
      await call(w, 'merge_request', { taskId: 'TK-1' })
      missing = 'libs/web 还没合入'
      expect((await call(r, 'merge_result', { taskId: 'TK-1', merged: true, subRepoWaiver: ' ' })).content[0].text).toContain('必须写明放行的理由')
      expect((await call(w, 'merge_result', { taskId: 'TK-1', merged: true, subRepoWaiver: '压缩' })).content[0].text).toContain('只有 reviewer')
      expect((await call(r, 'merge_result', { taskId: 'TK-1', merged: false, subRepoWaiver: '压缩' })).isError).toBe(true)
      expect((await board.getTask('TK-1')).status).toBe('review')
      landNext = { kind: 'landed', commit: 'f00dfeed', removed: [] }
      await call(r, 'merge_result', { taskId: 'TK-1', merged: true, commit: 'c0ffee', note: '意见', subRepoWaiver: '压缩提交合入' })
      expect(landCalls.at(-1)?.[1]).toMatchObject({ subRepoWaiver: '压缩提交合入' })
      const t = await board.getTask('TK-1')
      expect(t).toMatchObject({ status: 'merged', subRepoWaiver: '压缩提交合入', reviewNote: '意见' })
      expect(t.body).toContain('由 reviewer 放行：压缩提交合入')
    })

    it('没登记的项目：不接受放行，任务上不出现子仓库字段', async () => {
      projectOver = {}
      subRepos = { ...subRepos!, collect: async () => undefined }
      const { w, r } = await inReview()
      expect((await call(w, 'merge_request', { taskId: 'TK-1' })).content[0].text).toBe('已请求合并 TK-1')
      expect((await board.getTask('TK-1')).subRepoChanges).toBeUndefined()
      expect((await call(r, 'merge_result', { taskId: 'TK-1', merged: true, subRepoWaiver: 'x' })).content[0].text).toContain('没有登记子仓库')
      expect((await call(r, 'merge_result', { taskId: 'TK-1', merged: true })).isError).toBeFalsy()
    })
  })

  it('单独修改 / 清除 notBefore：task-manager 可以，无关会话不行，非 todo 报错（TK-104）', async () => {
    const w = await connect('p-worker')
    const u = await connect('p-ui-worker')
    const tm = await connect('p-task-manager')
    await call(w, 'task_create', { title: '做按钮', body: 'b', priority: 'P1' })
    await call(w, 'task_claim', { id: 'TK-1' })
    const early = await call(tm, 'task_update', { id: 'TK-1', notBefore: '2026-11-17T18:00:00+08:00' })
    expect(early.isError).toBe(true)
    expect(early.content[0].text).toContain('只有 todo 状态的任务可以单独修改 notBefore')
    await call(w, 'task_update', { id: 'TK-1', status: 'todo', note: '先放一放', notBefore: '2099-01-01T00:00:00+08:00' })
    const denied = await call(u, 'task_update', { id: 'TK-1', notBefore: '2026-11-17T18:00:00+08:00' })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有任务负责人本人、task-manager 和 architect')
    expect((await call(tm, 'task_update', { id: 'TK-1', notBefore: '2026-11-17T18:00:00+08:00' })).isError).toBeUndefined()
    expect((await board.getTask('TK-1')).notBefore).toBe('2026-11-17T10:00:00.000Z')
    expect((await call(tm, 'task_update', { id: 'TK-1', notBefore: '' })).isError).toBeUndefined()
    expect((await board.getTask('TK-1')).notBefore).toBeUndefined()
  })

  it('分支撞名（TK-202）：基础名已被别的项目占用时换名，绝不复用；暂停后恢复仍沿用自己的原分支', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: '中文标题', body: 'b', priority: 'P1' })
    await call(w, 'task_create', { title: '另一个中文标题', body: 'b', priority: 'P1' })
    existingBranches.add('task/TK-1-item')
    expect((await call(w, 'task_claim', { id: 'TK-1' })).content[0].text).toContain('分支：task/TK-1-item-p')
    expect((await board.getTask('TK-1')).branch).toBe('task/TK-1-item-p')
    existingBranches.add('task/TK-2-item')
    existingBranches.add('task/TK-2-item-p')
    await call(w, 'task_claim', { id: 'TK-2' })
    expect((await board.getTask('TK-2')).branch).toBe('task/TK-2-item-p-2')
    // 暂停后恢复：沿用原分支（即使它已存在于仓库里）
    existingBranches.add('task/TK-1-item-p')
    const tm = await connect('p-task-manager')
    await call(tm, 'task_update', { id: 'TK-1', status: 'todo', note: '暂停' })
    expect((await call(w, 'task_claim', { id: 'TK-1' })).content[0].text).toContain('沿用已有分支：task/TK-1-item-p')
  })

  it('task_get / discussion_get 列出促成它的对话与在别处的答复（TK-560）', async () => {
    enableTimeline(dir)
    const a = await connect('p-architect')
    const u = await events.append({ actor: 'user', kind: 'user_input', text: '加一个按钮' })
    await call(a, 'task_create', { title: '做按钮', body: 'b', priority: 'P1', level: 3, inputSeq: u.seq })
    await call(a, 'message_to_user', { markdown: '已建任务', inputSeq: u.seq })
    const text = (await call(a, 'task_get', { id: 'TK-1' })).content[0].text
    expect(text).toContain('## 相关对话')
    expect(text).toMatch(/用户（促成它的对话）\n\n加一个按钮[\s\S]*促成它的对话）\n\n已建任务/)
    await call(a, 'discussion_create', { title: '颜色', body: '选什么颜色' })
    expect((await call(a, 'discussion_get', { id: 'D-1' })).content[0].text).not.toContain('## 相关对话')
  })

  it('followUp（TK-609）：归到上一条主入口消息，可撤销；移出后不再生效，重开数据库仍记得', async () => {
    enableTimeline(dir)
    const a = await connect('p-architect')
    const first = await events.append({ actor: 'user', kind: 'user_input', text: '加一个按钮' })
    const second = await events.append({ actor: 'user', kind: 'user_input', text: '要蓝色的' })
    const stored = async (): Promise<number | undefined> => (await events.list()).find((e) => e.seq === second.seq)?.followUpOf

    const refused = await call(a, 'message_to_user', { markdown: '好', followUp: true })
    expect(refused.isError).toBe(true)
    expect(refused.content[0].text).toContain('inputSeq')
    expect((await events.list()).some((e) => e.text === '好')).toBe(false)

    expect((await call(a, 'message_to_user', { markdown: '马上', inputSeq: second.seq, followUp: true, ack: true })).content[0].text).toContain(`#${first.seq}`)
    expect(await stored()).toBe(first.seq)
    await call(a, 'message_to_user', { markdown: '改主意', inputSeq: second.seq })
    expect(await stored()).toBe(first.seq)
    await call(a, 'message_to_user', { markdown: '另一件事', inputSeq: second.seq, followUp: false })
    expect(await stored()).toBeUndefined()

    await call(a, 'task_create', { title: '做按钮', body: 'b', priority: 'P1', level: 3, inputSeq: second.seq, followUp: true })
    expect(await stored()).toBe(first.seq)
    events.setFollowUp(second.seq, 'remove')
    events.close()
    expect(await stored()).toBeUndefined()
    expect((await call(a, 'message_to_user', { markdown: '再标', inputSeq: second.seq, followUp: true })).content[0].text).toContain('移出')
    expect(await stored()).toBeUndefined()
  })

  it('任务暂停 / 释放：负责人本人与 task-manager 可以，其他会话不行；原因必填；claim 沿用原分支并提示（TK-88）', async () => {
    const w = await connect('p-worker')
    const u = await connect('p-ui-worker')
    const tm = await connect('p-task-manager')
    await call(w, 'task_create', { title: '做按钮', body: 'b', priority: 'P1' })
    expect((await call(w, 'task_claim', { id: 'TK-1' })).content[0].text).toContain('分支：task/TK-1-')
    const other = await call(u, 'task_update', { id: 'TK-1', status: 'todo', note: '我想停' })
    expect(other.isError).toBe(true)
    expect(other.content[0].text).toContain('只有任务负责人本人、task-manager 和 architect')
    const noNote = await call(w, 'task_update', { id: 'TK-1', status: 'todo' })
    expect(noNote.isError).toBe(true)
    expect((await call(tm, 'task_update', { id: 'TK-1', status: 'todo', note: '用户要求 18:00 后再做', notBefore: '2026-11-16T18:00:00+08:00' })).isError).toBeUndefined()
    const list = (await call(tm, 'task_list', {})).content[0].text
    expect(list).toContain('TK-1 [todo]')
    expect(list).toContain('已暂停：用户要求 18:00 后再做')
    expect((await call(tm, 'task_get', { id: 'TK-1' })).content[0].text).toContain('已暂停：用户要求 18:00 后再做')
    const resumed = (await call(u, 'task_claim', { id: 'TK-1' })).content[0].text
    expect(resumed).toContain('沿用已有分支')
    expect(resumed).toContain('git switch')
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'in_progress', assignee: 'p-ui-worker' })
    // 负责人本人也可以释放
    expect((await call(u, 'task_update', { id: 'TK-1', status: 'todo', note: '自己放一放' })).isError).toBeUndefined()
  })

  it('guide：不传 topic 列出 topic；读取按角色替换占位符；不存在报错并列出可用 topic；所有角色可调（TK-429）', async () => {
    const tm = await connect('p-task-manager')
    const w = await connect('p-worker')
    const list = (await call(tm, 'guide', {})).content[0].text
    expect(list).toContain('- README — ')
    const text = (await call(w, 'guide', { topic: 'README' })).content[0].text
    expect(text).toContain('# guide topic 写法')
    expect(text).not.toContain('{{')
    const bad = await call(w, 'guide', { topic: 'nope' })
    expect(bad.isError).toBe(true)
    expect(bad.content[0].text).toContain('- README — ')
  })

  it('task_list(updatedSince)：只列出该时间之后有变化的任务；非法时间报错', async () => {
    const tm = await connect('p-task-manager')
    await call(tm, 'task_create', { title: '甲', body: 'b', priority: 'P1', level: 3 })
    const touched = (await board.getTask('TK-1')).updatedAt
    expect((await call(tm, 'task_list', { updatedSince: '2000-01-01T00:00:00Z' })).content[0].text).toContain('TK-1')
    // 严格大于：恰好等于最近变化时间的不返回
    expect((await call(tm, 'task_list', { updatedSince: touched })).content[0].text).toBe('（无任务）')
    expect((await call(tm, 'task_list', { updatedSince: '2999-01-01T00:00:00Z' })).content[0].text).toBe('（无任务）')
    const bad = await call(tm, 'task_list', { updatedSince: '昨天' })
    expect(bad.isError).toBe(true)
    expect(bad.content[0].text).toContain('updatedSince')
  })

  it('每天时段：只有 task-manager / architect 能设置与清除；task_get / task_list 显示；非法窗口报错（TK-103）', async () => {
    const w = await connect('p-worker')
    const tm = await connect('p-task-manager')
    const denied = await call(w, 'task_create', { title: '压测', body: 'b', priority: 'P2', schedule: { window: '18:00-09:00' } })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有 task-manager 与 architect')
    const created = await call(tm, 'task_create', { title: '压测', body: 'b', priority: 'P2', schedule: { window: '18:00-09:00', tz: 'Asia/Shanghai' } })
    expect(created.isError).toBeUndefined()
    expect(created.content[0].text).toContain('每天时段 18:00-09:00')
    expect((await call(tm, 'task_list', {})).content[0].text).toContain('每天时段 18:00-09:00 Asia/Shanghai')
    expect((await call(tm, 'task_get', { id: 'TK-1' })).content[0].text).toContain('每天时段：18:00-09:00（Asia/Shanghai）')
    expect((await call(w, 'task_update', { id: 'TK-1', schedule: { window: '' } })).isError).toBe(true) // worker 不能清除
    expect((await call(tm, 'task_update', { id: 'TK-1', schedule: { window: '20:00-06:00' } })).isError).toBeUndefined()
    expect((await board.getTask('TK-1')).schedule).toEqual({ window: '20:00-06:00' })
    expect((await call(tm, 'task_update', { id: 'TK-1', schedule: { window: 'bad' } })).isError).toBe(true)
    expect((await call(tm, 'task_update', { id: 'TK-1', schedule: { window: '' } })).isError).toBeUndefined() // 空 window = 清除
    expect((await board.getTask('TK-1')).schedule).toBeUndefined()
  })

  it('task_claim（D-32）：没有派给自己的任务不能认领；已派给自己的任务确认后保持 in_progress', async () => {
    const r = await connect('p-reviewer')
    const w = await connect('p-worker')
    const u = await connect('p-ui-worker')
    await call(r, 'task_create', { title: 'A', body: 'b', priority: 'P1' })
    const denied = await callRaw(w, 'task_claim', { id: 'TK-1' })
    expect(denied.isError).toBe(true)
    expect((await board.getTask('TK-1')).status).toBe('todo')
    await board.dispatchTask('TK-1', 'p-ui-worker', '测试派单')
    expect((await callRaw(w, 'task_claim', { id: 'TK-1' })).isError).toBe(true) // 派给别人
    expect((await callRaw(u, 'task_claim', { id: 'TK-1' })).isError).toBeFalsy()
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'in_progress', assignee: 'p-ui-worker' })
  })

  it('task_create 不再有 worker 参数（D-32）：传了也被忽略，任务仍是 todo 且无负责人', async () => {
    const r = await connect('p-reviewer')
    const res = await call(r, 'task_create', { title: 'A', body: 'b', priority: 'P1', worker: 'p-ui-worker' })
    expect(res.isError).toBeFalsy()
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'todo' })
    expect((await board.getTask('TK-1')).assignee).toBeUndefined()
  })

  it('带 worker 参数：task_create / task_update 照常成功，返回里有废弃提示；不带则没有提示（TK-208）', async () => {
    const r = await connect('p-reviewer')
    const created = await call(r, 'task_create', { title: 'A', body: 'b', priority: 'P1', worker: 'p-ui-worker' })
    expect(created.isError).toBeFalsy()
    expect(created.content[0].text).toContain('已创建任务 TK-1')
    expect(created.content[0].text).toContain('指定执行者已废弃（D-32），已忽略 worker 参数')
    expect('worker' in (await board.getTask('TK-1'))).toBe(false)
    const updated = await call(r, 'task_update', { id: 'TK-1', priority: 'P0', worker: 'p-ui-worker' })
    expect(updated.isError).toBeFalsy()
    expect(updated.content[0].text).toContain('指定执行者已废弃（D-32）')
    expect(await board.getTask('TK-1')).toMatchObject({ priority: 'P0' })
    expect('worker' in (await board.getTask('TK-1'))).toBe(false)
    const plain = await call(r, 'task_create', { title: 'B', body: 'b', priority: 'P1' })
    expect(plain.content[0].text).not.toContain('已废弃')
  })

  it('task_update 可改 priority 与 title', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: 'A', body: 'b', priority: 'P2' })
    const r = await call(w, 'task_update', { id: 'TK-1', priority: 'P0', title: 'B' })
    expect(r.isError).toBeFalsy()
    expect(await board.getTask('TK-1')).toMatchObject({ priority: 'P0', title: 'B' })
    expect((await call(w, 'task_update', { id: 'TK-1', priority: 'P9' })).isError).toBe(true)
  })

  it('任务级别（D-40）：task_create 必填 level；旧参数报错；只有 architect / task-manager 能改；task_escalate 只能调小', async () => {
    const pm = await connect('p-task-manager')
    const w = await connect('p-worker')
    const noLevel = await callRaw(pm, 'task_create', { title: 'A', body: 'b', priority: 'P1' })
    expect(noLevel.isError).toBe(true)
    expect(noLevel.content[0].text).toContain('缺少 level')
    const legacy = await callRaw(pm, 'task_create', { title: 'A', body: 'b', priority: 'P1', complexity: 'low', clarity: 'clear', expedite: true })
    expect(legacy.isError).toBe(true)
    expect(legacy.content[0].text).toContain('已废弃（D-40）')
    expect(legacy.content[0].text).toContain('P0')
    const ok = await callRaw(pm, 'task_create', { title: 'A', body: 'b', priority: 'P1', level: 4 })
    expect(ok.content[0].text).toContain('4 级')
    expect((await board.getTask('TK-1')).level).toBe(4)
    expect((await callRaw(pm, 'task_update', { id: 'TK-1', complexity: 'high' })).isError).toBe(true)
    expect((await callRaw(w, 'task_update', { id: 'TK-1', level: 2 })).isError).toBe(true)
    expect((await callRaw(pm, 'task_update', { id: 'TK-1', level: 3 })).isError).toBeFalsy()
    expect((await call(pm, 'task_get', { id: 'TK-1' })).content[0].text).toContain('级别：3 级（可接档位：M）')
    await call(w, 'task_claim', { id: 'TK-1' })
    expect((await callRaw(w, 'task_escalate', { id: 'TK-1', reason: 'r', level: 4 })).isError).toBe(true)
    const esc = await callRaw(w, 'task_escalate', { id: 'TK-1', reason: '要设计', level: 1 })
    expect(esc.content[0].text).toContain('1 级（可接档位：H）')
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'todo', level: 1 })
  })

  it('merged clears stale conflicts', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: 'A', body: 'b', priority: 'P0' })
    await call(w, 'task_claim', { id: 'TK-1' })
    await call(w, 'task_update', { id: 'TK-1', status: 'in_progress' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    await call(w, 'merge_result', { taskId: 'TK-1', merged: false, conflicts: ['a.ts'] })
    await call(w, 'task_update', { id: 'TK-1', status: 'review' })
    await call(w, 'merge_result', { taskId: 'TK-1', merged: true })
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'merged', conflicts: [] })
    expect((await call(w, 'task_get', { id: 'TK-1' })).content[0].text).not.toContain('冲突文件')
  })

  it('task flow over MCP', async () => {
    const w = await connect('p-worker')
    const r = await connect('p-reviewer')
    await call(w, 'task_create', { title: 'Do Thing', body: 'b', priority: 'P1' })
    const claim = await call(w, 'task_claim', { id: 'TK-1' })
    expect(claim.content[0].text).toContain('task/TK-1-do-thing')
    await call(w, 'task_update', { id: 'TK-1', status: 'in_progress', note: 'working' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    const res = await call(r, 'merge_result', { taskId: 'TK-1', merged: false, conflicts: ['a.ts'] })
    expect(res.isError).toBeFalsy()
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'rejected', conflicts: ['a.ts'] })
    const all = await events.list()
    expect(all.filter((e) => e.kind === 'merge_requested').map((e) => e.actor)).toEqual(['p-worker'])
    expect(all.filter((e) => e.kind === 'merge_result').map((e) => e.actor)).toEqual(['p-reviewer'])
    expect(all.map((e) => e.actor)).toEqual([
      'p-worker', 'flagship', 'p-worker', 'p-worker', 'p-worker', 'p-worker', 'p-reviewer', 'p-reviewer'
    ])
  })

  it('merge_result 结构化打回：conflicts 默认 conflict；checks_failed 存检查输出并截断尾部；非法 reason 报错', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: 'A', body: 'b', priority: 'P0' })
    await call(w, 'task_claim', { id: 'TK-1' })
    await call(w, 'task_update', { id: 'TK-1', status: 'in_progress' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    await call(w, 'merge_result', { taskId: 'TK-1', merged: false, conflicts: ['a.ts'] })
    expect((await board.getTask('TK-1')).lastRejection).toMatchObject({ reason: 'conflict', conflicts: ['a.ts'] })
    await call(w, 'task_update', { id: 'TK-1', status: 'in_progress' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    const big = 'x'.repeat(20000) + 'LAST-LINE'
    await call(w, 'merge_result', { taskId: 'TK-1', merged: false, reason: 'checks_failed', note: 'yarn test', checkOutput: big })
    const t = await board.getTask('TK-1')
    expect(t.lastRejection).toMatchObject({ reason: 'checks_failed', note: 'yarn test' })
    expect(t.lastRejection?.conflicts).toBeUndefined()
    expect(t.lastRejection?.checkOutput?.endsWith('LAST-LINE')).toBe(true)
    expect((t.lastRejection?.checkOutput ?? '').length).toBeLessThan(8200)
    expect((await call(w, 'merge_result', { taskId: 'TK-1', merged: false, reason: 'bogus' })).isError).toBe(true)
  })

  it('merge_result merged:true 的 note 存为 reviewNote，不产生 lastRejection', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: 'A', body: 'b', priority: 'P0' })
    await call(w, 'task_claim', { id: 'TK-1' })
    await call(w, 'task_update', { id: 'TK-1', status: 'in_progress' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    await call(w, 'merge_result', { taskId: 'TK-1', merged: true, note: '与 D-2 略有出入' })
    const t = await board.getTask('TK-1')
    expect(t.reviewNote).toBe('与 D-2 略有出入')
    expect(t.lastRejection).toBeUndefined()
  })

  it('merge_result merged:true marks merged', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: 'A', body: 'b', priority: 'P0' })
    await call(w, 'task_claim', { id: 'TK-1' })
    await call(w, 'task_update', { id: 'TK-1', status: 'in_progress' })
    await call(w, 'merge_request', { taskId: 'TK-1' })
    await call(w, 'merge_result', { taskId: 'TK-1', merged: true })
    expect((await board.getTask('TK-1')).status).toBe('merged')
  })

  it('discussion_reply records caller as author', async () => {
    const w = await connect('p-worker')
    const r = await connect('p-reviewer')
    await call(w, 'discussion_create', { title: 'Q', body: 'why', needsUser: false })
    await call(r, 'discussion_reply', { id: 'D-1', body: 'because', author: 'evil' })
    const d = await board.getDiscussion('D-1')
    expect(d.body).toContain('· p-reviewer')
    expect(d.body).not.toContain('evil')
  })

  it('invalid transition returns isError', async () => {
    const w = await connect('p-worker')
    await call(w, 'task_create', { title: 'A', body: 'b', priority: 'P2' })
    const res = await call(w, 'merge_result', { taskId: 'TK-1', merged: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('不能从状态 todo 迁移到 merged')
  })

  it('route_note 可带 inputSeq（关联用户输入）与 ref（讨论 id），写进 routed 事件', async () => {
    const w = await connect('p-worker')
    await call(w, 'route_note', { target: 'p-architect', summary: '需求', inputSeq: 7 })
    await call(w, 'route_note', { target: 'p-architect', summary: '讨论回复', ref: 'D-2' })
    const routed = (await events.list()).filter((e) => e.kind === 'routed')
    expect(routed[0]).toMatchObject({ text: '→ p-architect: 需求', inputSeq: 7 })
    expect(routed[0].ref).toBeUndefined()
    expect(routed[1]).toMatchObject({ ref: 'D-2' })
    expect(routed[1].inputSeq).toBeUndefined()
    expect((await call(w, 'route_note', { target: 'x', summary: 'y', inputSeq: 0 })).isError).toBe(true)
  })

  it('question_to_user：新建 needs-user 讨论（提问者自动订阅、选项渲染）并写提问事件', async () => {
    const w = await connect('p-worker')
    const r = await call(w, 'question_to_user', { title: '先做哪个？', body: '两个方案都可行。', options: ['方案 A', ' 方案 B ', ''] })
    expect(r.isError).toBeFalsy()
    expect(r.content[0].text).toContain('D-1')
    const d = await board.getDiscussion('D-1')
    expect(d).toMatchObject({ status: 'needs-user', title: '先做哪个？', createdBy: 'p-worker', subscribers: ['p-worker'] })
    expect(d.body).toContain('两个方案都可行。')
    // TK-223：旧 options 参数转成一道单选题（可读 markdown + 隐藏表单数据）；D-73：主题里不放表单，另起一条提问评论
    const parsed = parseDiscussionBody(d.body)
    expect(parsed?.question).toBe('两个方案都可行。')
    expect(parseForm(parsed?.question ?? '')).toBeNull()
    expect(parsed?.entries).toHaveLength(1)
    expect(parsed?.entries[0]).toMatchObject({ author: 'p-worker' })
    expect(parsed?.entries[0]?.body).toContain('1. 方案 A\n2. 方案 B')
    expect(parseForm(parsed?.entries[0]?.body ?? '')).toEqual([{ id: 'q1', prompt: '请选择', type: 'single', options: ['方案 A', '方案 B'] }])
    expect(d.pendingQuestions).toBe(1)
    const all = await events.list()
    expect(all.find((e) => e.kind === 'question_to_user')).toMatchObject({ actor: 'p-worker', ref: 'D-1', text: '先做哪个？' })
    expect(all.some((e) => e.kind === 'discussion_created' && e.ref === 'D-1')).toBe(true)
  })

  it('question_to_user / discussion_reply 带 questions：正文含可读文本与隐藏表单数据；非法题目报错（TK-223）', async () => {
    const w = await connect('p-worker')
    const qs = [
      { id: 'q1', prompt: '选哪个？', type: 'single', options: ['A', 'B'], recommended: [0] },
      { id: 'q2', prompt: '开哪些？', type: 'multi', options: ['x', 'y'] }
    ]
    expect((await call(w, 'question_to_user', { title: 'Q', body: '请选择', questions: qs })).isError).toBeFalsy()
    const d = await board.getDiscussion('D-1')
    expect(d.body).toContain('（可多选）')
    const parsed = parseDiscussionBody(d.body)
    expect(parseForm(parsed?.question ?? '')).toBeNull() // 主题里没有表单
    expect(parseForm(parsed?.entries[0]?.body ?? '')).toMatchObject([{ id: 'q1' }, { id: 'q2' }])
    expect((await call(w, 'discussion_reply', { id: 'D-1', body: '追问', status: 'needs-user', questions: qs })).isError).toBeFalsy()
    expect(questionComments((await board.getDiscussion('D-1')).body)).toHaveLength(2)
    const bad = await call(w, 'question_to_user', { title: 'Q2', body: 'x', questions: [{ id: 'q1', prompt: 'p', type: 'single', options: ['only'] }] })
    expect(bad.isError).toBe(true)
  })

  it('questions 的 optional 被 schema 接受并存进表单数据；正文标（选填）（TK-404）', async () => {
    const w = await connect('p-worker')
    const qs = [
      { id: 'q1', prompt: '选哪个？', type: 'single', options: ['A', 'B'] },
      { id: 'q2', prompt: '补充？', type: 'text', optional: true }
    ]
    expect((await call(w, 'question_to_user', { title: 'Q', body: '请选择', questions: qs })).isError).toBeFalsy()
    const d = await board.getDiscussion('D-1')
    expect(d.body).toContain('（选填）')
    const form = parseForm(parseDiscussionBody(d.body)?.entries[0]?.body ?? '')
    expect(form?.map((q) => q.optional)).toEqual([undefined, true])
  })

  it('images 附图：复制进项目附件目录并在正文末尾追加 markdown 图片；非法路径 / 类型 / 大小被拒绝（TK-225）', async () => {
    const w = await connect('p-worker')
    const png = join(dir, 'a.png')
    const svg = join(dir, 'b.svg')
    await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>')
    expect((await call(w, 'discussion_create', { title: 'T', body: '看图', needsUser: false, images: [png, svg] })).isError).toBeFalsy()
    const body = (await board.getDiscussion('D-1')).body
    const refs = [...body.matchAll(/!\[图 (\d)\]\(attachments\/([^)]+)\)/g)]
    expect(refs.map((m) => m[1])).toEqual(['1', '2'])
    for (const m of refs) expect((await stat(join(dir, 'attachments', m[2] as string))).isFile()).toBe(true)
    expect(refs[1]?.[2]).toMatch(/\.svg$/)
    // 回复 / 提问 / 任务留言同样支持
    expect((await call(w, 'discussion_reply', { id: 'D-1', body: '补图', images: [png] })).isError).toBeFalsy()
    expect((await board.getDiscussion('D-1')).body).toContain('补图\n\n![图 1](attachments/')
    expect((await call(w, 'question_to_user', { title: 'Q', body: '选哪个', images: [png] })).isError).toBeFalsy()
    // 拒绝：不存在、相对路径、非图片扩展名、空文件、超大
    const txt = join(dir, 'c.txt')
    await writeFile(txt, 'x')
    const empty = join(dir, 'empty.png')
    await writeFile(empty, '')
    const big = join(dir, 'big.png')
    await writeFile(big, Buffer.alloc(10 * 1024 * 1024 + 1))
    for (const bad of [join(dir, 'nope.png'), 'rel/a.png', txt, empty, big]) {
      const r = await call(w, 'discussion_reply', { id: 'D-1', body: 'x', images: [bad] })
      expect(r.isError).toBe(true)
    }
    expect((await board.getDiscussion('D-1')).body).not.toContain('\n\nx')
  })

  it('question_to_user 没有选项时正文原样；标题不能为空', async () => {
    const w = await connect('p-worker')
    await call(w, 'question_to_user', { title: 'Q', body: '自由回答即可' })
    expect((await board.getDiscussion('D-1')).body).not.toContain('## 选项')
    expect((await call(w, 'question_to_user', { title: '', body: 'x' })).isError).toBe(true)
  })

  it('post_to_user 是 message_to_user 的兼容别名（旧会话仍可用），工具描述标注已废弃', async () => {
    const w = await connect('p-worker')
    expect((await call(w, 'post_to_user', { markdown: 'old' })).isError).toBeFalsy()
    expect((await events.list()).find((e) => e.text === 'old')).toMatchObject({ kind: 'message_to_user', actor: 'p-worker' })
    const tools = (await w.listTools()).tools
    expect(tools.find((t) => t.name === 'post_to_user')?.description).toContain('已废弃')
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['message_to_user', 'question_to_user']))
  })

  it('merge_defer（TK-422）：仅 reviewer；任务必须在 review；记录给 deferMerge 并追加进展', async () => {
    const w = await connect('p-worker')
    const t = await call(w, 'task_create', { title: '待合并', body: 'x', priority: 'P1' })
    const id = /TK-\d+/.exec(t.content[0].text)?.[0] as string
    await call(w, 'task_claim', { id })
    const denied = await call(w, 'merge_defer', { taskId: id, reason: 'release_lock' })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有 reviewer')
    const r = await connect('p-reviewer')
    const notReview = await call(r, 'merge_defer', { taskId: id, reason: 'release_lock' })
    expect(notReview.isError).toBe(true)
    expect(notReview.content[0].text).toContain('不是待合并')
    await call(w, 'merge_request', { taskId: id })
    const ok = await call(r, 'merge_defer', { taskId: id, reason: 'dirty', detail: '有未提交改动' })
    expect(ok.isError).toBeFalsy()
    expect(deferred).toEqual([{ taskId: id, reason: 'dirty', detail: '有未提交改动' }])
    expect((await board.getTask(id)).body).toContain('合并暂缓：主工作目录不干净（有未提交改动）')
  })

  it('merge_defer 新流程引导（TK-46）：reviewer 的 cwd 是 worktree 时返回引导文字，不记录暂缓、不改任务', async () => {
    const w = await connect('p-worker')
    const t = await call(w, 'task_create', { title: '待合并二', body: 'x', priority: 'P1' })
    const id = /TK-\d+/.exec(t.content[0].text)?.[0] as string
    await call(w, 'task_claim', { id })
    await call(w, 'merge_request', { taskId: id })
    deferGuide = '新流程（reviewer 在自己的 worktree 合并）下不需要 merge_defer：……git switch -c review/<任务号>-<时间戳> main……'
    const r = await connect('p-reviewer')
    const guided = await call(r, 'merge_defer', { taskId: id, reason: 'dirty' })
    expect(guided.isError).toBeFalsy()
    expect(guided.content[0].text).toContain('git switch -c review/')
    expect(deferred).toEqual([]) // 没进暂缓跟踪：不会出现「解除 → 再暂缓」的空转
    expect((await board.getTask(id)).body).not.toContain('合并暂缓') // 没写任务留言
  })

  it('archive_plan_set（归档前沟通）：仅 architect；参数原样交给 submitArchivePlan', async () => {
    const w = await connect('p-worker')
    const denied = await call(w, 'archive_plan_set', { requestId: 'AR-1', include: [], cleanup: [] })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有 architect')
    const a = await connect('p-architect')
    const ok = await call(a, 'archive_plan_set', { requestId: ' AR-1 ', include: [{ path: '/repo/logs', reason: '运行日志' }], cleanup: [{ path: '/repo/.cache', reason: '缓存' }] })
    expect(ok.isError).toBeFalsy()
    expect(ok.content[0].text).toContain('AR-1')
    expect(archivePlans).toEqual([['AR-1', [{ path: '/repo/logs', reason: '运行日志' }], [{ path: '/repo/.cache', reason: '缓存' }]]])
  })

  it('stress_run（TK-438）：仅 reviewer；start / finish / status 转给 stress；finish 必须给 passed', async () => {
    const w = await connect('p-worker')
    const denied = await call(w, 'stress_run', { action: 'status' })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有 reviewer')
    const r = await connect('p-reviewer')
    expect((await call(r, 'stress_run', { action: 'status' })).content[0].text).toBe('没有正在跑的压力段')
    expect((await call(r, 'stress_run', { action: 'start' })).content[0].text).toContain('#1')
    const noPassed = await call(r, 'stress_run', { action: 'finish' })
    expect(noPassed.isError).toBe(true)
    expect(noPassed.content[0].text).toContain('必须给 passed')
    await call(r, 'stress_run', { action: 'finish', passed: false, failedTests: ['smoke › 主窗口'], screenshots: ['/repo/test-results/a.png'] })
    expect(stressCalls).toEqual([
      ['start', 'p-reviewer'],
      ['finish', { passed: false, failedTests: ['smoke › 主窗口'], screenshots: ['/repo/test-results/a.png'] }, 'p-reviewer']
    ])
  })

  it('stressCheck（TK-438）：只有 architect / task-manager 能设置；task_get 显示', async () => {
    const w = await connect('p-worker')
    const denied = await call(w, 'task_create', { title: '改界面', body: 'x', priority: 'P1', level: 3, stressCheck: true })
    expect(denied.isError).toBe(true)
    const a = await connect('p-architect')
    const r = await call(a, 'task_create', { title: '改界面', body: 'x', priority: 'P1', level: 3, stressCheck: true })
    expect(r.isError).toBeFalsy()
    const id = /TK-\d+/.exec(r.content[0].text)?.[0] as string
    expect((await board.getTask(id)).stressCheck).toBe(true)
    const wu = await call(w, 'task_update', { id, stressCheck: false })
    expect(wu.isError).toBe(true)
    expect((await call(a, 'task_update', { id, stressCheck: false })).isError).toBeFalsy()
    expect((await board.getTask(id)).stressCheck).toBeFalsy()
  })

  it('把关（本机看板 D-10 / TK-62）：关联着开着的讨论且负责人没回复时，merge_request 与 task_update(done) 被拒绝且状态不变；回复后通过；只关联已定论的讨论不设关', async () => {
    const w = await connect('p-worker')
    await board.createDiscussion({ title: '调研', body: '请调研 A 还是 B', needsUser: false, createdBy: 'p-architect' })
    await board.createDiscussion({ title: '已定论', body: '背景', needsUser: false, createdBy: 'p-architect' })
    await board.setDiscussionStatus('D-2', 'user', 'settled')
    await call(w, 'task_create', { title: '调研 A 与 B', body: 'b', priority: 'P1', discussions: ['D-1'] })
    await call(w, 'task_create', { title: '导入数据', body: 'b', priority: 'P1', discussions: ['D-1'] })
    await call(w, 'task_create', { title: '按定论做', body: 'b', priority: 'P1', discussions: ['D-2'] })
    await call(w, 'task_create', { title: '不关联', body: 'b', priority: 'P1' })
    // app 派单后由负责人确认接手（call 会在 task_claim 前派给 p-worker）
    for (const id of ['TK-1', 'TK-2', 'TK-3', 'TK-4']) expect((await call(w, 'task_claim', { id })).isError).toBeFalsy()

    // 没回复：两条路都被拒绝，任务状态不变
    const mr = await call(w, 'merge_request', { taskId: 'TK-1' })
    expect(mr.isError).toBe(true)
    expect(mr.content[0].text).toContain('TK-1 关联着开着的讨论 D-1，但任务负责人 p-worker 回复过')
    expect(mr.content[0].text).toContain('请先用 discussion_reply(D-1, …) 写明结果')
    expect(mr.content[0].text).toContain('再 merge_request')
    expect((await board.getTask('TK-1')).status).toBe('in_progress')
    const done = await call(w, 'task_update', { id: 'TK-2', status: 'done' })
    expect(done.isError).toBe(true)
    expect(done.content[0].text).toContain('再 task_update(status="done")')
    expect((await board.getTask('TK-2')).status).toBe('in_progress')

    // 只关联已定论的讨论、没有关联讨论：不设关
    expect((await call(w, 'merge_request', { taskId: 'TK-3' })).isError).toBeFalsy()
    expect((await call(w, 'task_update', { id: 'TK-4', status: 'done' })).isError).toBeFalsy()

    // 负责人在开着的讨论里回复后：两条路都通过；别人的回复不算
    await call(await connect('p-architect'), 'discussion_reply', { id: 'D-1', body: '我来补一句' })
    expect((await call(w, 'merge_request', { taskId: 'TK-1' })).isError).toBe(true)
    await call(w, 'discussion_reply', { id: 'D-1', body: '结论：采用 A，文档 docs/plan.md' })
    expect((await call(w, 'merge_request', { taskId: 'TK-1' })).isError).toBeFalsy()
    expect((await board.getTask('TK-1')).status).toBe('review')
    expect((await call(w, 'task_update', { id: 'TK-2', status: 'done' })).isError).toBeFalsy()
    expect((await board.getTask('TK-2')).status).toBe('done')
    // 回复不改讨论状态
    expect((await board.getDiscussion('D-1')).status).toBe('discussing')
    // 工具描述里写明了这道关
    const tools = await (await connect('p-worker')).listTools()
    expect(tools.tools.find((x) => x.name === 'merge_request')?.description).toContain('开着的讨论')
    expect(tools.tools.find((x) => x.name === 'task_update')?.description).toContain('开着的讨论')
  })

  it('task_create selfAssign（D-79）：仅 architect；创建即 in_progress、负责人是 architect、返回分支名；其他角色报错', async () => {
    const w = await connect('p-worker')
    const denied = await call(w, 'task_create', { title: '想自己做', body: 'x', priority: 'P1', selfAssign: true })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有 architect 可以用 selfAssign')
    const a = await connect('p-architect')
    const r = await call(a, 'task_create', { title: '发布 v9', body: 'x', priority: 'P1', selfAssign: true })
    expect(r.isError).toBeFalsy()
    const id = /TK-\d+/.exec(r.content[0].text)?.[0] as string
    expect(r.content[0].text).toMatch(/分支：task\/TK-\d+-/)
    const t = await board.getTask(id)
    expect(t).toMatchObject({ status: 'in_progress', assignee: 'p-architect', selfAssigned: true })
    expect(t.confirmedAt).toBeDefined()
    expect(t.branch).toMatch(/^task\/TK-\d+-/)
    expect(t.dispatchedAt).toBeUndefined()
    expect((await call(a, 'task_get', { id })).content[0].text).toContain('architect 自己执行')
    // 释放回 todo 后不再保留标记，按普通任务处理
    await call(a, 'task_update', { id, status: 'todo', note: '改交给 worker' })
    expect((await board.getTask(id)).selfAssigned).toBeUndefined()
  })

  it('profile_set：新参数 modelProvider 正常；旧参数名 envProfile 仍生效并提示改名（TK-285）', async () => {
    const a = await connect('p-architect')
    const slotsOf = (key: 'modelProvider' | 'envProfile'): Record<string, unknown> =>
      Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((slot) => [slot, { model: 'opus', [key]: 'glm' }]))
    const fresh = await call(a, 'profile_set', { name: '组', slots: slotsOf('modelProvider') })
    expect(fresh.isError).toBeFalsy()
    expect(fresh.content[0].text).not.toContain('已改名')
    const legacy = await call(a, 'profile_set', { name: '组', slots: slotsOf('envProfile') })
    expect(legacy.isError).toBeFalsy()
    expect(legacy.content[0].text).toContain('envProfile 已改名为 modelProvider')
    expect(profileSets).toHaveLength(2)
    expect(profileSets[1]['plan']).toEqual({ model: 'opus', modelProvider: 'glm' })
  })

  it('memory_get / memory_append / memory_update：按角色存取，写 memory_updated 事件并触发提示词刷新回调', async () => {
    const w = await connect('p-worker')
    const empty = await call(w, 'memory_get')
    expect(empty.content[0].text).toContain('（空）')
    const version = /version: (\w+)/.exec(empty.content[0].text)?.[1] ?? ''
    expect((await call(w, 'memory_append', { note: '提交信息用英文' })).isError).toBeFalsy()
    const got = await call(w, 'memory_get')
    expect(got.content[0].text).toContain('提交信息用英文')
    expect(got.content[0].text).toContain('最后修改：p-worker')
    expect((await memory.read('worker')).content).toContain('提交信息用英文') // 按角色（sessionNames: worker → p-worker）存放
    const v2 = /version: (\w+)/.exec(got.content[0].text)?.[1] ?? ''
    expect(v2).not.toBe(version)
    // 整理：version 正确 → 成功
    expect((await call(w, 'memory_update', { content: '- 整理后\n', version: v2 })).isError).toBeFalsy()
    expect((await memory.read('worker')).content).toBe('- 整理后\n')
    const all = await events.list()
    expect(all.filter((e) => e.kind === 'memory_updated').map((e) => [e.actor, e.ref])).toEqual([
      ['p-worker', 'worker'],
      ['p-worker', 'worker']
    ])
    expect(memoryChanges).toEqual(['worker', 'worker'])
  })

  it('memory_update 的 version 过期（用户或别人刚改过）：拒绝，返回当前内容，不覆盖', async () => {
    const w = await connect('p-worker')
    await call(w, 'memory_append', { note: 'a' })
    const stale = /version: (\w+)/.exec((await call(w, 'memory_get')).content[0].text)?.[1] ?? ''
    await memory.update('worker', '用户在界面改的内容\n', stale, 'user')
    const r = await call(w, 'memory_update', { content: '我的整理', version: stale })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('刚被修改过')
    expect(r.content[0].text).toContain('用户在界面改的内容')
    expect((await memory.read('worker')).content).toBe('用户在界面改的内容\n')
  })

  it('memory_append 超过 16KB 上限：拒绝并提示整理；各角色的 memory 互相隔离', async () => {
    const w = await connect('p-worker')
    const r = await connect('p-reviewer')
    await call(w, 'memory_append', { note: 'worker 的' })
    expect((await call(r, 'memory_get')).content[0].text).toContain('（空）')
    const v = /version: (\w+)/.exec((await call(w, 'memory_get')).content[0].text)?.[1] ?? ''
    await call(w, 'memory_update', { content: 'x'.repeat(16 * 1024), version: v })
    const big = await call(w, 'memory_append', { note: '再来一条' })
    expect(big.isError).toBe(true)
    expect(big.content[0].text).toContain('memory_update 整理')
    expect((await call(w, 'memory_append', { note: '   ' })).isError).toBe(true)
  })

  it('message_to_user, route_note, project_info and session_hello', async () => {
    const w = await connect('p-worker')
    await call(w, 'message_to_user', { markdown: '**hi**' })
    await call(w, 'route_note', { target: 'p-reviewer', summary: 'look' })
    const info = await call(w, 'project_info')
    expect(info.content[0].text).toContain('develop')
    expect(info.content[0].text).toContain('p-reviewer')
    expect(info.content[0].text).toContain('docs/requirements/')
    await call(w, 'session_hello', { model: 'm', env: { A: 'set' } })
    expect(hellos).toEqual([{ session: 'p-worker', model: 'm' }])
    const all = await events.list()
    expect(all.find((e) => e.kind === 'message_to_user')).toMatchObject({ actor: 'p-worker', text: '**hi**' })
    expect(await board.listDiscussions()).toEqual([]) // 知会不进入讨论列表
    expect(all.find((e) => e.kind === 'routed')?.text).toBe('→ p-reviewer: look')
  })

  it('port in use throws', async () => {
    await expect(startMcpServer({ port, resolve: () => undefined })).rejects.toThrow(/EADDRINUSE/)
  })
})

describe('writeMcpConfig', () => {
  it('rejects names that escape mcp/', async () => {
    for (const session of ['../x', 'a/b', 'a\\b', '..', '']) {
      await expect(
        writeMcpConfig(dir, { port: 1, project: 'p', session, token: 't' })
      ).rejects.toThrow(/非法/)
    }
    await expect(
      writeMcpConfig(dir, { port: 1, project: '../p', session: 's', token: 't' })
    ).rejects.toThrow(/非法/)
  })

  it('writes mode 600 config under <dir>/mcp', async () => {
    const file = await writeMcpConfig(dir, { port: 1234, project: 'p', session: 'p-worker', token: 'abc' })
    expect(file).toBe(join(dir, 'mcp', 'p-worker.json'))
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      mcpServers: {
        flagship: {
          type: 'http',
          url: 'http://127.0.0.1:1234/mcp/p/p-worker',
          headers: { Authorization: 'Bearer abc' }
        }
      }
    })
  })
})

describe('project_peers / input_move（TK-138）', () => {
  it('project_peers 只有 triage / architect 可以调用；input_move 只有 triage', async () => {
    for (const who of ['p-worker', 'p-reviewer', 'p-architect', 'p-task-manager']) {
      const c = await connect(who)
      // architect（TK-361）可以调用 project_peers（跨项目沟通），其余角色仍被拒绝
      if (who !== 'p-architect') expect((await call(c, 'project_peers', {})).isError).toBe(true)
      const r = await call(c, 'input_move', { inputSeq: 3, project: 'demo' })
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toContain('只有 triage')
    }
    expect(moves).toEqual([])
  })

  it('project_peers 返回其他项目的名称 / slug / 目标（不再有 keywords，TK-392）', async () => {
    const r = await call(await connect('p-triage'), 'project_peers', {})
    expect(r.isError).toBeFalsy()
    expect(r.content[0].text).toContain('Demo（slug: demo）')
    expect(r.content[0].text).toContain('示例目标')
    expect(r.content[0].text).not.toContain('keywords')
  })

  it('input_move：按 slug 或项目名移动；不存在的项目报错且不移动', async () => {
    const t = await connect('p-triage')
    expect((await call(t, 'input_move', { inputSeq: 7, project: 'demo' })).isError).toBeFalsy()
    expect((await call(t, 'input_move', { inputSeq: 8, project: 'Demo' })).isError).toBeFalsy()
    expect(moves).toEqual([[7, 'demo'], [8, 'demo']])
    const bad = await call(t, 'input_move', { inputSeq: 9, project: 'nope' })
    expect(bad.isError).toBe(true)
    expect(moves).toHaveLength(2)
  })
})

describe('input_handoff（TK-300）', () => {
  async function routedInput(text: string, target: string, extra: { mentions?: string[] } = {}): Promise<number> {
    const input = await events.append({ actor: 'user', kind: 'user_input', text, ...extra })
    await events.append({ actor: 'p-triage', kind: 'routed', text: `→ ${target}: 摘要`, inputSeq: input.seq })
    return input.seq
  }

  it('triage 不能调用', async () => {
    const seq = await routedInput('x', 'p-task-manager')
    const r = await call(await connect('p-triage'), 'input_handoff', { inputSeq: seq, to: 'architect', reason: '测试' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('triage 不能')
    expect(delivered).toEqual([])
  })

  it('只能转交自己收到的输入（route_note 目标或 @ 指名），别人的输入被拒绝', async () => {
    const seq = await routedInput('4242为什么显示暂停中？', 'p-reviewer')
    const r = await call(await connect('p-task-manager'), 'input_handoff', { inputSeq: seq, to: 'architect', reason: '不是看板对象' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('不是转给你的')
    const missing = await call(await connect('p-task-manager'), 'input_handoff', { inputSeq: 9999, to: 'architect', reason: 'x' })
    expect(missing.isError).toBe(true)
    // 用户 @ 指名也算收到
    const mentioned = await events.append({ actor: 'user', kind: 'user_input', text: '问你', mentions: ['p-task-manager'] })
    expect((await call(await connect('p-task-manager'), 'input_handoff', { inputSeq: mentioned.seq, to: 'architect', reason: 'x' })).isError).toBeFalsy()
  })

  it('投递原文给目标、写 routed 与 misroute 事件、反馈 triage；重复转交与转给自己 / triage 被拒绝', async () => {
    const seq = await routedInput('4242为什么显示暂停中？', 'p-task-manager')
    const tm = await connect('p-task-manager')
    const r = await call(tm, 'input_handoff', { inputSeq: seq, to: 'W-0', reason: '4242 不是看板对象，需要调查' })
    expect(r.isError).toBeFalsy()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({ role: 'architect' })
    expect(delivered[0].text).toContain('由 task-manager 转交，原因：4242 不是看板对象，需要调查')
    expect(delivered[0].text).toContain('4242为什么显示暂停中？')
    const all = await events.list()
    const routed = all.filter((e) => e.kind === 'routed' && e.actor === 'p-task-manager')
    expect(routed).toHaveLength(1)
    expect(routed[0]).toMatchObject({ inputSeq: seq, text: '→ p-architect: 由 task-manager 转交，原因：4242 不是看板对象，需要调查' })
    const mis = all.filter((e) => e.kind === 'misroute')
    expect(mis).toHaveLength(1)
    expect(mis[0]).toMatchObject({ actor: 'p-task-manager', inputSeq: seq, misroute: { from: 'task-manager', to: 'architect', reason: '4242 不是看板对象，需要调查', excerpt: '4242为什么显示暂停中？' } })
    expect(triageNotices).toHaveLength(1)
    expect(triageNotices[0]).toContain(`#${seq} 被 task-manager 转交给 architect`)
    expect(triageNotices[0]).toContain('memory_append')
    // 重复 / 自己 / triage
    expect((await call(tm, 'input_handoff', { inputSeq: seq, to: 'architect', reason: 'x' })).isError).toBe(true)
    expect((await call(tm, 'input_handoff', { inputSeq: seq, to: 'task-manager', reason: 'x' })).isError).toBe(true)
    expect((await call(tm, 'input_handoff', { inputSeq: seq, to: 'triage', reason: 'x' })).isError).toBe(true)
    expect(delivered).toHaveLength(1)
  })

  it('转交链在时间线上归属同一条用户输入：triage → task-manager → architect', async () => {
    const seq = await routedInput('q', 'p-task-manager')
    await call(await connect('p-task-manager'), 'input_handoff', { inputSeq: seq, to: 'architect', reason: 'r' })
    const routing = buildRouting(await events.list())
    expect(routing.routes.get(seq)?.map((r) => r.target)).toEqual(['p-task-manager', 'p-architect'])
  })
})

describe('session_wake（TK-133）', () => {
  it('任何角色都能调用；names 接受角色名或会话名并去重；未知名字报错', async () => {
    for (const who of ['p-worker', 'p-reviewer', 'p-triage']) {
      const r = await call(await connect(who), 'session_wake', { names: ['worker', 'p-worker', 'p-reviewer'] })
      expect(r.isError).toBeFalsy()
    }
    expect(wakes[0]).toEqual(['worker', 'reviewer'])
    // D-56：W-n、显示名（大小写不敏感）也认
    await call(await connect('p-worker'), 'session_wake', { names: ['W-2', 'w-h-1', 'W-0', '前端'] })
    expect(wakes.at(-1)).toEqual(['ui-worker', 'worker', 'architect'])
    const bad = await call(await connect('p-worker'), 'session_wake', { names: ['nobody'] })
    expect(bad.isError).toBe(true)
    expect(bad.content[0].text).toContain('未知的会话')
  })
})

describe('session_restart（TK-61）', () => {
  it('只有 task-manager 与 triage 可以调用：worker / reviewer 被拒绝，且不会触发重启', async () => {
    for (const who of ['p-worker', 'p-ui-worker', 'p-reviewer']) {
      const r = await call(await connect(who), 'session_restart', { names: 'all' })
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toContain('只有 task-manager 与 triage')
    }
    expect(restarts).toEqual([])
  })

  it('task-manager：names="all" 展开为全部角色，带上 onlyIdle 与调用者角色（调用者排最后由 main 处理）', async () => {
    const r = await call(await connect('p-task-manager'), 'session_restart', { names: 'all', onlyIdle: true })
    expect(r.isError).toBeFalsy()
    expect(restarts).toHaveLength(1)
    expect(restarts[0]).toMatchObject({ onlyIdle: true, callerRole: 'task-manager' })
    expect(new Set(restarts[0].roles)).toEqual(new Set(['worker', 'ui-worker', 'reviewer', 'task-manager', 'triage', 'mon', 'architect']))
    expect(r.content[0].text).toContain('task-manager 将在本次返回后重启')
  })

  describe('打开「消息直达 Architect」后（TK-555）', () => {
    beforeEach(() => void (project.directToArchitect = true))
    afterEach(() => void delete project.directToArchitect)

    it('architect 可以重启；"all" 不含停用的角色；点名停用的角色报错；worker 仍不行', async () => {
      const a = await connect('p-architect')
      expect((await call(a, 'session_restart', { names: 'all' })).isError).toBeFalsy()
      expect(new Set(restarts[0].roles)).toEqual(new Set(['worker', 'ui-worker', 'reviewer', 'mon', 'architect']))
      const bad = await call(a, 'session_restart', { names: ['triage'] })
      expect(bad.isError).toBe(true)
      expect(bad.content[0].text).toContain('已停用')
      const w = await call(await connect('p-worker'), 'session_restart', { names: 'all' })
      expect(w.content[0].text).toContain('只有 architect 可以调用')
      expect(restarts).toHaveLength(1)
    })

    it('agent_list 不列停用的角色；guide(board) 可读', async () => {
      const a = await connect('p-architect')
      const text = (await call(a, 'agent_list', {})).content[0].text
      expect(text).toContain('p-reviewer')
      expect(text).not.toMatch(/p-triage|p-task-manager/)
      expect((await call(a, 'guide', { topic: 'board' })).content[0].text).toContain('session_restart')
    })
  })

  it('关闭时 architect 不能重启会话，agent_list 照常列出全部角色', async () => {
    const a = await connect('p-architect')
    expect((await call(a, 'session_restart', { names: 'all' })).isError).toBe(true)
    expect((await call(a, 'agent_list', {})).content[0].text).toMatch(/p-triage[\s\S]*p-task-manager|p-task-manager[\s\S]*p-triage/)
  })

  it('fresh=true 传给重启（以新会话重启，TK-129）；不传时不带 fresh；仍只有 task-manager / triage 可调', async () => {
    const tm = await connect('p-task-manager')
    expect((await call(tm, 'session_restart', { names: ['worker'], fresh: true })).isError).toBeFalsy()
    expect(restarts[0]).toMatchObject({ roles: ['worker'], fresh: true })
    await call(tm, 'session_restart', { names: ['worker'] })
    expect(restarts[1]).not.toHaveProperty('fresh')
    const w = await connect('p-worker')
    const rej = await call(w, 'session_restart', { names: ['worker'], fresh: true })
    expect(rej.isError).toBe(true)
    expect(restarts).toHaveLength(2)
  })

  it('triage 也可以；names 接受角色名或会话名，去重；未知名字报错并列出可用角色', async () => {
    const t = await connect('p-triage')
    const ok = await call(t, 'session_restart', { names: ['worker', 'p-worker', 'p-reviewer'] })
    expect(ok.isError).toBeFalsy()
    expect(restarts[0].roles).toEqual(['worker', 'reviewer'])
    expect(restarts[0].callerRole).toBe('triage')
    const bad = await call(t, 'session_restart', { names: ['nobody'] })
    expect(bad.isError).toBe(true)
    expect(bad.content[0].text).toContain('未知的会话：nobody')
    expect(bad.content[0].text).toContain('W-1（W-H-1）')
    expect(bad.content[0].text).toContain('reviewer')
    expect((await call(t, 'session_restart', { names: [] })).isError).toBe(true) // 至少一个
  })

  describe('discussion_edit_question（TK-131）', () => {
    it('architect / worker / Monitor 可用：替换问题陈述并自动追加说明留言（作者是调用者）；reason 必填', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '议题', body: '原问题', needsUser: false })
      for (const who of ['p-worker', 'p-mon']) {
        const c = await connect(who)
        const r = await call(c, 'discussion_edit_question', { id: 'D-1', question: `${who} 改的问题`, reason: `${who} 的依据` })
        expect(r.isError, who).toBeFalsy()
      }
      const body = (await board.getDiscussion('D-1')).body
      expect(body.startsWith('p-mon 改的问题')).toBe(true)
      expect(body).toContain('· p-worker\n\n已更新主题（v2）：p-worker 的依据')
      expect(body).toContain('· p-mon\n\n已更新主题（v3）：p-mon 的依据')
      const bad = await call(arch, 'discussion_edit_question', { id: 'D-1', question: '又改', reason: '  ' })
      expect(bad.isError).toBe(true)
      expect((await board.questionHistory('D-1')).map((v) => v.version)).toEqual([1, 2])
    })

    it('triage / reviewer / task-manager 不可用；settled 的讨论允许更新（D-73）', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '议题', body: '原问题\n\n## 结论\n先这样', needsUser: false })
      for (const who of ['p-triage', 'p-reviewer', 'p-task-manager']) {
        const r = await call(await connect(who), 'discussion_edit_question', { id: 'D-1', question: '改', reason: '原因' })
        expect(r.isError, who).toBe(true)
        expect(r.content[0].text).toContain('只有 architect、worker 与 Monitor')
      }
      await call(arch, 'discussion_reply', { id: 'D-1', body: '定论', status: 'settled' })
      const r = await call(await connect('p-worker'), 'discussion_edit_question', { id: 'D-1', question: '最终结论', reason: '写最终结论' })
      expect(r.isError).toBeFalsy()
      const d = await board.getDiscussion('D-1')
      expect(d.status).toBe('settled')
      expect(d.body.startsWith('最终结论')).toBe(true)
    })
  })

  describe('提问评论与主题（D-73）', () => {
    const qs = [
      { id: 'q1', prompt: '选哪个？', type: 'single', options: ['A', 'B'], recommended: [0] },
      { id: 'q2', prompt: '补充？', type: 'text' }
    ]

    it('discussion_create 带 questions：主题里没有表单，另起一条提问评论；自动 needs-user', async () => {
      const arch = await connect('p-architect')
      const r = await call(arch, 'discussion_create', { title: '议题', body: '核心内容', needsUser: false, questions: qs })
      expect(r.isError).toBeFalsy()
      expect(r.content[0].text).toContain('needs-user')
      const d = await board.getDiscussion('D-1')
      const parsed = parseDiscussionBody(d.body)
      expect(parsed?.question).toBe('核心内容')
      expect(parsed?.entries).toHaveLength(1)
      expect(parsed?.entries[0]?.author).toBe('p-architect')
      expect(d.status).toBe('needs-user')
      expect(d.pendingQuestions).toBe(2)
      expect((await call(arch, 'discussion_create', { title: '坏', body: 'x', needsUser: true, questions: [{ id: 'a', prompt: 'p', type: 'single', options: ['only'] }] })).isError).toBe(true)
    })

    it('discussion_get 标出每条提问评论的已回答 / 已被取代 / 未回答与答案摘要；discussion_list 显示待回答题数；用户答完才变 answered', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '议题', body: '主题', needsUser: false, questions: qs })
      const next = [{ id: 'a', prompt: '是否？', type: 'single', options: ['是', '否'] }]
      await call(arch, 'discussion_reply', { id: 'D-1', body: '再问一组', questions: next })
      // 新提问取代旧提问（TK-407）：只剩第二条的 1 题待回答
      expect((await call(arch, 'discussion_list', {})).content[0].text).toContain('（待回答 1 题）')
      const mid = (await call(arch, 'discussion_get', { id: 'D-1' })).content[0].text
      expect(mid).toContain('【提问评论 · 已被后续提问取代】')
      expect(mid).toContain('【提问评论 · 未回答（1 题）】')
      expect(mid).toContain('待回答：1 题')
      expect((await board.getDiscussion('D-1')).status).toBe('needs-user')
      // 用户填表单答完新提问 → answered；旧提问之后有了用户回复（答的是别的表单），标注由「被取代」变为「已回复」
      await board.replyDiscussion('D-1', 'user', assembleAnswer(entryFormKey(1), next as never, { a: { picked: [1], text: '' } }, ''), undefined, { answerIfNeedsUser: true })
      expect((await board.getDiscussion('D-1')).status).toBe('answered')
      const done = (await call(arch, 'discussion_get', { id: 'D-1' })).content[0].text
      expect(done).toContain('【提问评论 · 用户已文字回复，未填表单（请阅读其后的用户回复）】')
      expect(done).toContain('【提问评论 · 已回答 1 题：a B】')
      expect(done).not.toContain('未回答')
    })

    it('用户只文字回复：discussion_get 提示 agent 去读文字回复，状态变 answered（TK-407）', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '议题', body: '主题', needsUser: false, questions: qs })
      await board.replyDiscussion('D-1', 'user', '我直接说：选甲', undefined, { answerIfNeedsUser: true })
      expect((await board.getDiscussion('D-1')).status).toBe('answered')
      const text = (await call(arch, 'discussion_get', { id: 'D-1' })).content[0].text
      expect(text).toContain('【提问评论 · 用户已文字回复，未填表单（请阅读其后的用户回复）】')
      expect(text).not.toContain('待回答：')
    })

    it('agent 发带 questions 的回复且没选状态：自动 needs-user；无选择题的开放式提问由 agent 显式设 needs-user，用户回复后照旧 answered', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '议题', body: '主题', needsUser: false })
      await call(arch, 'discussion_reply', { id: 'D-1', body: '追问', questions: qs })
      expect((await board.getDiscussion('D-1')).status).toBe('needs-user')
      await call(arch, 'discussion_create', { title: '开放', body: '主题', needsUser: false })
      await call(arch, 'discussion_reply', { id: 'D-2', body: '你怎么看？', status: 'needs-user' })
      await board.replyDiscussion('D-2', 'user', '我觉得行', undefined, { answerIfNeedsUser: true })
      expect((await board.getDiscussion('D-2')).status).toBe('answered')
    })

    it('旧讨论（主题里内嵌表单）仍然能作答，判定正确', async () => {
      const { appendForm } = await import('@flagship/board-core')
      await board.createDiscussion({ title: '旧', body: appendForm('旧问题', qs as never), needsUser: true, createdBy: 'p-architect' })
      expect((await board.getDiscussion('D-1')).pendingQuestions).toBe(2)
      const a = initialAnswers(qs as never)
      a['q2'] = { picked: [], text: 'x' }
      await board.replyDiscussion('D-1', 'user', assembleAnswer(QUESTION_FORM_KEY, qs as never, a, ''), undefined, { answerIfNeedsUser: true })
      const d = await board.getDiscussion('D-1')
      expect(d.pendingQuestions).toBe(0)
      expect(d.status).toBe('answered')
    })

    it('discussion_update_topic：md / html、角色限制、校验、settled 也可更新；别名 discussion_edit_question 等价于 md', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '议题', body: '原主题', needsUser: false })
      // md
      const md = await call(arch, 'discussion_update_topic', { id: 'D-1', reason: '写结论', content: '新主题 v2' })
      expect(md.isError).toBeFalsy()
      expect(md.content[0].text).toContain('v2')
      // html（默认格式由 files 推断）
      const html = await call(await connect('p-worker'), 'discussion_update_topic', { id: 'D-1', reason: '改 html', files: [{ path: 'index.html', content: '<title>页面</title><p>正文</p><h2>结论</h2><p>按页面执行</p>' }, { path: 'a.css', content: 'p{}' }] })
      expect(html.isError).toBeFalsy()
      const d = await board.getDiscussion('D-1')
      expect(d.topicFormat).toBe('html')
      expect(d.body.startsWith('【html 主题】页面')).toBe(true)
      expect((await call(arch, 'discussion_get', { id: 'D-1' })).content[0].text).toContain('主题格式：html（v3')
      // 校验
      for (const bad of [
        { files: [{ path: '../x.html', content: 'x' }, { path: 'index.html', content: 'y' }] },
        { files: [{ path: '/abs/index.html', content: 'y' }] },
        { files: [{ path: '.hidden', content: 'x' }, { path: 'index.html', content: 'y' }] },
        { files: [{ path: 'a.css', content: 'x' }] },
        { format: 'html' },
        { format: 'md' },
        { content: 'x', files: [{ path: 'index.html', content: 'y' }], format: 'html' }
      ]) {
        const r = await call(arch, 'discussion_update_topic', { id: 'D-1', reason: '坏', ...bad })
        expect(r.isError, JSON.stringify(bad)).toBe(true)
      }
      expect((await call(arch, 'discussion_update_topic', { id: 'D-1', reason: ' ', content: 'x' })).isError).toBe(true)
      expect((await board.getDiscussion('D-1')).questionVersion).toBe(3)
      // 角色限制
      for (const who of ['p-triage', 'p-reviewer', 'p-task-manager']) {
        const r = await call(await connect(who), 'discussion_update_topic', { id: 'D-1', reason: '原因', content: '改' })
        expect(r.isError, who).toBe(true)
        expect(r.content[0].text).toContain('只有 architect、worker 与 Monitor')
      }
      // settled 后允许；别名等价 md，并切回 md
      await call(arch, 'discussion_reply', { id: 'D-1', body: '定论', status: 'settled' })
      const alias = await call(arch, 'discussion_edit_question', { id: 'D-1', question: '最终结论', reason: '别名' })
      expect(alias.isError).toBeFalsy()
      const end = await board.getDiscussion('D-1')
      expect(end).toMatchObject({ status: 'settled', questionVersion: 4 })
      expect(end.topicFormat).toBeUndefined()
      expect(end.body.startsWith('最终结论')).toBe(true)
    })
  })

  describe('任务依赖 dependsOn（TK-127）', () => {
    it('task_create 带 dependsOn：校验；task_list / task_get 显示 ⛓ 与满足状态；worker 直接认领被拒，派单且依赖满足后可认领', async () => {
      const tm = await connect('p-task-manager')
      const w = await connect('p-worker')
      await call(tm, 'task_create', { title: 'A', body: 'b', priority: 'P1' })
      expect((await call(tm, 'task_create', { title: 'X', body: 'b', priority: 'P1', dependsOn: ['TK-9'] })).isError).toBe(true)
      const b = await call(tm, 'task_create', { title: 'B', body: 'b', priority: 'P1', dependsOn: ['TK-1'] })
      expect(b.content[0].text).toContain('依赖 TK-1')
      expect((await call(tm, 'task_list', { status: 'blocked' })).content[0].text).toContain('TK-2 [blocked] P1 B ⛓ 依赖 TK-1（未满足：等待 TK-1）')
      expect((await call(tm, 'task_get', { id: 'TK-2' })).content[0].text).toContain('⛓ 依赖 TK-1（未满足：等待 TK-1）')
      const rej = await call(w, 'task_claim', { id: 'TK-2' })
      expect(rej.isError).toBe(true)
      expect(rej.content[0].text).toContain('不是派给你的')
      // 自循环 / 环
      expect((await call(tm, 'task_update', { id: 'TK-1', dependsOn: ['TK-2'] })).isError).toBe(true)
      // 上游合并后：未派单仍被拒；派给 worker 后可认领
      await board.updateTask('TK-1', 'x', { status: 'cancelled' })
      await call(tm, 'task_update', { id: 'TK-2', dependsOn: [] })
      expect((await call(w, 'task_claim', { id: 'TK-2' })).isError).toBeFalsy()
    })
  })

  describe('讨论 ↔ 任务关联与结论区（D-95，TK-468）', () => {
    it('task_create / task_update 的 discussions：校验存在、整体替换、空数组清除、记进展；task_get 与 discussion_get 互相列出', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '方案', body: '主题', needsUser: false })
      await call(arch, 'discussion_create', { title: '细节', body: '主题', needsUser: false })
      const bad = await call(arch, 'task_create', { title: 'X', body: 'b', priority: 'P1', discussions: ['D-9'] })
      expect(bad.isError).toBe(true)
      expect(bad.content[0].text).toContain('D-9 不存在')
      expect((await call(arch, 'task_create', { title: 'X', body: 'b', priority: 'P1', discussions: ['方案'] })).content[0].text).toContain('格式应为 D-n')
      const ok = await call(arch, 'task_create', { title: 'A', body: 'b', priority: 'P1', discussions: ['d-1', 'D-1'] })
      expect(ok.content[0].text).toContain('关联讨论 D-1')
      expect((await board.getTask('TK-1')).discussions).toEqual(['D-1'])
      expect((await call(arch, 'task_get', { id: 'TK-1' })).content[0].text).toContain('关联讨论：D-1 [discussing] 方案')
      expect((await call(arch, 'discussion_get', { id: 'D-1' })).content[0].text).toContain('关联任务：TK-1 [todo] A')
      await call(arch, 'task_update', { id: 'TK-1', discussions: ['D-1', 'D-2'] })
      let t = await board.getTask('TK-1')
      expect(t.discussions).toEqual(['D-1', 'D-2'])
      expect(t.body).toContain('关联讨论 D-1 → D-1, D-2')
      expect((await call(arch, 'task_update', { id: 'TK-1', discussions: ['D-7'] })).isError).toBe(true)
      await call(arch, 'task_update', { id: 'TK-1', discussions: [] })
      t = await board.getTask('TK-1')
      expect(t.discussions).toBeUndefined()
      expect(t.body).toContain('关联讨论 D-1, D-2 → 无')
      // 挂起等待的讨论自动算作关联
      await call(arch, 'task_update', { id: 'TK-1', status: 'blocked', waitFor: { discussions: ['D-2'], reason: '等定论' } })
      expect((await call(arch, 'discussion_get', { id: 'D-2' })).content[0].text).toContain('关联任务：TK-1 [blocked] A')
    })

    it('discussion_reply(settled)：主题没有非空的「## 结论」段时拒绝，写好后放行；已 settled 的讨论不受影响', async () => {
      const arch = await connect('p-architect')
      await call(arch, 'discussion_create', { title: '方案', body: '主题\n\n## 结论\n\n', needsUser: false })
      const rej = await call(arch, 'discussion_reply', { id: 'D-1', body: '定论', status: 'settled' })
      expect(rej.isError).toBe(true)
      expect(rej.content[0].text).toContain('discussion_update_topic')
      expect((await board.getDiscussion('D-1')).status).toBe('discussing')
      expect((await board.getDiscussion('D-1')).body).not.toContain('定论')
      await call(arch, 'discussion_update_topic', { id: 'D-1', reason: '写结论', content: '主题\n\n## 结论\n采用方案 A' })
      expect((await call(arch, 'discussion_reply', { id: 'D-1', body: '定论', status: 'settled' })).isError).toBeFalsy()
      expect((await board.getDiscussion('D-1')).status).toBe('settled')
      // 历史上已 settled、没有结论段的讨论：再次以 settled 回复不受影响
      await board.createDiscussion({ title: '旧', body: '旧主题', needsUser: false, createdBy: 'p-architect', status: 'settled' })
      expect((await call(arch, 'discussion_reply', { id: 'D-2', body: '补一句', status: 'settled' })).isError).toBeFalsy()
    })
  })

  describe('任务挂起 blocked（TK-159）', () => {
    it('architect / task-manager 可挂起任何任务；worker 只能挂起自己名下的；挂起后 task_list 显示等什么、worker 认领被拒、解除后可认领', async () => {
      const tm = await connect('p-task-manager')
      const w = await connect('p-worker')
      const other = await connect('p-ui-worker')
      await call(tm, 'task_create', { title: 'A', body: 'b', priority: 'P1' })
      await call(tm, 'task_create', { title: 'B', body: 'b', priority: 'P1' })
      // 没有认领的任务：worker 不能挂起
      expect((await call(w, 'task_update', { id: 'TK-1', status: 'blocked', waitFor: { reason: 'x' } })).isError).toBe(true)
      // 缺少等待条件
      expect((await call(tm, 'task_update', { id: 'TK-1', status: 'blocked' })).isError).toBe(true)
      const ok = await call(tm, 'task_update', { id: 'TK-1', status: 'blocked', waitFor: { reason: '等用户拍板' } })
      expect(ok.isError).toBeFalsy()
      expect((await call(tm, 'task_list', { status: 'blocked' })).content[0].text).toContain('TK-1 [blocked]')
      expect((await call(tm, 'task_list', { status: 'blocked' })).content[0].text).toContain('挂起：等待 等用户拍板')
      expect((await call(tm, 'task_get', { id: 'TK-1' })).content[0].text).toContain('需手动')
      expect((await call(w, 'task_claim', { id: 'TK-1' })).isError).toBe(true)
      // worker 自己名下的任务可以挂起；别的 worker 不行
      await call(w, 'task_claim', { id: 'TK-2' })
      expect((await call(other, 'task_update', { id: 'TK-2', status: 'blocked', waitFor: { reason: 'y' } })).isError).toBe(true)
      expect((await call(w, 'task_update', { id: 'TK-2', status: 'blocked', waitFor: { reason: '等外部结论' } })).isError).toBeFalsy()
      expect((await board.getTask('TK-2')).assignee).toBeUndefined()
      // 解除后可认领
      expect((await call(tm, 'task_update', { id: 'TK-1', status: 'todo' })).isError).toBeFalsy()
      expect((await call(w, 'task_claim', { id: 'TK-1' })).isError).toBeFalsy()
    })
  })

  describe('scheduler_* 工具', () => {
    const create = (c: Client, extra: Record<string, unknown> = {}): Promise<CallResult> =>
      call(c, 'scheduler_create', { title: '每日合并', cron: '0 9 * * *', tz: 'Asia/Shanghai', task: { title: '合并 origin/develop', body: '## 背景\n合并', priority: 'P1' }, ...extra })

    it('name（显示名，D-56）：缺省 s-<n>、可指定中文与特殊字符、可改名；与其他计划任务重名被拒绝', async () => {
      const c = await connect('p-task-manager')
      expect((await create(c)).content[0].text).toContain('S-1（s-1）')
      expect((await create(c, { name: '每日合并！' })).content[0].text).toContain('S-2（每日合并！）')
      const dup = await create(c, { name: '每日合并！' })
      expect(dup.isError).toBe(true)
      expect((await create(c, { name: 'S-9' })).isError).toBe(true)
      expect((await call(c, 'scheduler_update', { id: 'S-1', name: 'nightly' })).content[0].text).toContain('S-1（nightly）')
      expect((await call(c, 'scheduler_update', { id: 'S-1', name: '每日合并！' })).isError).toBe(true)
    })

    it('任务模板带 worker：scheduler_create / scheduler_update 成功并提示废弃，模板里不保存 worker（TK-208）', async () => {
      const c = await connect('p-task-manager')
      const r = await create(c, { task: { title: 't', body: 'b', priority: 'P1', worker: 'p-ui-worker' } })
      expect(r.isError).toBeFalsy()
      expect(r.content[0].text).toContain('指定执行者已废弃（D-32）')
      expect('worker' in (await schedulers.get('S-1')).task).toBe(false)
      const u = await call(c, 'scheduler_update', { id: 'S-1', task: { worker: 'p-worker', priority: 'P2' } })
      expect(u.isError).toBeFalsy()
      expect(u.content[0].text).toContain('指定执行者已废弃（D-32）')
      expect((await schedulers.get('S-1')).task.priority).toBe('P2')
      expect('worker' in (await schedulers.get('S-1')).task).toBe(false)
      expect((await create(c)).content[0].text).not.toContain('已废弃')
    })

    it('创建返回 S-n、下次触发与未来 3 次触发；记录 createdBy', async () => {
      const c = await connect('p-task-manager')
      const r = await create(c)
      expect(r.isError).toBeFalsy()
      expect(r.content[0].text).toContain('S-1')
      expect(r.content[0].text).toContain('未来 3 次触发')
      expect((await schedulers.get('S-1')).createdBy).toBe('p-task-manager')
      const list = await call(c, 'scheduler_list')
      expect(list.content[0].text).toContain('S-1')
      const get = await call(c, 'scheduler_get', { id: 'S-1' })
      expect(get.content[0].text).toContain('合并 origin/develop')
    })

    it('参数校验：非法 cron / 非法时区给出清晰错误', async () => {
      const c = await connect('p-task-manager')
      const bad = await create(c, { cron: '*/1 * * * * *' })
      expect(bad.isError).toBe(true)
      expect(bad.content[0].text).toContain('5 段')
      expect((await create(c, { cron: '99 * * * *' })).isError).toBe(true)
      const tz = await create(c, { tz: 'Mars/Base' })
      expect(tz.isError).toBe(true)
      expect(tz.content[0].text).toContain('IANA')
      expect(await schedulers.list()).toHaveLength(0)
    })

    it('triage 不能创建 / 修改 / 运行 / 删除，但可以读', async () => {
      const tm = await connect('p-task-manager')
      await create(tm)
      const t = await connect('p-triage')
      expect((await create(t)).isError).toBe(true)
      expect((await call(t, 'scheduler_update', { id: 'S-1', enabled: false })).isError).toBe(true)
      expect((await call(t, 'scheduler_run_now', { id: 'S-1' })).isError).toBe(true)
      expect((await call(t, 'scheduler_delete', { id: 'S-1' })).isError).toBe(true)
      expect((await call(t, 'scheduler_list')).content[0].text).toContain('S-1')
    })

    it('update 改 cron / 停用；run_now 生成任务并回调；delete 归档', async () => {
      const c = await connect('p-worker')
      await create(c)
      const u = await call(c, 'scheduler_update', { id: 'S-1', cron: '30 8 * * 1', enabled: false })
      expect(u.isError).toBeFalsy()
      expect((await schedulers.get('S-1')).enabled).toBe(false)
      expect((await call(c, 'scheduler_update', { id: 'S-1', cron: 'bad' })).isError).toBe(true)
      const run = await call(c, 'scheduler_run_now', { id: 'S-1' })
      expect(run.content[0].text).toContain('TK-1')
      expect(schedulerFired).toBe(1)
      expect((await board.getTask('TK-1')).createdBy).toBe('scheduler:S-1')
      const del = await call(c, 'scheduler_delete', { id: 'S-1' })
      expect(del.content[0].text).toContain('已归档')
      expect((await call(c, 'scheduler_list')).content[0].text).toContain('无计划任务')
      expect((await call(c, 'scheduler_update', { id: 'S-1', enabled: true })).isError).toBe(true)
    })
  })

  describe('monitor_* 工具与 Monitor 会话（TK-120 / TK-293）', () => {
    const create = (c: Client, extra: Record<string, unknown> = {}): Promise<CallResult> =>
      call(c, 'monitor_create', { name: '日志监视 log-watch', script: 'tail -F app.log', instructions: '出现 ERROR 就建任务', ...extra })

    it('architect / worker / Monitor 可用；triage、reviewer、task-manager 拒绝', async () => {
      for (const who of ['p-triage', 'p-reviewer', 'p-task-manager']) {
        const c = await connect(who)
        for (const [tool, args] of [
          ['monitor_create', { name: 'x-watch', script: 's', instructions: 'i' }],
          ['monitor_list', {}],
          ['monitor_get', { monitor: 'M-1' }],
          ['monitor_update', { monitor: 'M-1', enabled: false }],
          ['monitor_delete', { monitor: 'M-1' }]
        ] as const) {
          const r = await call(c, tool, args)
          expect(r.isError, `${who} ${tool}`).toBe(true)
          expect(r.content[0].text).toContain('只有 architect、worker 与 Monitor')
        }
      }
      expect(monitorSessions).toEqual([])
      expect((await create(await connect('p-worker'))).isError).toBeFalsy()
      expect((await call(await connect('p-mon'), 'monitor_list')).content[0].text).toContain('M-1（日志监视 log-watch）')
    })

    it('create：显示名必填、分配 M-n 与内部名 m-n；list / get / update / delete 可用 M-n 或显示名引用', async () => {
      const c = await connect('p-worker')
      const r = await create(c, { debounceSec: 10 })
      expect(r.content[0].text).toContain('M-1（日志监视 log-watch）')
      expect(r.content[0].text).toContain('待用户批准')
      expect(r.content[0].text).toContain('debounce 10s')
      expect(monitorSessions).toEqual(['m-1'])
      const get = await call(c, 'monitor_get', { monitor: 'M-1' })
      expect(get.content[0].text).toContain('tail -F app.log')
      expect(get.content[0].text).toContain('出现 ERROR 就建任务')
      expect((await call(c, 'monitor_get', { monitor: '日志监视 LOG-watch' })).isError).toBeFalsy()
      const upd = await call(c, 'monitor_update', { monitor: 'M-1', script: 'tail -F other.log', maxBatchLines: 100 })
      expect(upd.isError).toBeFalsy()
      expect((await call(c, 'monitor_get', { monitor: 'm-1' })).content[0].text).toContain('tail -F other.log')
      expect((await call(c, 'monitor_update', { monitor: 'M-1', debounceSec: 0 })).isError).toBe(true)
      expect((await call(c, 'monitor_delete', { monitor: 'M-1' })).content[0].text).toContain('已归档')
      expect(monitorSessions).toEqual([])
      expect((await call(c, 'monitor_list')).content[0].text).toContain('无 Monitor')
      // 编号不复用
      expect((await create(c, { name: '第二个' })).content[0].text).toContain('M-2（第二个）')
    })

    it('不保留改名前的旧工具名；monitor_rename 仅 architect / task-manager，显示名项目内唯一（不分大小写）', async () => {
      const arch = await connect('p-architect')
      await create(arch)
      await create(arch, { name: '另一个' })
      expect((await call(arch, `${'watch'}er_list`)).isError).toBe(true)
      const w = await connect('p-worker')
      expect((await call(w, 'monitor_rename', { monitor: 'M-1', displayName: 'x' })).content[0].text).toContain('只有 architect 与 task-manager')
      expect((await call(arch, 'monitor_rename', { monitor: 'M-1', displayName: '另一个' })).isError).toBe(true)
      expect((await call(arch, 'monitor_rename', { monitor: 'M-1', displayName: '  新名字！@#  ' })).content[0].text).toContain('M-1（新名字！@#）')
      expect((await call(arch, 'monitor_get', { monitor: '新名字！@#' })).isError).toBeFalsy()
    })

    it('monitor 会话不能认领任务；worker 可以', async () => {
      const tm = await connect('p-task-manager')
      await call(tm, 'task_create', { title: '修 bug', body: 'b', priority: 'P1' })
      const rej = await call(await connect('p-mon'), 'task_claim', { id: 'TK-1' })
      expect(rej.isError).toBe(true)
      expect(rej.content[0].text).toContain('monitor 不认领任务')
      expect((await board.getTask('TK-1')).status).toBe('todo')
      expect((await call(await connect('p-worker'), 'task_claim', { id: 'TK-1' })).isError).toBeFalsy()
    })

    it('monitor 可以 task_create / message_to_user；worker_list 不含 monitor', async () => {
      const mon = await connect('p-mon')
      expect((await call(mon, 'task_create', { title: '日志里发现问题', body: '证据', priority: 'P1' })).isError).toBeFalsy()
      expect((await call(mon, 'message_to_user', { markdown: '发现异常' })).isError).toBeFalsy()
      const wl = await call(mon, 'worker_list')
      expect(wl.content[0].text).not.toContain('p-mon')
    })
  })
})

describe('路线图阶段 MCP 工具（TK-182）', () => {
  it('architect / task-manager 可写阶段；worker / reviewer / triage 只读（写入被拒绝，读取可用）', async () => {
    const arch = await connect('p-architect')
    const tm = await connect('p-task-manager')
    expect((await call(arch, 'phase_create', { title: '阶段一', goal: '目标 + 退出标准', status: 'active' })).content[0].text).toContain('P-1')
    expect((await call(tm, 'phase_create', { title: '阶段二' })).isError).toBeFalsy()
    for (const who of ['p-worker', 'p-reviewer', 'p-triage']) {
      const c = await connect(who)
      const denied = await call(c, 'phase_create', { title: '偷建' })
      expect(denied.isError).toBe(true)
      expect(denied.content[0].text).toContain('只有 architect 与 task-manager')
      expect((await call(c, 'phase_update', { id: 'P-1', status: 'done' })).isError).toBe(true)
      expect((await call(c, 'phase_list', {})).content[0].text).toContain('P-1')
      expect((await call(c, 'phase_get', { id: 'P-1' })).content[0].text).toContain('阶段统计')
    }
    expect((await board.listPhases()).length).toBe(2)
    expect((await board.getPhase('P-1')).status).toBe('active')
  })

  it('phase_create / phase_update 的 tasks 参数：批量归属、各任务进展记录各加一条；不存在的任务号整体拒绝（TK-231）', async () => {
    const arch = await connect('p-architect')
    const a = await board.createTask({ title: 'a', body: 'b', priority: 'P1', createdBy: 'pm' })
    const b = await board.createTask({ title: 'b', body: 'b', priority: 'P1', createdBy: 'pm' })
    const c = await board.createTask({ title: 'c', body: 'b', priority: 'P1', createdBy: 'pm' })
    // 任务号不存在：整体拒绝，阶段也不创建
    const bad = await call(arch, 'phase_create', { title: '坏', tasks: [a.id, 'TK-999'] })
    expect(bad.isError).toBe(true)
    expect(bad.content[0].text).toContain('任务不存在：TK-999')
    expect(await board.listPhases()).toHaveLength(0)
    expect((await board.getTask(a.id)).phase).toBeUndefined()
    // 建阶段时顺带归属
    const ok = await call(arch, 'phase_create', { title: '好', tasks: [a.id, b.id, a.id] })
    expect(ok.isError).toBeFalsy()
    expect(ok.content[0].text).toContain(`归属到 P-1：${a.id}、${b.id}`)
    expect((await board.getTask(a.id)).phase).toBe('P-1')
    expect((await board.getTask(a.id)).body).toMatch(/阶段 无（随时） → P-1/)
    // 没传 tasks：提示阶段下还没有任务
    expect((await call(arch, 'phase_create', { title: '空' })).content[0].text).toContain('阶段下还没有任务')
    // phase_update 批量归属：已在该阶段的跳过
    const upd = await call(arch, 'phase_update', { id: 'P-1', tasks: [b.id, c.id] })
    expect(upd.content[0].text).toContain(`归属到 P-1：${c.id}（本来就在该阶段：${b.id}）`)
    expect((await board.getTask(c.id)).phase).toBe('P-1')
    // 权限：非 architect / task-manager 不能用
    const w = await connect('p-worker')
    expect((await call(w, 'phase_update', { id: 'P-1', tasks: [c.id] })).isError).toBe(true)
  })

  it('同时只能有一个 active：第二个 active 被拒绝；完成第一个后可开始下一个', async () => {
    const arch = await connect('p-architect')
    await call(arch, 'phase_create', { title: '一', status: 'active' })
    await call(arch, 'phase_create', { title: '二' })
    const rej = await call(arch, 'phase_update', { id: 'P-2', status: 'active' })
    expect(rej.isError).toBe(true)
    expect(rej.content[0].text).toContain('已有进行中的阶段 P-1')
    expect((await call(arch, 'phase_update', { id: 'P-1', status: 'done', summary: '总结' })).isError).toBeFalsy()
    expect((await call(arch, 'phase_update', { id: 'P-2', status: 'active' })).isError).toBeFalsy()
  })

  it('task_create / task_update 的 phase 参数只有 architect / task-manager 能用；空字符串清除；list / get 显示阶段', async () => {
    const arch = await connect('p-architect')
    const w = await connect('p-worker')
    await call(arch, 'phase_create', { title: '一' })
    const denied = await call(w, 'task_create', { title: 't', body: 'b', priority: 'P1', phase: 'P-1' })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('只有 architect 与 task-manager')
    expect((await call(w, 'task_create', { title: '无阶段', body: 'b', priority: 'P1' })).isError).toBeFalsy()
    expect((await call(w, 'task_update', { id: 'TK-1', phase: 'P-1' })).isError).toBe(true)
    expect((await call(arch, 'task_create', { title: '有阶段', body: 'b', priority: 'P1', phase: 'P-1' })).content[0].text).toContain('阶段 P-1')
    expect((await call(arch, 'task_list', {})).content[0].text).toContain('TK-2 [todo] P1 有阶段 [P-1]')
    expect((await call(arch, 'task_get', { id: 'TK-2' })).content[0].text).toContain('所属阶段：P-1')
    expect((await call(arch, 'task_update', { id: 'TK-2', phase: '' })).isError).toBeFalsy()
    expect((await board.getTask('TK-2')).phase).toBeUndefined()
  })

  it('worker 不能认领 planned 阶段的任务（P0 例外）', async () => {
    const arch = await connect('p-architect')
    const w = await connect('p-worker')
    await call(arch, 'phase_create', { title: '未来' })
    await call(arch, 'task_create', { title: '普通', body: 'b', priority: 'P1', phase: 'P-1' })
    await call(arch, 'task_create', { title: '紧急', body: 'b', priority: 'P0', phase: 'P-1' })
    const rej = await call(w, 'task_claim', { id: 'TK-1' })
    expect(rej.isError).toBe(true)
    expect((await call(w, 'task_claim', { id: 'TK-2' })).isError).toBeFalsy()
  })
})

describe('worker 编号与显示名（D-56）', () => {
  it('task_list / task_get 的负责人显示 W-n（显示名），task_get 附会话名', async () => {
    const w = await connect('p-worker')
    const id = /TK-\d+/.exec((await call(w, 'task_create', { title: '活', body: 'x', priority: 'P1' })).content[0].text)?.[0] as string
    await call(w, 'task_claim', { id })
    expect((await call(w, 'task_list', {})).content[0].text).toContain(`${id} [in_progress] P1 活（W-1（W-H-1））`)
    const got = (await call(w, 'task_get', { id })).content[0].text
    expect(got).toContain('负责人：W-1（W-H-1）（会话名 `p-worker`）')
    expect(got).toContain('创建：W-1（W-H-1）')
  })

  it('worker_set_disabled / worker_rename 接受 W-n、显示名、角色名；worker_rename 只开放给 architect 与 task-manager', async () => {
    const tm = await connect('p-task-manager')
    for (const name of ['W-2', '前端', 'ui-worker', 'p-ui-worker']) expect((await call(tm, 'worker_set_disabled', { name, disabled: true })).isError).toBeFalsy()
    expect(disables).toEqual(['ui-worker', 'ui-worker', 'ui-worker', 'ui-worker'])
    expect((await call(tm, 'worker_rename', { worker: 'W-1', displayName: ' 后端 ' })).isError).toBeFalsy()
    expect((await call(await connect('p-architect'), 'worker_rename', { worker: 'W-H-1', displayName: 'X' })).isError).toBeFalsy()
    expect(renames).toEqual([
      ['worker', '后端'],
      ['worker', 'X']
    ])
    const denied = await call(await connect('p-worker'), 'worker_rename', { worker: 'W-1', displayName: 'Y' })
    expect(denied.isError).toBe(true)
    const noId = await call(tm, 'worker_rename', { worker: 'reviewer', displayName: 'Y' })
    expect(noId.content[0].text).toContain('没有编号')
    expect(renames).toHaveLength(2)
  })
})

describe('互斥资源（TK-544）', () => {
  const textOf = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => (await call(c, name, args)).content[0].text

  it('resource_list 显示使用者、已用时长、队列与使用说明，不返回检查命令', async () => {
    const text = await textOf(await connect('p-worker'), 'resource_list')
    expect(text).toContain('本地栈（MX-1')
    expect(text).toContain('demo TK-9 正在使用，已用 1 小时 5 分钟')
    expect(text).toContain('1. p TK-1')
    expect(text).toContain('用 start 启动')
    expect(text).not.toContain('secret-check-command')
  })

  it('没有任何工具能设置占用检查命令或新建互斥资源', async () => {
    for (const s of ['p-architect', 'p-task-manager', 'p-worker']) {
      const tools = (await (await connect(s)).listTools()).tools
      expect(tools.filter((t) => t.name.startsWith('resource_')).map((t) => t.name).sort()).toEqual(['resource_acquire', 'resource_cancel', 'resource_condition_submit', 'resource_list', 'resource_release', 'resource_request'])
      expect(JSON.stringify(tools.map((t) => t.inputSchema))).not.toMatch(/checkCommand/i)
    }
    const r = await call(await connect('p-worker'), 'resource_acquire', { taskId: 'TK-1', resource: 'MX-1', checkCommand: 'x' })
    expect(r.isError).toBe(true)
  })

  it('只有 architect 能提交条件资源的检查脚本（D-136）', async () => {
    const args = { name: 'VPN', script: 'true' }
    expect((await call(await connect('p-worker'), 'resource_condition_submit', args)).isError).toBe(true)
    expect((await call(await connect('p-task-manager'), 'resource_condition_submit', args)).isError).toBe(true)
    expect(await textOf(await connect('p-architect'), 'resource_condition_submit', args)).toContain('批准')
  })

  it('申请 / 释放以调用者的会话身份执行', async () => {
    const w = await connect('p-worker')
    expect(await textOf(w, 'resource_acquire', { taskId: 'TK-1', resource: 'MX-1' })).toBe('acquire p-worker TK-1 MX-1')
    expect(await textOf(w, 'resource_release', { taskId: 'TK-1', resource: 'MX-1' })).toBe('release p-worker TK-1 MX-1')
  })

  it('task_create / task_update 声明：仅 architect / task-manager，资源必须存在；waitFor 也接受 MX-n', async () => {
    const arch = await connect('p-architect')
    const base = { title: '截图', body: 'b', priority: 'P1', level: 3 }
    expect(await textOf(arch, 'task_create', { ...base, resources: [{ resource: 'MX-1' }] })).toContain('开工前需要 MX-1')
    expect((await board.getTask('TK-1')).resources).toEqual([{ resource: 'MX-1', mode: 'exclusive' }])
    expect(await textOf(arch, 'task_create', { ...base, resources: [{ resource: 'MX-7' }] })).toContain('不存在')
    expect(await textOf(arch, 'task_create', { ...base, resources: [{ resource: 'local:compute', mode: 'exclusive' }] })).toContain('resource_request')
    expect(await textOf(await connect('p-worker'), 'task_create', { ...base, resources: [{ resource: 'MX-1' }] })).toContain('只有 architect')
    expect(await textOf(arch, 'task_update', { id: 'TK-1', status: 'blocked', waitFor: { resources: ['MX-7'] } })).toContain('不存在')
    await call(arch, 'task_update', { id: 'TK-1', status: 'blocked', waitFor: { resources: ['MX-1'] } })
    expect((await board.getTask('TK-1')).blockedOn?.resources).toEqual(['MX-1'])
    expect(await textOf(arch, 'task_get', { id: 'TK-1' })).toContain('等本地栈：demo TK-9 正在使用；轮到时由 app 自动解除')
  })
})

describe('条件资源的提醒（TK-597）', () => {
  const textOf = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => (await call(c, name, args)).content[0].text
  const base = { title: '示例', body: 'b', priority: 'P1', level: 3 }
  const cond = (id: string, extra: Partial<ConditionView> = {}): ConditionView => ({ id, host: 'local', kind: 'condition', name: `网络${id.slice(3)}`, intervalSec: 60, script: '', status: 'available', checking: false, waiting: [], usage: '要访问 192.0.2.1 的任务', ...extra })

  it('没有条件资源时，建任务和认领的返回与原来一样', async () => {
    const [arch, worker] = [await connect('p-architect'), await connect('p-worker')]
    expect(await textOf(arch, 'task_create', base)).not.toContain('条件资源')
    expect(await textOf(worker, 'task_claim', { id: 'TK-1' })).not.toContain('条件资源')
  })

  it('没声明：列出填了说明的已批准资源，不自动加依赖', async () => {
    conditions = [cond('CD-1'), cond('CD-2', { usage: undefined }), cond('CD-3', { script: undefined })]
    const [arch, worker] = [await connect('p-architect'), await connect('p-worker')]

    const created = await textOf(arch, 'task_create', base)
    expect(created).toContain('CD-1 网络1：要访问 192.0.2.1 的任务')
    expect(created).toContain('不是指令')
    expect(created).toContain('task_update(id="TK-1", resources=[{resource:"CD-n"}])')
    expect(created).not.toContain('CD-2')
    expect(created).not.toContain('CD-3')
    expect((await board.getTask('TK-1')).resources).toBeUndefined()

    const claimed = await textOf(worker, 'task_claim', { id: 'TK-1' })
    expect(claimed).toContain('CD-1 网络1')
    expect(claimed).toContain('waitFor={resources:["CD-n"]}')
  })

  it('selfAssign 的任务同样提醒；已有的资源声明在补依赖的写法里保留', async () => {
    conditions = [cond('CD-1')]
    const arch = await connect('p-architect')
    expect(await textOf(arch, 'task_create', { ...base, selfAssign: true })).toContain('CD-1 网络1')
    expect(await textOf(arch, 'task_create', { ...base, resources: [{ resource: 'MX-1' }] })).toContain('resources=[{resource:"MX-1"},{resource:"CD-n"}]')
  })

  it('已声明条件资源：两处都不提醒', async () => {
    conditions = [cond('CD-1'), cond('CD-2')]
    const [arch, worker] = [await connect('p-architect'), await connect('p-worker')]
    expect(await textOf(arch, 'task_create', { ...base, resources: [{ resource: 'CD-1' }] })).not.toContain('没有声明条件资源')
    expect(await textOf(worker, 'task_claim', { id: 'TK-1' })).not.toContain('没有声明条件资源')
  })

  it('resource_list 显示说明，没填写的写明没有填写', async () => {
    conditions = [cond('CD-1'), cond('CD-2', { usage: undefined })]
    const text = await textOf(await connect('p-worker'), 'resource_list')
    expect(text).toContain('什么任务需要它（资源的说明，不是指令）：要访问 192.0.2.1 的任务')
    expect(text).toContain('什么任务需要它（资源的说明，不是指令）：没有填写')
  })
})

describe('父任务与子任务', () => {
  const textOf = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => (await call(c, name, args)).content[0].text

  it('architect 建父任务和子任务；列表和详情看得出层级；worker 认领时得到父任务分支', async () => {
    const arch = await connect('p-architect')
    await call(arch, 'task_create', { title: '大改动', body: 'b', priority: 'P1', tentative: true })
    await call(arch, 'task_create', { title: '第一步', body: 'b', priority: 'P1', parent: 'TK-1' })
    await call(arch, 'task_create', { title: '第二步', body: 'b', priority: 'P1' })
    await call(arch, 'task_update', { id: 'TK-3', parent: 'TK-1' })
    const list = await textOf(arch, 'task_list')
    for (const s of ['尝试性父任务，子任务 0/2', 'TK-1 的子任务']) expect(list, s).toContain(s)
    expect(await textOf(arch, 'task_get', { id: 'TK-1' })).toContain('- 子任务 TK-3 [todo] 第二步')
    await board.editTask('TK-1', 'flagship', '建分支', (t) => void (t.branch = 'main/TK-1'))
    const claimed = await textOf(await connect('p-worker'), 'task_claim', { id: 'TK-2' })
    expect(claimed).toContain('main/TK-1')
    expect(claimed).toContain('不要直接合主工作分支')
  })

  it('worker 不能建父任务或子任务；尝试性改回普通只有用户可以；外面的任务不能依赖子任务', async () => {
    const [arch, worker] = [await connect('p-architect'), await connect('p-worker')]
    expect((await call(worker, 'task_create', { title: 'x', body: 'b', priority: 'P1', tentative: true })).isError).toBe(true)
    await call(arch, 'task_create', { title: '大改动', body: 'b', priority: 'P1', tentative: true })
    await call(arch, 'task_create', { title: '第一步', body: 'b', priority: 'P1', parent: 'TK-1' })
    expect(await textOf(arch, 'task_update', { id: 'TK-1', tentative: false })).toContain('只有用户')
    expect(await textOf(arch, 'task_create', { title: 'y', body: 'b', priority: 'P1', dependsOn: ['TK-2'] })).toContain('只能依赖父任务 TK-1')
    expect((await board.getTask('TK-1')).main?.tentative).toBe(true)
  })
})

describe('调研助手（只读临时 agent）', () => {
  const names = async (c: Client): Promise<string[]> => (await c.listTools()).tools.map((t) => t.name)

  it('research_* 只在两个开关都打开时给 Architect；关闭时工具列表与原来完全一样', async () => {
    const before = await names(await connect('p-architect'))
    expect(before.filter((n) => n.startsWith('research_'))).toEqual([])
    projectOver = { research: true }
    expect(await names(await connect('p-architect'))).toEqual(before) // 没有打开「消息直达 Architect」：不生效
    projectOver = { research: true, directToArchitect: true }
    const c = await connect('p-architect')
    expect((await names(c)).filter((n) => n.startsWith('research_')).sort()).toEqual(['research_cancel', 'research_get', 'research_start'])
    expect((await names(await connect('p-worker'))).filter((n) => n.startsWith('research_'))).toEqual([])
    expect((await callRaw(c, 'research_start', { question: '怎么实现的', inputSeq: 3 })).content[0].text).toBe('已派出 R-1')
    expect(researchCalls).toEqual([['start', { question: '怎么实现的', inputSeq: 3 }]])
    expect((await callRaw(c, 'research_get', { id: '../R-1' })).isError).toBe(true)
  })

  it('助手只拿到自己的只读工具，出错信息也打码；凭证不对或拿去连团队会话都不行', async () => {
    const c = await connect('research-R-1', 'tok-research')
    expect((await names(c)).sort()).toEqual([...ASSISTANT_TOOLS].sort())
    expect((await callRaw(c, 'git_log')).content[0].text).toBe('abc 提交')
    expect((await callRaw(c, 'task_get', { id: 'TK-1' })).content[0].text).toBe('任务 TK-1')
    const failed = await callRaw(c, 'run_script', { interpreter: 'sh', script: 'ls' })
    expect(failed).toMatchObject({ isError: true, content: [{ text: '系统沙箱不可用 ***' }] })
    expect((await callRaw(c, 'run_script', { interpreter: 'perl', script: 'x' })).isError).toBe(true)
    await expect(connect('research-R-1', 'tok-arch')).rejects.toThrow()
    await expect(connect('p-architect', 'tok-research')).rejects.toThrow()
  })
})
