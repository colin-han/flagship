import { createServer } from 'node:net'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { KILL_GRACE_MS, SETUP_DENIED_TOOLS, SetupAssistantService, prepareSetupFiles, setupAssistantArgs, type SetupAssistantDeps } from '../../../src/main/project/setupAssistant'
import { startMcpServer } from '../../../src/main/mcp/mcpServer'
import { SETUP_MCP_PROJECT } from '../../../src/main/mcp/setupTools'
import type { PtyProcess } from '../../../src/main/session/ptyHub'
import type { SetupAssistantEndReason, SetupDraft } from '../../../src/shared/setupDraft'

class FakePty implements PtyProcess {
  written: string[] = []
  kills: (string | undefined)[] = []
  exitOnHup = true
  private exitCb: ((e: { exitCode: number }) => void) | undefined
  private dataCb: ((d: string) => void) | undefined
  write(d: string): void {
    this.written.push(d)
  }
  resize(): void {}
  kill(signal?: string): void {
    this.kills.push(signal)
    if (signal === 'SIGKILL' || this.exitOnHup) this.exit()
  }
  onData(cb: (d: string) => void): void {
    this.dataCb = cb
  }
  onExit(cb: (e: { exitCode: number }) => void): void {
    this.exitCb = cb
  }
  emit(d: string): void {
    this.dataCb?.(d)
  }
  exit(): void {
    this.exitCb?.({ exitCode: 0 })
  }
}

function harness(over: Partial<SetupAssistantDeps> = {}) {
  const ptys: FakePty[] = []
  const spawns: { cwd: string; args: string[] }[] = []
  const removed: string[] = []
  const ends: [number, string, SetupAssistantEndReason][] = []
  const drafts: [number, string, SetupDraft][] = []
  const data: string[] = []
  const timers: (() => void)[] = []
  const svc = new SetupAssistantService({
    prepare: async (id, token, name) => ['-n', name, '--token-for-test', token, id],
    spawn: (cwd, args) => {
      spawns.push({ cwd, args })
      const p = new FakePty()
      ptys.push(p)
      return p
    },
    removeFiles: async (id) => void removed.push(id),
    sessionName: (id) => `flagship-${id}`,
    onData: (_w, _id, chunk) => void data.push(chunk),
    onEnd: (w, id, r) => void ends.push([w, id, r]),
    onDraft: (w, id, d) => void drafts.push([w, id, d]),
    newToken: () => 'tok',
    setTimer: (fn) => {
      timers.push(fn)
      return 0 as unknown as ReturnType<typeof setTimeout>
    },
    ...over
  })
  return { svc, ptys, spawns, removed, ends, drafts, data, timers }
}

