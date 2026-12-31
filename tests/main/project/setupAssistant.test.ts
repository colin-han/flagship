import { createServer } from 'node:net'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  KILL_GRACE_MS,
  SETUP_ALLOWED_TOOLS,
  SETUP_DENIED_TOOLS,
  SETUP_INITIAL_PROMPT,
  NOT_TRUSTED_CODE,
  SetupAssistantService,
  prepareSetupFiles,
  setupAssistantArgs,
  handoffText,
  type ChatProcess,
  type SetupAssistantDeps
} from '../../../src/main/project/setupAssistant'
import { startMcpServer } from '../../../src/main/mcp/mcpServer'
import { SETUP_MCP_PROJECT, type SetupCreateOptions } from '../../../src/main/mcp/setupTools'
import type { ChatEvent } from '../../../src/shared/setupChat'
import { draftBlockReason, draftSummary, repoFileFields, type SetupAssistantEndReason, type SetupDraft } from '../../../src/shared/setupDraft'
import { parseProjectSettings } from '../../../src/shared/projectSettingsFile'
import type { RepoSettingsReadView } from '../../../src/shared/ipc'
import type { CreateProjectResult } from '../../../src/shared/ipc'
import { configureProfiles } from '../../../src/main/session/modelProvider'
import type { SetupRuntimeConfig } from '../../../src/main/project/setupRuntime'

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
    prepare: async () => ({ mcpConfigPath: '/m.json', promptFile: '/p.md', settingsPath: '/settings.json' }),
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
    expect(r.draft.settings).toEqual({ name: 'demo', mainBranch: '', goal: '', repoPath: '/repo/demo' })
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
    await h.svc.resolveMcp(id, 'tok')?.apply({ op: 'task', title: '骨架', body: '' })
    expect(h.drafts).toHaveLength(1)
    const d = await h.svc.apply(1, id, { op: 'task', key: 't1', title: '搭骨架', body: 'x', level: 4 })
    expect(d.tasks[0]).toMatchObject({ title: '搭骨架', level: 4 })
    expect(h.drafts).toHaveLength(1)
    await expect(h.svc.apply(2, id, { op: 'remove', key: 't1' })).rejects.toThrow(/已关闭/)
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
    await h.svc.apply(1, id, { op: 'task', title: '骨架', body: '' })
    expect(() => h.svc.seedFor(1, id)).toThrow(/主工作分支/)
    await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop' } })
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

  /** --settings 里除了禁读规则之外的内容 */
  const settingsOf = (args: string[]): Record<string, unknown> => {
    const { permissions, ...rest } = JSON.parse(args[args.indexOf('--settings') + 1]) as { permissions: { deny: string[] } }
    expect(permissions.deny).toContain('Read(**/.env*)')
    return rest
  }

  it('未配置 Model Profile（无 runtime 依赖）时不传 --model，--settings 只有禁读规则（TK-20）', async () => {
    const h = harness()
    await h.svc.start(1, '/repo/demo')
    expect(h.spawns[0].args).not.toContain('--model')
    expect(settingsOf(h.spawns[0].args)).toEqual({})
  })

  it('按系统默认 Model Profile 运行：--model / --settings 用解析结果，只读约束不变；默认 Profile 改后下一次拉起用新配置（TK-20）', async () => {
    let cfg: SetupRuntimeConfig = { model: 'glm-5.3', settings: '{"env":{"ANTHROPIC_BASE_URL":"https://demo.example"}}' }
    const h = harness({ runtime: () => cfg })
    const { id } = await h.svc.start(1, '/repo/demo')
    const args = h.spawns[0].args
    expect(args[args.indexOf('--model') + 1]).toBe('glm-5.3')
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toMatchObject({ env: { ANTHROPIC_BASE_URL: 'https://demo.example' } })
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none')
    expect(args[args.indexOf('--allowedTools') + 1].split(',')).toEqual(SETUP_ALLOWED_TOOLS)
    expect(args[args.indexOf('--disallowedTools') + 1].split(',')).toEqual(SETUP_DENIED_TOOLS)
    // 运行中的进程不打断
    h.procs[0].emit(...reply('m1', '好的', 'sess-1'))
    cfg = { model: 'opus' }
    h.svc.send(1, id, '下一句')
    expect(h.spawns).toHaveLength(1)
    // 默认 Profile 改了：下一次拉起（进程退出后续上时）用新配置
    h.procs[0].exit(0)
    h.svc.send(1, id, '再一句')
    expect(h.spawns).toHaveLength(2)
    const next = h.spawns[1].args
    expect(next[next.indexOf('--model') + 1]).toBe('opus')
    expect(settingsOf(next)).toEqual({})
    expect(next[next.indexOf('--setting-sources') + 1]).toBe('')
    expect(next[next.indexOf('--resume') + 1]).toBe('sess-1')
  })

  it('Provider 带密钥时：参数里只有会话目录里的文件路径（随会话文件一起删除）', async () => {
    const key = 'fake-key-0123456789'
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-settings-'))
    const settingsPath = path.join(dir, 'settings.json')
    configureProfiles({ loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: key }) })
    try {
      const h = harness({
        prepare: async () => ({ mcpConfigPath: '/m.json', promptFile: '/p.md', settingsPath }),
        runtime: () => ({ model: 'glm-5.3', settings: JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: key } }) })
      })
      await h.svc.start(1, '/repo/demo')
      const args = h.spawns[0].args
      expect(args.join(' ')).not.toContain(key)
      expect(args[args.indexOf('--settings') + 1]).toBe(settingsPath)
      expect(await fs.readFile(settingsPath, 'utf8')).toContain(key)
    } finally {
      configureProfiles({ loadSecrets: () => ({}) })
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('回退：--model 用默认模型、不带 Provider 设置，聊天里一行提示回退原因（TK-20）', async () => {
    const h = harness({ runtime: () => ({ model: 'sonnet', fallback: '项目使用默认 Profile，但未设置默认 Profile，已回退到默认模型 sonnet + claude-official' }) })
    const { id } = await h.svc.start(1, '/repo/demo')
    const args = h.spawns[0].args
    expect(args[args.indexOf('--model') + 1]).toBe('sonnet')
    expect(settingsOf(args)).toEqual({})
    expect(h.svc.chatOf(id)?.messages.some((m) => m.role === 'system' && m.text.includes('已回退到默认模型 sonnet'))).toBe(true)
  })

  it('默认 Profile 是尚未确认网络的智能 Profile：不用占位配置启动；确认后下一条消息拉起，等待期间的消息不丢（TK-20）', async () => {
    let cfg: SetupRuntimeConfig = { awaitingNetwork: 'sm' }
    const h = harness({ runtime: () => cfg })
    const { id } = await h.svc.start(1, '/repo/demo')
    expect(h.spawns).toEqual([])
    expect(h.procs).toEqual([])
    expect(h.svc.chatOf(id)?.messages.some((m) => m.role === 'system' && m.text.includes('等待网络确认后启动'))).toBe(true)
    // 等待期间用户发的消息排队，不丢
    h.svc.send(1, id, '先用默认设置吧')
    expect(h.spawns).toEqual([])
    cfg = { model: 'glm-5.3', settings: '{"env":{}}' }
    h.svc.send(1, id, '好了吗')
    expect(h.spawns).toHaveLength(1)
    const args = h.spawns[0].args
    expect(args[args.indexOf('--model') + 1]).toBe('glm-5.3')
    expect(args).toContain('--settings')
    expect(h.procs[0].sent()).toEqual([SETUP_INITIAL_PROMPT, '先用默认设置吧', '好了吗'])
  })
})

