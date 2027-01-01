import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CoordinatorQueries, NOT_RUNNING, type ProjectSource } from '../../../src/main/coordinator/queries'
import { COORDINATOR_MCP_PROJECT, COORDINATOR_MCP_SESSION, COORDINATOR_TOOLS } from '../../../src/main/coordinator/tools'
import { startMcpServer } from '../../../src/main/mcp/mcpServer'
import { redactOutput } from '../../../src/main/research/redactOutput'
import { SchedulerService } from '../../../src/main/scheduler/schedulerService'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { MemoryStore } from '../../../src/main/store/memoryStore'
import { whenLocksIdle } from '../../../src/main/store/atomicFile'
import type { AgentRequest } from '../../../src/shared/agentControl'
import { buildOverviewProject, type OverviewSnapshot } from '../../../src/shared/overview'
import { DEFAULT_LOCAL_COMPUTE, type ResourceSnapshot } from '../../../src/shared/resources'
import type { ProjectConfig, SessionRuntime } from '../../../src/shared/types'

const SECRET = 'correct-horse-battery'
const cfg = (slug: string, name: string, over: Partial<ProjectConfig> = {}): ProjectConfig =>
  ({ slug, name, goal: `${name}的目标`, sessions: [{ role: 'architect', workerId: 0, displayName: 'Architect' }, { role: 'worker-1', workerId: 1, displayName: '小甲' }], ...over }) as unknown as ProjectConfig

let dir: string
let configs: ProjectConfig[]
let resources: ResourceSnapshot
let q: CoordinatorQueries
/** 正在运行的项目 */
let running: Set<string>

const boardOf = (slug: string): BoardStore => new BoardStore(join(dir, slug), new EventLog(join(dir, slug)))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'coordinator-q-'))
  configs = [cfg('demo', '演示'), cfg('beta', 'Project beta'), cfg('old', '旧项目', { archived: true })]
  running = new Set(['demo'])
  resources = { resources: [DEFAULT_LOCAL_COMPUTE], states: [], requests: [], history: [], holders: [], mutexes: [], conditions: [] } as unknown as ResourceSnapshot
  const source = (c: ProjectConfig): ProjectSource => {
    const board = boardOf(c.slug)
    return {
      board,
      schedulers: () => new SchedulerService(join(dir, c.slug), new EventLog(join(dir, c.slug)), board).list(),
      unapprovedMonitors: async () => (c.slug === 'beta' ? ['构建监视'] : []),
      sessionNames: { architect: `${c.slug}-architect`, 'worker-1': `${c.slug}-worker-1` },
      ...(running.has(c.slug)
        ? {
            sessions: [{ role: 'worker-1', name: `${c.slug}-worker-1`, status: 'busy', model: 'sonnet' } as unknown as SessionRuntime],
            agentRequests: async () => [{ id: 'C-1', status: 'pending', callerLabel: 'W-0（Architect）', ops: [{ target: 't', targetLabel: '小甲', field: 'model', fieldLabel: '模型', before: 'a', after: 'b' }] } as unknown as AgentRequest]
          }
        : {})
    }
  }
  const overview = async (): Promise<OverviewSnapshot> => ({
    projects: await Promise.all(
      configs.filter((c) => !c.archived).map(async (c) =>
        buildOverviewProject({ slug: c.slug, name: c.name, loaded: running.has(c.slug), background: false, schedulers: [], discussions: await boardOf(c.slug).listDiscussions(), discussionReads: {}, tasks: await boardOf(c.slug).listTasks(), sessions: [], expectedOffline: new Set(), labels: {}, monitors: [], phases: [], waits: {}, resources, now: Date.now() })
      )
    ),
    archived: [{ slug: 'old', name: '旧项目' }],
    quota: { fiveHour: { percent: 40 }, updatedAt: new Date().toISOString() } as unknown as OverviewSnapshot['quota']
  })
  q = new CoordinatorQueries({ projects: async () => configs, source, overview, resources: () => resources, externalPending: () => [], redact: (t) => redactOutput(t, [SECRET]) })
})
afterEach(async () => {
  await whenLocksIdle()
  await rm(dir, { recursive: true, force: true })
})

const task = (slug: string, title: string, body = '正文'): Promise<{ id: string }> => boardOf(slug).createTask({ title, body, priority: 'P1', createdBy: 'user' })