describe('SetupAssistantService', () => {
  it('启动：在仓库里拉起助手，草案名称先用仓库目录名；会话名唯一', async () => {
    const h = harness()
    const r = await h.svc.start(1, '/repo/demo', 80, 24)
    expect(r.id).toMatch(/^setup-[a-z0-9]+-1$/)
    expect(r.sessionName).toBe(`flagship-${r.id}`)
    expect(r.draft.settings).toEqual({ name: 'demo', mainBranch: '', goal: '' })
    expect(h.spawns).toEqual([{ cwd: '/repo/demo', args: ['-n', r.sessionName, '--token-for-test', 'tok', r.id] }])
    h.ptys[0].emit('hello')
    expect(h.data).toEqual(['hello'])
    await expect(h.svc.start(1, '  ', 80, 24)).rejects.toThrow(/选择仓库/)
  })

  it('启动后登记会话名与仓库（成本归属：建成计入新项目，否则计入「未归属」，TK-475）', async () => {
    const started: Array<[string, string]> = []
    const h = harness({ onStarted: (name, repo) => void started.push([name, repo]) })
    const r = await h.svc.start(1, '/repo/demo', 80, 24)
    expect(started).toEqual([[r.sessionName, '/repo/demo']])
  })

  it('MCP 鉴权：id 与 token 都对上才给上下文；助手改草案推送给界面，用户改草案直接返回', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo', 80, 24)
    expect(h.svc.resolveMcp(id, 'bad')).toBeUndefined()
    expect(h.svc.resolveMcp('setup-x-9', 'tok')).toBeUndefined()
    const ctx = h.svc.resolveMcp(id, 'tok')
    ctx?.apply({ op: 'task', title: '骨架', body: '' })
    expect(h.drafts).toHaveLength(1)
    expect(h.drafts[0][2].tasks.map((t) => t.title)).toEqual(['骨架'])
    const d = h.svc.apply(1, id, { op: 'task', key: 't1', title: '搭骨架', body: 'x', level: 4 })
    expect(d.tasks[0]).toMatchObject({ title: '搭骨架', level: 4 })
    expect(h.drafts).toHaveLength(1)
    expect(h.svc.get(1, id).tasks[0].title).toBe('搭骨架')
    // 别的窗口不能操作
    expect(() => h.svc.apply(2, id, { op: 'remove', key: 't1' })).toThrow(/已关闭/)
  })

  it('seedFor：缺主工作分支时拒绝；齐了返回 seed 与会话名', async () => {
    const h = harness()
    const { id, sessionName } = await h.svc.start(1, '/repo/demo', 80, 24)
    h.svc.apply(1, id, { op: 'task', title: '骨架', body: '' })
    expect(() => h.svc.seedFor(1, id)).toThrow(/主工作分支/)
    h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop' } })
    const s = h.svc.seedFor(1, id)
    expect(s.sessionName).toBe(sessionName)
    expect(s.repoPath).toBe('/repo/demo')
    expect(s.seed.tasks).toHaveLength(1)
  })

  it('取消：结束进程（SIGHUP，不退出再 SIGKILL）、删除会话文件、通知界面；之后 MCP 失效', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo', 80, 24)
    h.ptys[0].exitOnHup = false
    h.svc.stop(1, id)
    expect(h.ptys[0].kills).toEqual(['SIGHUP'])
    for (const t of h.timers) t()
    expect(h.ptys[0].kills).toEqual(['SIGHUP', 'SIGKILL'])
    expect(h.removed).toEqual([id])
    expect(h.ends).toEqual([[1, id, 'closed']])
    expect(h.svc.activeCount()).toBe(0)
    expect(h.svc.resolveMcp(id, 'tok')).toBeUndefined()
    expect(KILL_GRACE_MS).toBeGreaterThan(0)
  })

  it('创建完成结束助手；进程自己退出时保留草案；窗口关闭 / dispose / 新开助手都清理旧的', async () => {
    const h = harness()
    const a = await h.svc.start(1, '/repo/a', 80, 24)
    h.ptys[0].exit()
    expect(h.ends).toEqual([[1, a.id, 'exited']])
    expect(h.svc.get(1, a.id).settings.name).toBe('a')
    h.svc.created(1, a.id)
    expect(h.ends.at(-1)).toEqual([1, a.id, 'created'])
    expect(h.ptys[0].kills).toEqual([])

    const b = await h.svc.start(1, '/repo/b', 80, 24)
    const c = await h.svc.start(1, '/repo/c', 80, 24)
    expect(h.ptys[1].kills).toEqual(['SIGHUP'])
    expect(h.removed).toContain(b.id)
    await h.svc.start(2, '/repo/d', 80, 24)
    h.svc.windowClosed(1)
    expect(h.ptys[2].kills).toEqual(['SIGHUP'])
    expect(h.removed).toContain(c.id)
    h.svc.dispose()
    expect(h.ptys[3].kills).toEqual(['SIGHUP'])
    expect(h.svc.activeCount()).toBe(0)
  })

  it('准备失败：不留会话', async () => {
    const h = harness({
      prepare: async () => {
        throw new Error('写不了')
      }
    })
    await expect(h.svc.start(1, '/repo/demo', 80, 24)).rejects.toThrow(/写不了/)
    expect(h.svc.activeCount()).toBe(0)
    expect(h.spawns).toEqual([])
  })
})

