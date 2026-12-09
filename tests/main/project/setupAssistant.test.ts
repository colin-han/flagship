import { createServer } from 'node:net'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  KILL_GRACE_MS,
  SETUP_DENIED_TOOLS,
  SETUP_INITIAL_PROMPT,
  SetupAssistantService,
  prepareSetupFiles,
  setupAssistantArgs,
  type ChatProcess,
  type SetupAssistantDeps
} from '../../../src/main/project/setupAssistant'
import { startMcpServer } from '../../../src/main/mcp/mcpServer'
import { SETUP_MCP_PROJECT, type SetupCreateOptions } from '../../../src/main/mcp/setupTools'
import type { ChatEvent } from '../../../src/shared/setupChat'
import type { SetupAssistantEndReason, SetupDraft } from '../../../src/shared/setupDraft'
import type { CreateProjectResult } from '../../../src/shared/ipc'

/** 假的 stream-json 进程：记录 stdin，测试里手动吐 stdout / 退出 */
class FakeProc implements ChatProcess {
  stdin: string[] = []
  kills: string[] = []
  exitOnTerm = true
  private out: ((c: string) => void)[] = []
  private err: ((c: string) => void)[] = []
  private exits: ((code: number | null) => void)[] = []
  private exited: { code: number | null } | undefined
  write(d: string): void {
    this.stdin.push(d)
  }
  onStdout(cb: (c: string) => void): void {
    this.out.push(cb)
  }
  onStderr(cb: (c: string) => void): void {
    this.err.push(cb)
  }
  onExit(cb: (code: number | null) => void): void {
    if (this.exited) cb(this.exited.code)
    else this.exits.push(cb)
  }
  kill(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.kills.push(signal)
    if (signal === 'SIGKILL' || this.exitOnTerm) this.exit(null)
  }
  emit(...lines: unknown[]): void {
    for (const cb of this.out) cb(lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
  }
  stderr(t: string): void {
    for (const cb of this.err) cb(t)
  }
  exit(code: number | null): void {
    if (this.exited) return
    this.exited = { code }
    for (const cb of this.exits.splice(0)) cb(code)
  }
  /** stdin 里写过的用户消息 */
  sent(): string[] {
    return this.stdin.map((l) => (JSON.parse(l) as { message: { content: string } }).message.content)
  }
}

/** 一轮简单回复（带流式文本） */
const reply = (msgId: string, text: string, sessionId = 'sess-1'): unknown[] => [
  { type: 'system', subtype: 'init', session_id: sessionId },
  { type: 'stream_event', event: { type: 'message_start', message: { id: msgId } } },
  { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
  { type: 'assistant', message: { id: msgId, content: [{ type: 'text', text }] } },
  { type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId }
]

function harness(over: Partial<SetupAssistantDeps> = {}) {
  const procs: FakeProc[] = []
  const spawns: { cwd: string; args: string[] }[] = []
  const removed: string[] = []
  const ends: [number, string, SetupAssistantEndReason][] = []
  const drafts: [number, string, SetupDraft][] = []
  const chat: ChatEvent[] = []
  const creates: [number, string, SetupCreateOptions][] = []
  const timers: (() => void)[] = []
  let createResult: CreateProjectResult = { ok: true }
  const svc: SetupAssistantService = new SetupAssistantService({
    prepare: async () => ({ mcpConfigPath: '/m.json', promptFile: '/p.md' }),
    spawn: (cwd, args) => {
      spawns.push({ cwd, args })
      const p = new FakeProc()
      procs.push(p)
      return p
    },
    removeFiles: async (id) => void removed.push(id),
    sessionName: (id) => `flagship-${id}`,
    onChat: (_w, _id, ev) => void chat.push(ev),
    onEnd: (w, id, r) => void ends.push([w, id, r]),
    onDraft: (w, id, d) => void drafts.push([w, id, d]),
    create: async (w, id, opts) => {
      creates.push([w, id, opts])
      if (createResult.ok) svc.created(w, id)
      return createResult
    },
    newToken: () => 'tok',
    setTimer: (fn) => {
      timers.push(fn)
      return 0 as unknown as ReturnType<typeof setTimeout>
    },
    ...over
  })
  return {
    svc,
    procs,
    spawns,
    removed,
    ends,
    drafts,
    chat,
    creates,
    timers,
    setCreateResult: (r: CreateProjectResult) => {
      createResult = r
    }
  }
}

describe('SetupAssistantService（stream-json 聊天）', () => {
  it('启动：在仓库里拉起 stream-json 会话、代发开场指令（不显示）；会话名唯一；草案名称先用仓库目录名', async () => {
    const h = harness()
    const r = await h.svc.start(1, '/repo/demo')
    expect(r.id).toMatch(/^setup-[a-z0-9]+-1$/)
    expect(r.sessionName).toBe(`flagship-${r.id}`)
    expect(r.draft.settings).toEqual({ name: 'demo', mainBranch: '', goal: '' })
    expect(h.spawns[0].cwd).toBe('/repo/demo')
    expect(h.spawns[0].args).toEqual(expect.arrayContaining(['-p', '--input-format', 'stream-json', '-n', r.sessionName]))
    expect(h.procs[0].sent()).toEqual([SETUP_INITIAL_PROMPT])
    // 开场指令不进聊天记录，但助手处于处理中
    expect(r.chat).toMatchObject({ messages: [], busy: true })
    await expect(h.svc.start(1, '  ')).rejects.toThrow(/选择仓库/)
  })

  it('助手回复流式进入聊天；用户发消息写入 stdin；本轮结束后不再处理中', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
    h.procs[0].emit(...reply('m1', '这是一个演示仓库。'))
    expect(h.svc.chatOf(id)).toMatchObject({ busy: false, messages: [{ role: 'assistant', text: '这是一个演示仓库。' }] })
    h.svc.send(1, id, '  主工作分支用 main  ')
    expect(h.procs[0].sent().at(-1)).toBe('主工作分支用 main')
    expect(h.svc.chatOf(id)?.messages.at(-1)).toMatchObject({ role: 'user', text: '主工作分支用 main' })
    expect(h.svc.chatOf(id)?.busy).toBe(true)
    h.svc.send(1, id, '   ')
    expect(h.procs[0].sent()).toHaveLength(2)
    // 推给界面的事件与服务里的状态一致（界面用同一个 reducer 组装）
    expect(h.chat.map((e) => e.t)).toEqual(['user', 'assistantStart', 'delta', 'turnEnd', 'user'])
  })

  it('进程意外退出：聊天给出原因；再发消息用 --resume 续上原会话（会话名不变）', async () => {
    const h = harness()
    const { id, sessionName } = await h.svc.start(1, '/repo/demo')
    h.procs[0].emit(...reply('m1', '好的', 'sess-42'))
    h.svc.send(1, id, '继续')
    h.procs[0].stderr('boom\n')
    h.procs[0].exit(1)
    expect(h.svc.chatOf(id)).toMatchObject({ busy: false })
    expect(h.svc.chatOf(id)?.error).toMatch(/退出码 1.*boom/s)
    h.svc.send(1, id, '还在吗')
    expect(h.spawns).toHaveLength(2)
    const args = h.spawns[1].args
    expect(args[args.indexOf('--resume') + 1]).toBe('sess-42')
    expect(args[args.indexOf('-n') + 1]).toBe(sessionName)
    expect(h.procs[1].sent()).toEqual(['还在吗'])
  })

  it('MCP 鉴权：id 与 token 都对上才给上下文；助手改草案推送给界面，用户改草案直接返回', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
    expect(h.svc.resolveMcp(id, 'bad')).toBeUndefined()
    expect(h.svc.resolveMcp('setup-x-9', 'tok')).toBeUndefined()
    h.svc.resolveMcp(id, 'tok')?.apply({ op: 'task', title: '骨架', body: '' })
    expect(h.drafts).toHaveLength(1)
    const d = h.svc.apply(1, id, { op: 'task', key: 't1', title: '搭骨架', body: 'x', level: 4 })
    expect(d.tasks[0]).toMatchObject({ title: '搭骨架', level: 4 })
    expect(h.drafts).toHaveLength(1)
    expect(() => h.svc.apply(2, id, { op: 'remove', key: 't1' })).toThrow(/已关闭/)
  })

  it('setup_create 与按钮走同一条创建路径：成功后结束助手；失败时助手保留、返回原因', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
    h.setCreateResult({ ok: false, message: '还没有确认主工作分支' })
    const ctx = h.svc.resolveMcp(id, 'tok')
    expect(await ctx?.create({})).toEqual({ ok: false, message: '还没有确认主工作分支' })
    expect(h.svc.activeCount()).toBe(1)
    expect(await h.svc.create(1, id, { createMainBranchFrom: 'main' })).toMatchObject({ ok: false })
    h.setCreateResult({ ok: true })
    expect(await ctx?.create({})).toEqual({ ok: true })
    expect(h.creates).toEqual([
      [1, id, {}],
      [1, id, { createMainBranchFrom: 'main' }],
      [1, id, {}]
    ])
    expect(h.svc.activeCount()).toBe(0)
    expect(h.ends).toEqual([[1, id, 'created']])
    expect(h.procs[0].kills).toEqual(['SIGTERM'])
    expect(h.removed).toEqual([id])
    // 结束后 MCP 失效
    expect(h.svc.resolveMcp(id, 'tok')).toBeUndefined()
  })