describe('查询', () => {
  it('没打开的项目也能查，并注明没有运行', async () => {
    await task('demo', '导出报表')
    await task('beta', '登录页', '登录页的正文')
    await boardOf('beta').createDiscussion({ title: '用哪种登录方式', body: '选项', createdBy: 'architect', status: 'needs-user' } as Parameters<BoardStore['createDiscussion']>[0])
    const list = await q.taskList({})
    expect(list).toContain('- demo/TK-1 [待派单] P1 导出报表')
    expect(list).toContain(`## beta（Project beta）——${NOT_RUNNING}`)
    expect(list).toContain('beta/TK-1')
    expect(list).not.toContain('old')
    expect(await q.task('Project beta', 'TK-1')).toMatch(new RegExp(`${NOT_RUNNING}[\\s\\S]*登录页的正文`))
    expect(await q.discussionList({ project: 'beta' })).toContain('beta/D-1 [等你回答] 用哪种登录方式')
    expect(await q.discussion('beta', 'D-1')).toContain(NOT_RUNNING)
    expect(await q.sessionList()).toMatch(/小甲：忙碌[\s\S]*beta[\s\S]*都没有启动/)
    expect(await q.schedulerList()).toContain('没有计划任务：demo、beta（没有运行）')
    const projects = await q.projectList()
    expect(projects).toContain('beta（Project beta）：没有运行')
    expect(projects).toContain('已归档，查不到内容：old')
  })

  it('列表默认只列没完成的，能按项目和状态筛选，超过上限时说明', async () => {
    for (let i = 0; i < 4; i++) await task('demo', `任务${i}`)
    await boardOf('demo').updateTask('TK-1', 'user', { status: 'cancelled' })
    expect(await q.taskList({ project: 'demo' })).not.toContain('demo/TK-1 ')
    expect(await q.taskList({ status: 'cancelled' })).toMatch(/demo\/TK-1 \[已取消\][\s\S]*没有「已取消」的任务：beta/)
    expect(await q.taskList({ project: 'demo', limit: 2 })).toContain('共 3 条，只列了 2 条')
  })

  it('按「已合并」筛选没有结果时，说明里的状态名按发布分支显示', async () => {
    const text = await q.taskList({ status: 'merged' })
    expect(text).toMatch(/没有「(待发布|已完成)」的任务/)
    expect(text).not.toContain('没有「已合并」')
  })

  it('找不到、已归档的项目说明原因', async () => {
    await expect(q.taskList({ project: 'nope' })).rejects.toThrow('没有项目 nope')
    await expect(q.taskList({ project: 'old' })).rejects.toThrow('已归档')
    await expect(q.checkRef('demo', 'TK-9')).rejects.toThrow()
  })

  it('等用户处理的事：问题、申请、等待中与停摆的任务', async () => {
    const at = Date.now()
    await task('demo', '等拍板')
    await boardOf('demo').createDiscussion({ title: '选哪个', body: 'x', createdBy: 'architect', status: 'needs-user' } as Parameters<BoardStore['createDiscussion']>[0])
    await boardOf('demo').updateTask('TK-1', 'user', { status: 'blocked', waitFor: { discussions: ['D-1'], reason: '等拍板' } } as Parameters<BoardStore['updateTask']>[2])
    await task('demo', '卡住的')
    await boardOf('demo').dispatchTask('TK-2', 'demo-worker-1')
    resources.requests = [{ id: 'XR-1', status: 'pending', project: 'demo', task: 'TK-2', reason: '跑压测' }] as unknown as ResourceSnapshot['requests']
    const late = new CoordinatorQueries({ ...(q as unknown as { d: ConstructorParameters<typeof CoordinatorQueries>[0] }).d, now: () => at + 5 * 3600_000 })
    const text = await late.waitingList()
    expect(text).toMatch(/demo\/D-1 选哪个/)
    expect(text).toMatch(/独占本机：XR-1，任务 demo\/TK-2，理由：跑压测/)
    expect(text).toMatch(/操作确认 C-1/)
    expect(text).toMatch(/等待中的任务\n- demo\/TK-1 等拍板，等你回答 D-1（共 2 件）/)
    expect(text).toMatch(/停摆的任务[^\n]*\n- demo\/TK-2 \[执行中\] 卡住的（小甲）/)
    expect(text).toMatch(/beta[\s\S]*Monitor「构建监视」/)
  })

  it('密钥打码：密钥库里的值和外形像密钥的都不给', async () => {
    const key = `sk-ant-api03-${'a1B2'.repeat(12)}`
    await task('demo', `标题 ${SECRET}`, `用 ${SECRET} 登录，或 ${key}`)
    for (const text of [await q.taskList({}), await q.task('demo', 'TK-1'), await q.waitingList()]) {
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain(key)
    }
  })

  it('资源不带检查命令与脚本', async () => {
    resources.mutexes = [{ id: 'MX-1', name: '测试机', checkCommand: 'secret-command', usage: 'u', queue: [{ project: 'beta', task: 'TK-3', enqueuedAt: new Date().toISOString() }], holder: { project: 'demo', task: 'TK-1', acquiredAt: new Date().toISOString() } }] as unknown as ResourceSnapshot['mutexes']
    const text = q.resourceList()
    expect(text).toMatch(/测试机[\s\S]*demo\/TK-1 在用[\s\S]*排队第 1：beta\/TK-3/)
    expect(text).not.toContain('secret-command')
    expect(await q.quota()).toContain('5 小时额度')
  })
})