describe('助手参数与会话文件', () => {
  let tmp: string | undefined
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true })
    tmp = undefined
  })

  it('只读：禁用写入工具，只连专用 MCP；有默认模型时带上', async () => {
    const args = setupAssistantArgs({ name: 'n', model: 'opus', mcpConfigPath: '/m.json', promptFile: '/p.md' })
    expect(args.slice(0, 4)).toEqual(['-n', 'n', '--model', 'opus'])
    expect(args[args.indexOf('--disallowedTools') + 1].split(',')).toEqual(SETUP_DENIED_TOOLS)
    expect(args).toContain('--strict-mcp-config')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default')
    expect(setupAssistantArgs({ name: 'n', mcpConfigPath: '/m.json', promptFile: '/p.md' })).not.toContain('--model')
  })

  it('写出 MCP 配置（项目段 _setup）与提示词', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-setup-'))
    const args = await prepareSetupFiles(tmp, { port: 1234, id: 'setup-a-1', token: 'tok', name: 'flagship-setup-a-1' })
    const cfg = JSON.parse(await fs.readFile(args[args.indexOf('--mcp-config') + 1], 'utf8')) as { mcpServers: { flagship: { url: string } } }
    expect(cfg.mcpServers.flagship.url).toBe(`http://127.0.0.1:1234/mcp/${SETUP_MCP_PROJECT}/setup-a-1`)
    expect(await fs.readFile(args[args.indexOf('--append-system-prompt-file') + 1], 'utf8')).toContain('主工作分支')
  })
})

describe('setup_* MCP 工具', () => {
  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const s = createServer()
      s.once('error', reject)
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port
        s.close(() => resolve(p))
      })
    })

  it('助手经 MCP 写预览；团队工具不可见；错误 token 被拒；普通项目路由不受影响', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo', 80, 24)
    const port = await freePort()
    const resolve = vi.fn(() => undefined)
    const server = await startMcpServer({ port, resolve, resolveSetup: (s, t) => h.svc.resolveMcp(s, t) })
    const connect = async (token: string, project = SETUP_MCP_PROJECT): Promise<Client> => {
      const c = new Client({ name: 't', version: '1' })
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${project}/${id}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
      return c
    }
    try {
      await expect(connect('bad')).rejects.toThrow()
      const c = await connect('tok')
      const tools = (await c.listTools()).tools.map((t) => t.name).sort()
      expect(tools).toEqual(['setup_discussion', 'setup_get', 'setup_remove', 'setup_requirement', 'setup_settings', 'setup_task'])
      const call = async (name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
      expect((await call('setup_settings', { mainBranch: 'develop', goal: '演示' })).content[0].text).toContain('主工作分支：develop')
      await call('setup_requirement', { text: '# 需求' })
      await call('setup_discussion', { title: '选型', body: 'x' })
      const t = await call('setup_task', { title: '骨架', body: 'y', priority: 'P0', level: 4 })
      expect(t.content[0].text).toContain('t1「骨架」P0 L4')
      const bad = await call('setup_task', { title: 'z', body: '', level: 7 })
      expect(bad.isError).toBe(true)
      expect((await call('setup_get', {})).content[0].text).toContain('"requirement": "# 需求"')
      await call('setup_remove', { key: 'd1' })
      expect(h.svc.get(1, id).discussions).toEqual([])
      expect(h.drafts.length).toBe(5)
      await c.close()
      // 普通项目路径仍走 resolve
      await expect(connect('tok', 'demo')).rejects.toThrow()
      expect(resolve).toHaveBeenCalledWith('demo', id, 'tok')
      // 助手关闭后 token 失效
      h.svc.stop(1, id)
      await expect(connect('tok')).rejects.toThrow()
    } finally {
      await server.close()
    }
  })
})