  it('seedFor：缺主工作分支时拒绝；齐了返回 seed 与会话名', async () => {
    const h = harness()
    const { id, sessionName } = await h.svc.start(1, '/repo/demo')
    h.svc.apply(1, id, { op: 'task', title: '骨架', body: '' })
    expect(() => h.svc.seedFor(1, id)).toThrow(/主工作分支/)
    h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop' } })
    const s = h.svc.seedFor(1, id)
    expect(s).toMatchObject({ sessionName, repoPath: '/repo/demo' })
    expect(s.seed.tasks).toHaveLength(1)
  })

  it('取消：结束进程（SIGTERM，不退出再 SIGKILL）、删除会话文件、通知界面', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
    h.procs[0].exitOnTerm = false
    h.svc.stop(1, id)
    expect(h.procs[0].kills).toEqual(['SIGTERM'])
    for (const t of h.timers) t()
    expect(h.procs[0].kills).toEqual(['SIGTERM', 'SIGKILL'])
    expect(h.removed).toEqual([id])
    expect(h.ends).toEqual([[1, id, 'closed']])
    expect(h.svc.activeCount()).toBe(0)
    expect(() => h.svc.send(1, id, 'x')).toThrow(/已关闭/)
    expect(KILL_GRACE_MS).toBeGreaterThan(0)
  })

  it('窗口关闭 / dispose / 新开助手都清理旧的', async () => {
    const h = harness()
    const a = await h.svc.start(1, '/repo/a')
    const b = await h.svc.start(1, '/repo/b')
    expect(h.procs[0].kills).toEqual(['SIGTERM'])
    expect(h.removed).toContain(a.id)
    await h.svc.start(2, '/repo/c')
    h.svc.windowClosed(1)
    expect(h.procs[1].kills).toEqual(['SIGTERM'])
    expect(h.removed).toContain(b.id)
    h.svc.dispose()
    expect(h.procs[2].kills).toEqual(['SIGTERM'])
    expect(h.svc.activeCount()).toBe(0)
  })

  it('启动后登记会话名与仓库（成本归属：建成计入新项目，否则计入「未归属」，TK-475）', async () => {
    const started: Array<[string, string]> = []
    const h = harness({ onStarted: (name, repo) => void started.push([name, repo]) })
    const r = await h.svc.start(1, '/repo/demo')
    expect(started).toEqual([[r.sessionName, '/repo/demo']])
  })

  it('准备失败：不留会话', async () => {
    const h = harness({
      prepare: async () => {
        throw new Error('写不了')
      }
    })
    await expect(h.svc.start(1, '/repo/demo')).rejects.toThrow(/写不了/)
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

  it('stream-json 多轮会话；只读：限定内置工具、禁用写入工具、需要询问的一律拒绝，只连专用 MCP', () => {
    const args = setupAssistantArgs({ name: 'n', model: 'opus', mcpConfigPath: '/m.json', promptFile: '/p.md' })
    expect(args.slice(0, 7)).toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'])
    expect(args[args.indexOf('-n') + 1]).toBe('n')
    expect(args[args.indexOf('--model') + 1]).toBe('opus')
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Bash')
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none')
    expect(args[args.indexOf('--disallowedTools') + 1].split(',')).toEqual(SETUP_DENIED_TOOLS)
    expect(args).toContain('--strict-mcp-config')
    expect(args).not.toContain('--resume')
    const noModel = setupAssistantArgs({ name: 'n', mcpConfigPath: '/m.json', promptFile: '/p.md', resume: 'sess-1' })
    expect(noModel).not.toContain('--model')
    expect(noModel.slice(-2)).toEqual(['--resume', 'sess-1'])
  })

  it('写出 MCP 配置（项目段 _setup）与提示词', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-setup-'))
    const files = await prepareSetupFiles(tmp, { port: 1234, id: 'setup-a-1', token: 'tok' })
    const cfg = JSON.parse(await fs.readFile(files.mcpConfigPath, 'utf8')) as { mcpServers: { flagship: { url: string } } }
    expect(cfg.mcpServers.flagship.url).toBe(`http://127.0.0.1:1234/mcp/${SETUP_MCP_PROJECT}/setup-a-1`)
    const prompt = await fs.readFile(files.promptFile, 'utf8')
    expect(prompt).toContain('主工作分支')
    expect(prompt).toContain('setup_create')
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

  it('助手经 MCP 写预览、setup_create 创建；团队工具不可见；错误 token 被拒；普通项目路由不受影响', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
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
      expect(tools).toEqual(['setup_create', 'setup_discussion', 'setup_get', 'setup_remove', 'setup_requirement', 'setup_settings', 'setup_task'])
      const call = async (name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
      expect((await call('setup_settings', { mainBranch: 'develop', goal: '演示' })).content[0].text).toContain('主工作分支：develop')
      await call('setup_requirement', { text: '# 需求' })
      await call('setup_discussion', { title: '选型', body: 'x' })
      const t = await call('setup_task', { title: '骨架', body: 'y', priority: 'P0', level: 4 })
      expect(t.content[0].text).toContain('t1「骨架」P0 L4')
      expect((await call('setup_task', { title: 'z', body: '', level: 7 })).isError).toBe(true)
      expect((await call('setup_get', {})).content[0].text).toContain('"requirement": "# 需求"')
      await call('setup_remove', { key: 'd1' })
      expect(h.svc.get(1, id).discussions).toEqual([])
      expect(h.drafts.length).toBe(5)

      // setup_create：校验失败 / 分支不存在时返回错误与下一步提示，助手保留
      h.setCreateResult({ ok: false, message: '项目 demo 已存在' })
      const failed = await call('setup_create', {})
      expect(failed.isError).toBe(true)
      expect(failed.content[0].text).toContain('创建失败：项目 demo 已存在')
      h.setCreateResult({ ok: false, code: 'BRANCH_MISSING', branch: 'develop', message: 'x' })
      const missing = await call('setup_create', {})
      expect(missing.content[0].text).toMatch(/develop 不存在.*createMainBranchFrom/)
      // 成功：助手随即结束
      h.setCreateResult({ ok: true })
      const ok = await call('setup_create', { createMainBranchFrom: 'main' })
      expect(ok.isError).toBeFalsy()
      expect(ok.content[0].text).toContain('项目已创建')
      expect(h.creates.at(-1)).toEqual([1, id, { createMainBranchFrom: 'main' }])
      expect(h.svc.activeCount()).toBe(0)
      await c.close()
      // 普通项目路径仍走 resolve
      await expect(connect('tok', 'demo')).rejects.toThrow()
      expect(resolve).toHaveBeenCalledWith('demo', id, 'tok')
      // 助手结束后 token 失效
      await expect(connect('tok')).rejects.toThrow()
    } finally {
      await server.close()
    }
  })
})