describe('MCP 工具', () => {
  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const s = createServer()
      s.once('error', reject)
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port
        s.close(() => resolve(p))
      })
    })

  it('只有查询、自己的 memory、提请求和给用户留言：没有 shell、文件、网络、写入项目的工具；读不到各会话的 memory', async () => {
    await task('demo', '导出报表')
    await new MemoryStore(join(dir, 'demo')).append('architect', '会话自己的笔记', 'architect')
    const memory = new MemoryStore(join(dir, 'coordinator'))
    const versions: string[] = []
    const sent: string[] = []
    const answered: unknown[] = []
    const port = await freePort()
    const server = await startMcpServer({
      port,
      resolve: () => undefined,
      resolveCoordinator: (s, t) => (s === COORDINATOR_MCP_SESSION && t === 'tok' ? { queries: q, memory, onMemory: (v) => void versions.push(v), grants: { list: async () => '待发放的申请', answer: async (answers) => (answered.push(...answers), [{ key: 'XR-1', ok: true }, { key: 'XR-2', ok: false, error: '先不给要写明原因' }]) }, requests: { send: async (project, content) => (sent.push(`${project}:${content}`), { id: 'X-1', toName: project }), list: async () => [] }, askUser: () => undefined, redact: (x) => x } : undefined)
    })
    const connect = async (token: string, project = COORDINATOR_MCP_PROJECT): Promise<Client> => {
      const c = new Client({ name: 't', version: '1' })
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${project}/${COORDINATOR_MCP_SESSION}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
      return c
    }
    try {
      await expect(connect('bad')).rejects.toThrow()
      await expect(connect('tok', 'demo')).rejects.toThrow()
      const c = await connect('tok')
      const names = (await c.listTools()).tools.map((t) => t.name).sort()
      expect(names).toEqual([...COORDINATOR_TOOLS].sort())
      // 守护：查询之外只能写自己的 memory、给 Architect 提请求、给用户留言，没有任何能修改项目的工具
      expect(names.filter((n) => !/_(list|get)$/.test(n))).toEqual(['ask_user', 'grant_answer', 'memory_append', 'memory_update', 'request_send'])
      const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
        const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
        return { text: r.content[0].text, isError: r.isError === true }
      }
      expect((await call('task_list')).text).toContain('demo/TK-1')
      expect(await call('task_get', { project: 'demo', id: 'TK-9' })).toMatchObject({ isError: true })
      expect((await call('grant_list')).text).toBe('待发放的申请')
      const said = await call('grant_answer', { answers: [{ key: 'XR-1', version: 1, give: true, reason: '可以给' }, { key: 'XR-2', version: 2, give: false, reason: '' }] })
      expect(said.text).toBe('XR-1：已接受\nXR-2：没有接受：先不给要写明原因')
      expect((await call('grant_answer', { answers: [{ key: 'XR-1', version: 1, give: true }] })).isError).toBe(true) // 不写原因的不收
      expect(answered).toEqual([{ key: 'XR-1', version: 1, give: true, reason: '可以给' }, { key: 'XR-2', version: 2, give: false, reason: '', wait: {} }])
      expect((await call('request_send', { project: 'demo', what: '建计划任务', why: '夜里跑', relaying_user: true })).text).toContain('X-1')
      expect(sent[0]).toContain('建计划任务')
      await call('memory_append', { note: '先说结论' })
      const m = await call('memory_get')
      expect(m.text).toContain('先说结论')
      expect(m.text).not.toContain('会话自己的笔记')
      expect((await call('memory_update', { content: '新的', version: '0' })).isError).toBe(true)
      expect((await call('memory_update', { content: '新的', version: versions.at(-1) })).isError).toBe(false)
      expect((await memory.read('coordinator')).content).toBe('新的')
      expect((await new MemoryStore(join(dir, 'demo')).read('architect')).content).toContain('会话自己的笔记')
    } finally {
      await server.close()
    }
  })
})