describe('创建对话留档（TK-520）', () => {
  const toolTurn = (msgId: string, toolId: string, toolName: string, text: string): unknown[] => [
    { type: 'stream_event', event: { type: 'message_start', message: { id: msgId } } },
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: toolId, name: toolName } } },
    { type: 'assistant', message: { id: msgId, content: [{ type: 'tool_use', id: toolId, name: toolName, input: { secret: 'S3CR3T' } }, { type: 'text', text }] } },
    { type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'sess-1' }
  ]

  it('导出只含可见文本（不含开场指令）与工具名摘要（不含参数）；流式与整条各报一次的工具只记一次；带时间戳', async () => {
    let t = 1_000
    const h = harness({ now: () => t })
    const { id } = await h.svc.start(1, '/repo/demo')
    t = 2_000
    h.procs[0].emit(...reply('m1', '这是一个演示仓库。'))
    t = 3_000
    h.svc.send(1, id, '主工作分支用 main')
    t = 4_000
    h.procs[0].emit(...toolTurn('m2', 'tu1', 'mcp__flagship__setup_settings', '已更新预览。'))
    const log = h.svc.exportChatLog(1, id, 'demo', 5_000)
    expect(log).toEqual({
      slug: 'demo',
      createdAt: 5_000,
      messages: [
        { role: 'assistant', text: '这是一个演示仓库。', at: 2_000 },
        { role: 'user', text: '主工作分支用 main', at: 3_000 },
        { role: 'assistant', text: '已更新预览。', at: 4_000 },
        { role: 'tool', text: 'setup_settings', at: 4_000 }
      ]
    })
    expect(JSON.stringify(log)).not.toContain('S3CR3T')
    expect(JSON.stringify(log)).not.toContain(SETUP_INITIAL_PROMPT)
  })

  it('会话已结束或不属于该窗口：不导出', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
    expect(h.svc.exportChatLog(2, id, 'demo', 1)).toBeUndefined()
    h.svc.stop(1, id)
    expect(h.svc.exportChatLog(1, id, 'demo', 1)).toBeUndefined()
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
    // 没有 Bash：claude 会直接执行 `git show`、`cat` 这类只读命令，放行名单拦不住（TK-740）
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep')
    expect(args[args.indexOf('--allowedTools') + 1]).not.toContain('Bash')
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none')
    expect(args[args.indexOf('--disallowedTools') + 1].split(',')).toEqual(SETUP_DENIED_TOOLS)
    expect(args).toContain('--strict-mcp-config')
    expect(args).not.toContain('--resume')
    const noModel = setupAssistantArgs({ name: 'n', mcpConfigPath: '/m.json', promptFile: '/p.md', resume: 'sess-1' })
    expect(noModel).not.toContain('--model')
    expect(noModel.slice(-2)).toEqual(['--resume', 'sess-1'])
  })

  it('不加载个人与仓库设置（仓库里的放行规则、hooks 不生效）；禁读规则和 Provider 设置合成一份，续接时一致（TK-734）', () => {
    const settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://demo.example' }, permissions: { deny: ['WebFetch'] } })
    for (const resume of [undefined, 'sess-1']) {
      const args = setupAssistantArgs({ name: 'n', settings, mcpConfigPath: '/m.json', promptFile: '/p.md', ...(resume ? { resume } : {}) })
      expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
      expect(args.filter((a) => a === '--settings')).toHaveLength(1)
      const merged = JSON.parse(args[args.indexOf('--settings') + 1]) as { env: object; permissions: { deny: string[] } }
      expect(merged.env).toEqual({ ANTHROPIC_BASE_URL: 'https://demo.example' })
      expect(merged.permissions.deny).toEqual(expect.arrayContaining(['WebFetch', 'Read(**/.env*)', 'Read(**/secrets.json)']))
    }
  })

  it('CLAUDE.md 不再自动加载：开场指令让助手自己读', () => {
    expect(SETUP_INITIAL_PROMPT).toContain('CLAUDE.md')
    expect(handoffText('/a', '/b', '', { settings: {} } as SetupDraft, [])).toContain('CLAUDE.md')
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

describe('全部设置与换仓库目录（TK-481）', () => {
  const okRepo = async (): Promise<{ errors: string[]; warnings: string[] }> => ({ errors: [], warnings: [] })

  it('设置：全部字段可部分更新，空串 / null 恢复默认；全局校验失败时草案不变', async () => {
    const h = harness({ checkSettings: (p) => (p.modelProfile === 'nope' ? '模型 Profile「nope」不存在' : null) })
    const { id } = await h.svc.start(1, '/repo/demo')
    const d = await h.svc.apply(1, id, {
      op: 'settings',
      patch: { releaseBranch: 'release', worktreeRoot: '/wt/x', worktreeSetup: ' ./boot.sh ', modelProfile: 'p1', icon: { name: 'Rocket', color: '#3b6fd8' }, mergeChecks: { commands: [' yarn test '] } }
    })
    expect(d.settings).toMatchObject({ releaseBranch: 'release', worktreeRoot: '/wt/x', worktreeSetup: './boot.sh', modelProfile: 'p1', mergeChecks: { commands: ['yarn test'] } })
    await expect(h.svc.apply(1, id, { op: 'settings', patch: { modelProfile: 'nope', goal: '不该写入' } })).rejects.toThrow(/nope/)
    expect(h.svc.get(1, id).settings.goal).toBe('')
    const cleared = await h.svc.apply(1, id, { op: 'settings', patch: { releaseBranch: '', worktreeRoot: '', icon: null, mergeChecks: null } })
    expect(cleared.settings).not.toHaveProperty('releaseBranch')
    expect(cleared.settings).not.toHaveProperty('icon')
    expect(cleared.settings).not.toHaveProperty('mergeChecks')
    expect(cleared.settings).not.toHaveProperty('worktreeRoot')
  })

  it('换仓库成功：旧进程结束、新进程 cwd 正确且不带 --resume、会话名不变、聊天有切换提示、交接消息含草案与用户要求、名称跟随新目录名', async () => {
    const started: [string, string][] = []
    const checked: string[] = []
    const h = harness({
      checkRepo: async (p) => {
        checked.push(p)
        return { errors: [], warnings: ['该仓库已被项目 Demo 使用'] }
      },
      onStarted: (n, r) => void started.push([n, r])
    })
    const { id, sessionName } = await h.svc.start(1, '/repo/demo')
    h.procs[0].emit(...reply('m1', '好的', 'sess-old'))
    await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop', goal: '目标 A' } })
    await h.svc.apply(1, id, { op: 'task', title: '骨架', body: '' })
    h.svc.send(1, id, '换到 /repo/other 吧')
    const d = await h.svc.resolveMcp(id, 'tok')?.apply({ op: 'settings', patch: { repoPath: '/repo/other' } })
    expect(checked).toEqual(['/repo/other'])
    expect(h.procs[0].kills).toEqual(['SIGTERM'])
    expect(h.spawns).toHaveLength(2)
    expect(h.spawns[1].cwd).toBe('/repo/other')
    const args = h.spawns[1].args
    expect(args).not.toContain('--resume')
    expect(args[args.indexOf('-n') + 1]).toBe(sessionName)
    expect(started).toEqual([[sessionName, '/repo/demo'], [sessionName, '/repo/other']])
    expect(d?.settings).toMatchObject({ repoPath: '/repo/other', name: 'other', mainBranch: 'develop', goal: '目标 A' })
    expect(d?.tasks).toHaveLength(1)
    const chat = h.svc.chatOf(id)
    expect(chat?.messages.at(-1)).toMatchObject({ role: 'system', text: expect.stringContaining('已切换到仓库 /repo/other') })
    expect(chat?.busy).toBe(true) // 新进程在处理交接消息
    const handoff = h.procs[1].sent()
    expect(handoff).toHaveLength(1)
    expect(handoff[0]).toContain('/repo/demo')
    expect(handoff[0]).toContain('/repo/other')
    expect(handoff[0]).toContain('用户刚才说：换到 /repo/other 吧')
    expect(handoff[0]).toContain('已被项目 Demo 使用')
    expect(handoff[0]).toContain('"goal": "目标 A"')
    expect(handoff[0]).toContain('骨架')
    expect(handoff[0]).toContain('主工作分支「develop」')
    // 之后的消息发给新进程；新进程退出后续上的是新会话
    h.svc.send(1, id, '继续')
    expect(h.procs[1].sent().at(-1)).toBe('继续')
  })

  it('换仓库：用户改过的名称保留，旧自动值的标识清掉重新生成；预览区改路径用同一路径（来源写进交接）', async () => {
    const h = harness({ checkRepo: okRepo })
    const { id } = await h.svc.start(1, '/repo/demo')
    await h.svc.apply(1, id, { op: 'settings', patch: { name: '我的项目', slug: 'my-proj' } })
    const kept = await h.svc.apply(1, id, { op: 'settings', patch: { repoPath: '/repo/second' } })
    expect(kept.settings).toMatchObject({ name: '我的项目', slug: 'my-proj', repoPath: '/repo/second' })
    expect(h.procs[1].sent()[0]).toContain('用户在预览区直接把仓库目录改成了新路径')
    // 名称、标识都还是旧仓库的自动值：一起跟着新目录名走
    const h2 = harness({ checkRepo: okRepo })
    const b = await h2.svc.start(1, '/repo/demo')
    await h2.svc.apply(1, b.id, { op: 'settings', patch: { slug: 'demo' } })
    const followed = await h2.svc.apply(1, b.id, { op: 'settings', patch: { repoPath: '/repo/third' } })
    expect(followed.settings).toMatchObject({ name: 'third', repoPath: '/repo/third' })
    expect(followed.settings).not.toHaveProperty('slug')
  })

  it('换仓库：校验不通过不切换（旧进程不动、草案与同一次的其他字段都不变）；格式不合法也不切换', async () => {
    const h = harness({ checkRepo: async (p) => ({ errors: [`${p} 的 .git 是文件，说明它是 git worktree`], warnings: [] }) })
    const { id } = await h.svc.start(1, '/repo/demo')
    await expect(h.svc.apply(1, id, { op: 'settings', patch: { repoPath: '/repo/wt', goal: '不该写入' } })).rejects.toThrow(/不能切换到 \/repo\/wt.*worktree/)
    expect(h.spawns).toHaveLength(1)
    expect(h.procs[0].kills).toEqual([])
    expect(h.svc.get(1, id).settings).toEqual({ name: 'demo', mainBranch: '', goal: '', repoPath: '/repo/demo' })
    expect(h.svc.chatOf(id)?.messages.some((m) => m.role === 'system')).toBe(false)
    const h2 = harness({ checkRepo: okRepo })
    const b = await h2.svc.start(1, '/repo/demo')
    await expect(h2.svc.apply(1, b.id, { op: 'settings', patch: { repoPath: '/repo/x', slug: 'Bad Slug' } })).rejects.toThrow(/标识/)
    await expect(h2.svc.apply(1, b.id, { op: 'settings', patch: { repoPath: 'relative/path' } })).rejects.toThrow(/绝对路径/)
    await expect(h2.svc.apply(1, b.id, { op: 'settings', patch: { repoPath: '  ' } })).rejects.toThrow(/不能为空/)
    expect(h2.spawns).toHaveLength(1)
    // 与当前相同的路径：什么都不做
    await h2.svc.apply(1, b.id, { op: 'settings', patch: { repoPath: '/repo/demo' } })
    expect(h2.spawns).toHaveLength(1)
  })
})

describe('仓库信任（TK-490）', () => {
  const trustHarness = (initial: boolean) => {
    const state = { trusted: initial }
    const pushes: [number, string, { trusted: boolean; detail?: string }][] = []
    const checked: string[] = []
    const h = harness({
      checkTrust: async (repo) => {
        checked.push(repo)
        return state.trusted ? { trusted: true } : { trusted: false, detail: '仓库尚未被 Claude Code 信任' }
      },
      onTrust: (w, id, st) => void pushes.push([w, id, st])
    })
    return { h, state, pushes, checked }
  }

  it('checkTrust：按当前仓库检查并推送给界面；换仓库后按新仓库再检查；信任完成后重新检查变为已信任', async () => {
    const { h, state, pushes, checked } = trustHarness(false)
    const { id } = await h.svc.start(1, '/repo/demo')
    expect(await h.svc.checkTrust(1, id)).toEqual({ trusted: false, detail: '仓库尚未被 Claude Code 信任' })
    expect(checked).toEqual(['/repo/demo'])
    await h.svc.apply(1, id, { op: 'settings', patch: { repoPath: '/repo/other' } }) // 未信任的仓库也允许切换（助手只读，只是不能创建）
    expect(await h.svc.checkTrust(1, id)).toMatchObject({ trusted: false })
    expect(checked).toEqual(['/repo/demo', '/repo/other'])
    state.trusted = true
    expect(await h.svc.checkTrust(1, id)).toEqual({ trusted: true })
    expect(pushes.map((p) => p[2].trusted)).toEqual([false, false, true])
  })

  it('未信任时创建（按钮与 setup_create 都一样）被拦下：返回明确错误、不调用创建、推送给界面显示卡片', async () => {
    const { h, state, pushes } = trustHarness(false)
    const { id } = await h.svc.start(1, '/repo/demo')
    const ctx = h.svc.resolveMcp(id, 'tok')
    const viaTool = await ctx?.create({})
    expect(viaTool).toMatchObject({ ok: false, code: NOT_TRUSTED_CODE })
    expect(viaTool && !viaTool.ok && viaTool.message).toContain('等待用户在界面上确认信任')
    expect(await h.svc.create(1, id)).toMatchObject({ ok: false, code: NOT_TRUSTED_CODE })
    expect(h.creates).toEqual([])
    expect(pushes.filter((p) => !p[2].trusted)).toHaveLength(2)
    // 信任后同一路径可以创建
    state.trusted = true
    expect(await h.svc.create(1, id)).toEqual({ ok: true })
    expect(h.creates).toHaveLength(1)
  })

  it('创建过程中才发现未信任（检查时还信任、创建时失败）同样转成明确错误并推送', async () => {
    const { h, pushes } = trustHarness(true)
    const { id } = await h.svc.start(1, '/repo/demo')
    h.setCreateResult({ ok: false, message: '仓库 /repo/demo 尚未被 Claude Code 信任：请在 /repo/demo 运行一次 `claude`' })
    expect(await h.svc.create(1, id)).toMatchObject({ ok: false, code: NOT_TRUSTED_CODE })
    expect(pushes.at(-1)?.[2].trusted).toBe(false)
  })

  it('没有信任检查依赖（缺省）时按已信任处理，创建照常', async () => {
    const h = harness()
    const { id } = await h.svc.start(1, '/repo/demo')
    expect(await h.svc.checkTrust(1, id)).toEqual({ trusted: true })
    expect(await h.svc.create(1, id)).toEqual({ ok: true })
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
      expect(tools).toEqual(['git_blame', 'git_branches', 'git_diff', 'git_log', 'git_show', 'setup_create', 'setup_discussion', 'setup_get', 'setup_remove', 'setup_requirement', 'setup_settings', 'setup_task'])
      const call = async (name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
      expect((await call('setup_settings', { mainBranch: 'develop', goal: '演示' })).content[0].text).toContain('主工作分支：develop')
      await call('setup_requirement', { text: '# 需求' })
      await call('setup_discussion', { title: '选型', body: 'x' })
      const t = await call('setup_task', { title: '骨架', body: 'y', priority: 'P0', level: 4 })
      expect(t.content[0].text).toContain('t1「骨架」P0 L4')
      expect((await call('setup_task', { title: 'z', body: '', level: 7 })).isError).toBe(true)
      // 全部设置（TK-481）：成功后摘要带出；格式不合法返回错误且不改草案
      const all = await call('setup_settings', { releaseBranch: 'release', worktreeRoot: '/wt/demo', worktreeSetup: './boot.sh', modelProfile: '', slug: 'demo-x', icon: { name: 'Rocket', color: '#3b6fd8' }, mergeChecks: { commands: ['yarn lint'] }, mergeChecksSummary: '合并前跑 lint。' })
      expect(all.isError).toBeFalsy()
      expect(all.content[0].text).toMatch(/发布分支：release[\s\S]*worktree 根目录：\/wt\/demo[\s\S]*合并检查：默认档 1 条命令/)
      expect(h.svc.get(1, id).settings).toMatchObject({ releaseBranch: 'release', worktreeRoot: '/wt/demo', worktreeSetup: './boot.sh', slug: 'demo-x', mergeChecks: { commands: ['yarn lint'] } })
      const bad = await call('setup_settings', { slug: 'Bad Slug' })
      expect(bad.isError).toBe(true)
      expect(bad.content[0].text).toContain('标识')
      expect((await call('setup_settings', { mergeChecks: { commands: ['yarn test'] } })).content[0].text).toContain('mergeChecksSummary')
      expect(h.svc.get(1, id).settings.mergeChecksSummary).toBe('合并前跑 lint。')
      expect((await call('setup_settings', { mergeChecks: { commands: [] }, mergeChecksSummary: 'x' })).isError).toBe(true)
      expect((await call('setup_settings', { releaseBranch: '', mergeChecks: null })).isError).toBeFalsy()
      expect(h.svc.get(1, id).settings.releaseBranch).toBeUndefined()
      expect(h.svc.get(1, id).settings.mergeChecks).toBeUndefined()
      expect((await call('setup_get', {})).content[0].text).toContain('"requirement": "# 需求"')
      await call('setup_remove', { key: 'd1' })
      expect(h.svc.get(1, id).discussions).toEqual([])
      expect(h.drafts.length).toBe(7)

      // setup_create：校验失败 / 分支不存在时返回错误与下一步提示，助手保留
      h.setCreateResult({ ok: false, message: '项目 demo 已存在' })
      const failed = await call('setup_create', {})
      expect(failed.isError).toBe(true)
      expect(failed.content[0].text).toContain('创建失败：项目 demo 已存在')
      h.setCreateResult({ ok: false, code: 'BRANCH_MISSING', branch: 'develop', message: 'x' })
      const missing = await call('setup_create', {})
      expect(missing.content[0].text).toMatch(/develop 不存在.*createMainBranchFrom/)
      // 带候选分支与建议基线（TK-519）：助手问用户时列出可选分支，不再默认 main
      h.setCreateResult({ ok: false, code: 'BRANCH_MISSING', branch: 'develop', message: 'x', baseBranches: ['master', 'trunk'], suggestedBase: 'master' })
      const withBases = await call('setup_create', {})
      expect(withBases.content[0].text).toContain('master、trunk，建议从 master 创建')
      expect(withBases.content[0].text).not.toContain('从 main')
      // 创建时发现仓库未信任（TK-490）：明确说明等待用户确认、不要自行重试
      h.setCreateResult({ ok: false, message: '仓库 /repo/demo 尚未被 Claude Code 信任' })
      const untrusted = await call('setup_create', {})
      expect(untrusted.isError).toBe(true)
      expect(untrusted.content[0].text).toMatch(/等待用户在界面上确认信任[\s\S]*去信任[\s\S]*不要自行重试/)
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

  it('来自仓库项目设置文件的设置（TK-23）：setup_settings 可以改、可以恢复默认；不合法返回设置文件的校验原因；摘要标「来自仓库文件」并提醒不要改动', async () => {
    const file = parseProjectSettings(
      JSON.stringify({
        version: 1,
        savedAt: '2026-12-10T10:02:00.000Z',
        settings: { name: 'Repo Demo', goal: '来自文件的目标', modelProfile: 'Fast', artifactDir: 'docs', extraPrompts: { common: '全局提示' }, sessions: [{ role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'p' }] }
      })
    )
    const h = harness({ readRepoSettings: async () => ({ status: 'found', path: '.flagship/settings-develop.json', file }) })
    const { id } = await h.svc.start(1, '/repo/demo')
    const port = await freePort()
    const server = await startMcpServer({ port, resolve: () => undefined, resolveSetup: (s, t) => h.svc.resolveMcp(s, t) })
    const c = new Client({ name: 't', version: '1' })
    const call = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> => {
      const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
      return { isError: r.isError, text: r.content[0].text }
    }
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/${SETUP_MCP_PROJECT}/${id}`), { requestInit: { headers: { Authorization: 'Bearer tok' } } }))
      const first = await call('setup_settings', { mainBranch: 'develop' })
      // 主工作分支一确认，工具返回的就是预填后的摘要
      expect(first.text).toContain('项目名称：Repo Demo（来自仓库文件）')
      expect(first.text).toContain('Artifact 目录：docs（来自仓库文件）')
      expect(first.text).toMatch(/除非用户要求，否则不要改动/)
      // 用户要求改：照常可改（附加提示词恢复默认、会话列表换成新的）
      const changed = await call('setup_settings', { extraPrompts: null, sessions: [{ role: 'worker-9', model: 'opus', cwd: 'worktree', modelProvider: 'p', tier: 'H' }] })
      expect(changed.isError).toBeFalsy()
      expect(h.svc.get(1, id).settings).toMatchObject({ name: 'Repo Demo', sessions: [{ role: 'worker-9', tier: 'H' }] })
      expect(h.svc.get(1, id).settings).not.toHaveProperty('extraPrompts')
      expect(changed.text).toContain('附加提示词：（无）\n')
      expect(changed.text).toContain('会话：worker-9（H） · opus · p · worktree')
      expect(repoFileFields(h.svc.get(1, id))).toEqual(['name', 'goal', 'artifactDir', 'modelProfile'])
      // 不合法：返回设置文件的校验原因，草案不变
      const bad = await call('setup_settings', { sessions: [{ role: 'x', model: 'sonnet', cwd: 'repo' }] })
      expect(bad.isError).toBe(true)
      expect(bad.text).toContain('modelProvider')
      expect(h.svc.get(1, id).settings.sessions![0].role).toBe('worker-9')
      expect((await call('setup_settings', { artifactDir: '/abs' })).isError).toBe(true)
      expect(h.svc.get(1, id).settings.artifactDir).toBe('docs')
      expect((await call('setup_settings', { themeColor: '#112233', autoHibernate: { idleMin: 30 } })).isError).toBeFalsy()
      expect(h.svc.get(1, id).settings).toMatchObject({ themeColor: '#112233', autoHibernate: { idleMin: 30 } })
    } finally {
      await c.close()
      await server.close()
    }
  })
})

describe('仓库项目设置文件预填草案（TK-23）', () => {
  const savedAt = '2026-12-10T10:02:00.000Z'
  const fileOf = (name: string): Extract<RepoSettingsReadView, { status: 'found' }> => ({
    status: 'found',
    path: '.flagship/settings-develop.json',
    file: parseProjectSettings(
      JSON.stringify({ version: 1, savedAt, settings: { name, goal: '来自文件的目标', releaseBranch: 'release', worktreeSetup: { command: './boot.sh' }, mergeChecks: { commands: ['yarn lint'] }, sessions: [{ role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'p' }] } })
    )
  })
  type Read = NonNullable<SetupAssistantDeps['readRepoSettings']>
  /** 按「仓库目录 + 主工作分支」查表的读取桩，并记录每次读取 */
  const repoFiles = (table: Record<string, RepoSettingsReadView>): { read: Read; asked: string[] } => {
    const asked: string[] = []
    return {
      asked,
      read: async (repo, branch) => {
        asked.push(`${repo} ${branch}`)
        return table[`${repo} ${branch}`] ?? { status: 'missing', path: `.flagship/settings-${branch}.json` }
      }
    }
  }
  const okRepo = async (): Promise<{ errors: string[]; warnings: string[] }> => ({ errors: [], warnings: [] })

  it('主工作分支没确认时不读；确认后读文件并把可移植设置作为草案初始值；之后改别的设置不重复读', async () => {
    const rf = repoFiles({ '/repo/demo develop': fileOf('Repo Demo') })
    const h = harness({ readRepoSettings: rf.read })
    const { id } = await h.svc.start(1, '/repo/demo')
    expect(rf.asked).toEqual([])
    await h.svc.apply(1, id, { op: 'settings', patch: { name: 'Chat Demo', mainBranch: 'develop', goal: '助手起草的目标' } })
    expect(rf.asked).toEqual(['/repo/demo develop'])
    const d = h.svc.get(1, id)
    expect(d.settings).toEqual({ name: 'Repo Demo', mainBranch: 'develop', goal: '来自文件的目标', repoPath: '/repo/demo', releaseBranch: 'release', worktreeSetup: './boot.sh', mergeChecks: { commands: ['yarn lint'] }, sessions: [{ role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'p' }] })
    expect(d.repoFile).toMatchObject({ path: '.flagship/settings-develop.json', savedAt, skipped: [] })
    expect(d.rev).toBe(2) // 设置 +1，预填 +1
    await h.svc.apply(1, id, { op: 'settings', patch: { worktreeRoot: '/wt/x' } })
    expect(rf.asked).toHaveLength(1)
    expect(h.svc.get(1, id).settings.name).toBe('Repo Demo')
  })

  it('助手经 MCP 确认主工作分支：预填后的草案推送给界面；用户在预览里改过的字段不再算「来自仓库文件」', async () => {
    const rf = repoFiles({ '/repo/demo develop': fileOf('Repo Demo') })
    const h = harness({ readRepoSettings: rf.read })
    const { id } = await h.svc.start(1, '/repo/demo')
    const ctx = h.svc.resolveMcp(id, 'tok')
    expect(ctx).toBeDefined()
    await ctx!.apply({ op: 'settings', patch: { mainBranch: 'develop' } })
    expect(h.drafts.map(([, , d]) => d.settings.name)).toEqual(['Repo Demo'])
    expect(repoFileFields(h.svc.get(1, id))).toEqual(['name', 'goal', 'releaseBranch', 'worktreeSetup', 'mergeChecks', 'sessions'])
    await h.svc.apply(1, id, { op: 'settings', patch: { name: '我的名字', worktreeSetup: './mine.sh' } })
    expect(repoFileFields(h.svc.get(1, id))).toEqual(['goal', 'releaseBranch', 'mergeChecks', 'sessions'])
  })

  it('换了主工作分支后没有文件：恢复成预填前的值、repoFile 清除；换回来重新预填', async () => {
    const rf = repoFiles({ '/repo/demo develop': fileOf('Repo Demo') })
    const h = harness({ readRepoSettings: rf.read })
    const { id } = await h.svc.start(1, '/repo/demo')
    await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop', goal: '助手起草的目标', worktreeRoot: '/wt/x' } })
    const back = await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'main' } })
    // 预填前：名称是仓库目录名、目标是助手刚起草的；worktree 目录不是文件里的，保留
    expect(back.settings).toEqual({ name: 'demo', mainBranch: 'main', goal: '助手起草的目标', repoPath: '/repo/demo', worktreeRoot: '/wt/x' })
    expect(back).not.toHaveProperty('repoFile')
    expect(h.chat.filter((e) => e.t === 'notice')).toHaveLength(0)
    const again = await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop' } })
    expect(again.settings).toMatchObject({ name: 'Repo Demo', goal: '来自文件的目标', releaseBranch: 'release' })
    expect(rf.asked).toEqual(['/repo/demo develop', '/repo/demo main', '/repo/demo develop'])
  })

  it('文件不合法 / 读不了：不预填、草案不变，聊天里给一条系统提示（提到用户可以继续创建）；没有文件不给提示', async () => {
    const h = harness({ readRepoSettings: repoFiles({ '/repo/demo develop': { status: 'invalid', path: '.flagship/settings-develop.json', error: '设置文件不合法：不支持的设置文件版本：2（当前支持 1）' } }).read })
    const { id } = await h.svc.start(1, '/repo/demo')
    const d = await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop', goal: 'x' } })
    expect(d.settings).toMatchObject({ name: 'demo', goal: 'x' })
    expect(d).not.toHaveProperty('repoFile')
    expect(h.svc.chatOf(id)?.messages.at(-1)).toMatchObject({ role: 'system', text: '仓库的 .flagship/settings-develop.json 无法读取（不支持的设置文件版本：2（当前支持 1）），没有用它预填项目设置；不影响创建项目。' })
    expect(draftBlockReason(h.svc.get(1, id))).toBeNull()
    const h2 = harness({ readRepoSettings: async () => { throw new Error('boom') } })
    const b = await h2.svc.start(1, '/repo/demo')
    await h2.svc.apply(1, b.id, { op: 'settings', patch: { mainBranch: 'develop' } })
    expect(h2.svc.chatOf(b.id)?.messages.at(-1)).toMatchObject({ role: 'system', text: expect.stringContaining('boom') })
    const h3 = harness()
    const c = await h3.svc.start(1, '/repo/demo')
    await h3.svc.apply(1, c.id, { op: 'settings', patch: { mainBranch: 'develop' } })
    expect(h3.chat.filter((e) => e.t === 'notice')).toHaveLength(0)
  })

  it('文件引用的模型 Profile 本机没有：不采用，摘要与草案里说明', async () => {
    const gone = fileOf('Repo Demo')
    gone.file.settings.modelProfile = 'Gone'
    const h = harness({ readRepoSettings: async () => ({ ...gone, unknownProfile: 'Gone' }) })
    const { id } = await h.svc.start(1, '/repo/demo')
    await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop', modelProfile: 'Mine' } })
    const d = h.svc.get(1, id)
    expect(d.settings.modelProfile).toBe('Mine')
    expect(d.repoFile?.skipped).toEqual(['模型 Profile「Gone」本机没有，未采用'])
    expect(draftSummary(d)).toMatch(/没有采用的：模型 Profile「Gone」本机没有，未采用。$/)
  })

  it('换仓库后重新判断：新仓库有文件就按它预填，交接消息里说明；新仓库没有文件就恢复成预填前的值（名称跟着新目录名）', async () => {
    const rf = repoFiles({ '/repo/demo develop': fileOf('Demo Repo'), '/repo/other develop': { ...fileOf('Other Repo'), path: '.flagship/settings-develop.json' } })
    const h = harness({ readRepoSettings: rf.read, checkRepo: okRepo })
    const { id } = await h.svc.start(1, '/repo/demo')
    await h.svc.apply(1, id, { op: 'settings', patch: { mainBranch: 'develop', goal: 'g' } })
    expect(h.svc.get(1, id).settings.name).toBe('Demo Repo')
    const toOther = await h.svc.apply(1, id, { op: 'settings', patch: { repoPath: '/repo/other' } })
    expect(toOther.settings).toMatchObject({ repoPath: '/repo/other', name: 'Other Repo', goal: '来自文件的目标' })
    expect(toOther.repoFile?.path).toBe('.flagship/settings-develop.json')
    expect(h.procs[1].sent()[0]).toContain('预览里标着「来自仓库文件」的项目设置读自新仓库的 .flagship/settings-develop.json')
    // 换到没有文件的仓库：恢复预填前（预填前的名称是自动值，跟着新目录名走；目标仍是助手起草的）
    const toPlain = await h.svc.apply(1, id, { op: 'settings', patch: { repoPath: '/repo/third' } })
    expect(toPlain.settings).toMatchObject({ repoPath: '/repo/third', name: 'third', goal: 'g' })
    expect(toPlain).not.toHaveProperty('repoFile')
    expect(h.procs[2].sent()[0]).not.toContain('来自仓库文件')
    expect(rf.asked).toEqual(['/repo/demo develop', '/repo/other develop', '/repo/third develop'])
  })
})
