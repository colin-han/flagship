import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { RESEARCH_ACTOR } from '../../../src/shared/research'
import type { FlagshipEvent } from '../../../src/shared/types'
import { transcriptHasInput } from '../../../src/main/project/directInput'
import { PARKED_SEPARATOR, SessionInjector } from '../../../src/main/project/taskReview'
import type { AppData } from '../../../src/main/research/appData'
import { reportIdOfKey, reportKey, transcriptHasReport } from '../../../src/main/research/report'
import { ResearchService, researchSession, usageSince, type ResearchDeps } from '../../../src/main/research/researchService'
import type { ResearchRecord } from '../../../src/main/research/researchStore'
import type { ScriptResult } from '../../../src/main/research/sandbox'
import { OneShotError, type ClaudeRun, type RunClaudeOptions } from '../../../src/main/session/oneShotClaude'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { waitFor } from '../../helpers/waitFor'

const SHA = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const SECRET = 'synthetic-secret-value'

/** 一次假的 claude 运行：测试决定什么时候、以什么结果结束。 */
interface Call {
  args: string[]
  input: string
  o: RunClaudeOptions
  finish: (r: Partial<ClaudeRun>) => void
  fail: (e: Error) => void
}
const answer = (over: { answer?: string; needs?: string; uncertain?: string; session?: string } = {}): Partial<ClaudeRun> => ({
  code: 0,
  stdout: JSON.stringify({
    result: `<answer>${over.answer ?? '完整回答'}</answer>\n<summary>摘要一句</summary>\n<evidence>\`src/a.ts:12\`</evidence>\n<uncertain>${over.uncertain ?? '无'}</uncertain>\n<needs_lead>${over.needs ?? ''}</needs_lead>`,
    session_id: over.session ?? 'sess-1',
    modelUsage: { 'claude-x': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }
  })
})

let dir: string
let code: string
let events: EventLog
let board: BoardStore
let calls: Call[]
let written: string[]
let transcript: string
let injector: SessionInjector
let ready: boolean
let enabled: boolean
let transcripts: Set<string>
let logs: string[]
let service: ResearchService

const makeInjector = (): SessionInjector =>
  new SessionInjector({
    sessionName: 'demo-architect',
    getStatus: () => 'busy',
    isReady: () => ready,
    write: (_n, t) => {
      written.push(t)
      transcript += `${JSON.stringify({ content: t.replaceAll('\u001b[200~', '').replaceAll('\u001b[201~', '').trim() })}\n`
    },
    onParkedDelivered: (k) => void service.leadDelivered(reportIdOfKey(k) as string).catch(() => undefined),
    onDelivered: (k) => (reportIdOfKey(k) ? service.leadDelivered(reportIdOfKey(k) as string) : undefined)
  } as ConstructorParameters<typeof SessionInjector>[0])

const make = (over: Partial<ResearchDeps> = {}): ResearchService =>
  new ResearchService({
    dir,
    project: 'demo',
    board,
    events,
    enabled: () => enabled,
    codeDir: async () => code,
    mainBranch: () => 'main',
    data: () => ({ export: async () => 'timeline.jsonl：3 行' }) as unknown as AppData,
    binary: () => 'claude',
    baseEnv: () => ({ PATH: '/usr/bin', ANTHROPIC_API_KEY: SECRET }),
    sessionEnv: () => ({}),
    runtime: () => ({ model: 'model-m', profile: { name: 'claude-official', set: {}, clear: ['ANTHROPIC_API_KEY'] } }) as unknown as ReturnType<ResearchDeps['runtime']>,
    mcpPort: 4000,
    secrets: () => [SECRET],
    hasTranscript: async (_c, id) => transcripts.has(id),
    lead: {
      deliver: (id, text, urgent) => (urgent ? void injector.enqueueOnce(reportKey(id), text, { immediate: true, managed: true }) : injector.park(reportKey(id), text)),
      has: async (id) => transcriptHasReport(transcript, id)
    },
    usageFile: join(dir, 'research-usage.jsonl'),
    onChange: () => undefined,
    log: (m) => void logs.push(m),
    git: async (_c, args) => {
      if (args[0] === 'rev-parse') return /missing/.test(args.at(-1) ?? '') || args.at(-1)?.startsWith('refs/heads/') ? '' : `${SHA}\n`
      if (args[0] === 'rev-list') return `${SHA} ${BASE}\n`
      return ''
    },
    run: (_b, args, input, o) =>
      new Promise((resolve, reject) => {
        o.onSpawn?.(999_999_999)
        o.signal.addEventListener('abort', () => reject(new OneShotError('调研已取消', false)))
        calls.push({ args, input, o, finish: (r) => resolve({ stdout: '', code: 0, ...r }), fail: reject })
      }),
    ...over
  })

const ask = async (text: string, targetRef?: string): Promise<number> => (await events.append({ actor: 'user', kind: 'user_input', text, ...(targetRef ? { targetRef } : {}) })).seq
const rec = (id: string): Promise<ResearchRecord> => service.store.get(id)
const until = async (n: number): Promise<Call> => {
  await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(n))
  return calls[n - 1]
}
const settled = (id: string): Promise<void> => waitFor(async () => expect((await rec(id)).userSentAt).toBeDefined())
const fromAssistant = async (): Promise<FlagshipEvent[]> => (await events.list()).filter((e) => e.actor === RESEARCH_ACTOR)
const leftovers = async (): Promise<string[]> => (await readdir(tmpdir())).filter((n) => n.startsWith('flagship-research-'))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'research-'))
  code = join(dir, 'code')
  await mkdir(code)
  code = await realpath(code)
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
  ;[calls, written, transcript, ready, enabled, transcripts, logs] = [[], [], '', true, true, new Set(), []]
  injector = makeInjector()
  service = make()
  await service.activate()
})

describe('派出与送达', () => {
  it('立即返回编号；用户在主入口收到一份完整回答，Lead 的报告随下一条用户消息一起、排在前面，各只有一份', async () => {
    const seq = await ask('这个功能怎么实现的')
    expect(await service.start({ question: '功能怎么实现的', background: '看 src', inputSeq: seq })).toContain('已派出 R-1')
    const c = await until(1)
    expect((await service.view()).items).toEqual([{ id: 'R-1', question: '功能怎么实现的', status: 'running', startedAt: expect.any(Number) }])
    c.finish(answer({ uncertain: '没看到测试' }))
    await settled('R-1')
    const out = await fromAssistant()
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ kind: 'message_to_user', inputSeq: seq })
    expect(out[0].ack).toBeUndefined()
    for (const s of ['**调研 R-1**：功能怎么实现的', '完整回答', 'src/a.ts:12', '没看到测试']) expect(out[0].text).toContain(s)
    expect(written).toEqual([]) // 不单独叫醒
    expect((await rec('R-1')).leadSentAt).toBeUndefined()

    injector.enqueueOnce('input:9', '[input #9]\n用户消息：继续', { immediate: true })
    expect(written).toHaveLength(1)
    expect(written[0].indexOf('调研报告 R-1（完成）')).toBeLessThan(written[0].indexOf(`${PARKED_SEPARATOR}\n[input #9]\n`))
    expect(written[0]).toContain('摘要一句')
    expect(written[0]).not.toContain('完整回答\n')
    expect(transcriptHasInput(transcript, 9)).toBe(true)
    await waitFor(async () => expect((await rec('R-1')).leadSentAt).toBeDefined())
    injector.enqueueOnce('input:10', '[input #10]\n用户消息：再继续', { immediate: true })
    expect(written[1]).not.toContain('调研报告')
    expect(await readFile(join(dir, 'research-usage.jsonl'), 'utf8')).toContain('claude-x')
    expect(await leftovers()).toEqual([])
  })

  it('在讨论、任务里提的问题：回到原处，不改讨论状态；任务不能留言时发到主入口', async () => {
    const d = await board.createDiscussion({ title: '议题', body: 'b', createdBy: 'demo-architect', needsUser: true })
    const t = await board.createTask({ title: 't', body: 'b', priority: 'P1', createdBy: 'demo-architect', level: 3 } as Parameters<BoardStore['createTask']>[0])
    await service.start({ question: '讨论里的问题', inputSeq: await ask('q', d.id) })
    ;(await until(1)).finish(answer())
    await settled('R-1')
    const after = await board.getDiscussion(d.id)
    expect(after.status).toBe(d.status)
    expect(after.body).toContain('**调研 R-1**')
    await service.start({ question: '任务里的问题', inputSeq: await ask('q', t.id) })
    ;(await until(2)).finish(answer())
    await settled('R-2')
    expect((await board.getTask(t.id)).comments?.map((c) => c.author)).toEqual([RESEARCH_ACTOR])
    expect((await fromAssistant()).filter((e) => e.kind === 'message_to_user')).toEqual([])
    expect(await readFile(join(dir, 'research-usage.jsonl'), 'utf8')).toContain(`"ref":"${t.id}"`)
  })

  it('要 Lead 决定的、没查成的、没有用户消息的：立即送达 Lead；没查成时用户收到「已转」的先行答复', async () => {
    await service.start({ question: 'a', inputSeq: await ask('a') })
    ;(await until(1)).finish(answer({ needs: '要不要改默认值' }))
    await waitFor(() => expect(written.at(-1)).toContain('需要你处理：要不要改默认值'))
    const seq = await ask('b')
    await service.start({ question: 'b', inputSeq: seq })
    ;(await until(2)).finish({ code: 1, stdout: JSON.stringify({ is_error: true, result: `usage limit reached ${SECRET}` }) })
    await waitFor(() => expect(written.at(-1)).toContain('调研报告 R-2（没查成）'))
    expect(written.at(-1)).toContain('usage limit reached')
    expect(written.at(-1)).toContain(`inputSeq=${seq}`)
    expect(written.join()).not.toContain(SECRET)
    await settled('R-2')
    expect((await fromAssistant()).at(-1)).toMatchObject({ ack: true, inputSeq: seq })
    await service.start({ question: 'c' })
    ;(await until(3)).finish(answer())
    await waitFor(() => expect(written.at(-1)).toContain('调研报告 R-3（完成）'))
    expect(await fromAssistant()).toHaveLength(2)
  })

  it('同时最多 2 个，第 3 个排队，空出来就开始；关闭开关后不能再派', async () => {
    for (const q of ['a', 'b']) await service.start({ question: q })
    expect(await service.start({ question: 'c' })).toContain('先排队')
    await until(2)
    expect((await service.view()).items.map((i) => i.status)).toEqual(['running', 'running', 'queued'])
    expect(service.working).toBe(true)
    calls[0].finish(answer())
    expect((await until(3)).input).toContain('c')
    enabled = false
    await expect(service.start({ question: 'd' })).rejects.toThrow('没有打开')
    calls[1].finish(answer())
    calls[2].finish(answer())
    await waitFor(() => expect(service.working).toBe(false))
  })

  it('派出时就校验：编号、提交、接着的调研', async () => {
    await expect(service.start({ question: 'q', inputSeq: 999 })).rejects.toThrow('没有编号为 #999')
    await expect(service.start({ question: 'q', target: 'missing' })).rejects.toThrow('找不到提交或分支')
    await expect(service.start({ question: 'q', continueFrom: 'R-9' })).rejects.toThrow('没有调研 R-9')
    expect(await service.store.list()).toEqual([])
  })
})

describe('运行方式', () => {
  it('精简启动：只给读文件工具和 app 工具，不带用户设置、技能和 Bash；环境不带库外密钥；临时配置用完即删', async () => {
    await service.start({ question: 'q' })
    const c = await until(1)
    const arg = (n: string): string => c.args[c.args.indexOf(n) + 1]
    expect(arg('--tools')).toBe('Read,Grep,Glob')
    expect(arg('--allowedTools')).not.toMatch(/Bash|Edit|Write/)
    expect(arg('--setting-sources')).toBe('')
    expect(arg('--permission-mode')).toBe('default')
    for (const f of ['--strict-mcp-config', '--disable-slash-commands']) expect(c.args).toContain(f)
    for (const f of ['--add-dir', '--dangerously-skip-permissions']) expect(c.args).not.toContain(f)
    expect(arg('--settings')).toContain('Read(**/.env*)')
    expect(c.args.join(' ')).not.toContain(SECRET)
    expect(c.o).toMatchObject({ cwd: code, timeoutMs: expect.any(Number) })
    expect(c.o.timeoutMs).toBeLessThanOrEqual(600_000)
    expect(Object.values(c.o.env)).not.toContain(SECRET)
    const cfg = JSON.parse(await readFile(arg('--mcp-config'), 'utf8')) as { mcpServers: { flagship: { url: string; headers: { Authorization: string } } } }
    const token = cfg.mcpServers.flagship.headers.Authorization.replace('Bearer ', '')
    expect(cfg.mcpServers.flagship.url).toBe(`http://127.0.0.1:4000/mcp/demo/${researchSession('R-1')}`)
    expect(service.toolsFor(researchSession('R-1'), (e) => e === token)).toBeDefined()
    expect(service.toolsFor(researchSession('R-1'), (e) => e === 'other')).toBeUndefined()
    expect(service.toolsFor(researchSession('R-2'), (e) => e === token)).toBeUndefined()
    c.finish(answer())
    await waitFor(() => expect(service.working).toBe(false))
    expect(existsSync(arg('--mcp-config'))).toBe(false)
    expect(service.toolsFor(researchSession('R-1'), (e) => e === token)).toBeUndefined()
    expect((await rec('R-1')).commit).toBe(SHA)
  })

  it('脚本和输出留在记录里，密钥打码；没能运行的也记下原因', async () => {
    const results: Array<ScriptResult | Error> = [{ output: `42 ${SECRET}\n`, truncated: true, exitCode: 0, ms: 12 }, new Error('系统沙箱（sandbox-exec）不可用，没有运行脚本')]
    service = make({
      sandbox: async (_r, o) => {
        expect(o.readDirs[0]).toBe(code)
        const r = results.shift() as ScriptResult | Error
        if (r instanceof Error) throw r
        return r
      }
    })
    await service.activate()
    await service.start({ question: 'q' })
    const c = await until(1)
    const tools = service.toolsFor(researchSession('R-1'), () => true)
    const out = await tools?.runScript({ interpreter: 'python3', script: `print(1) # ${SECRET}` })
    expect(out).toContain('退出码 0\n42 ')
    expect(out).toContain('已截断')
    expect(out).not.toContain(SECRET)
    await expect(tools?.runScript({ interpreter: 'sh', script: 'x' })).rejects.toThrow('不可用')
    c.finish(answer({ answer: `结论 ${SECRET}` }))
    await waitFor(async () => expect((await rec('R-1')).status).toBe('done'))
    const r = await rec('R-1')
    expect(r.scripts.map((s) => [s.interpreter, s.exitCode, s.stopped])).toEqual([['python3', 0, undefined], ['sh', null, '系统沙箱（sandbox-exec）不可用，没有运行脚本']])
    expect(JSON.stringify(r)).not.toContain(SECRET)
  })

  it('输出没按格式写：整段当作回答，不丢', async () => {
    await service.start({ question: 'q', inputSeq: await ask('q') })
    ;(await until(1)).finish({ stdout: JSON.stringify({ result: '直接写了一段话' }) })
    await settled('R-1')
    expect((await fromAssistant())[0].text).toContain('直接写了一段话')
  })

  it('追问：会话还在就恢复；恢复不了带上之前的问答重新开始', async () => {
    await service.start({ question: '第一问' })
    ;(await until(1)).finish(answer({ answer: '第一答', session: 's1' }))
    await waitFor(async () => expect((await rec('R-1')).status).toBe('done'))
    transcripts.add('s1')
    await service.start({ question: '第二问', continueFrom: 'R-1' })
    const c2 = await until(2)
    expect(c2.args.slice(-3)).toEqual(['--resume', 's1', '--fork-session'])
    expect(c2.input).not.toContain('第一答')
    c2.finish({ code: 1, stdout: '' }) // 恢复失败，没有产生用量
    const c3 = await until(3)
    expect(c3.args).not.toContain('--resume')
    expect(c3.input).toContain('第一答')
    c3.finish(answer({ answer: '第二答', session: 's2' }))
    await waitFor(async () => expect((await rec('R-2')).status).toBe('done'))
    await service.start({ question: '第三问', continueFrom: 'R-2' }) // s2 的记录不在了
    const c4 = await until(4)
    expect(c4.args).not.toContain('--resume')
    expect(c4.input.indexOf('第一答')).toBeLessThan(c4.input.indexOf('第二答'))
    c4.finish(answer())
    await waitFor(() => expect(service.working).toBe(false))
  })
})

it('恢复的会话报累计用量：只记这一次多出来的', () => {
  const u = (i: number, o: number, model = 'm'): Parameters<typeof usageSince>[0][number] => ({ model, inputTokens: i, outputTokens: o, cacheReadTokens: i, cacheWriteTokens: o })
  expect(usageSince([u(10, 8), u(3, 3, 'n')], [u(6, 5)])).toEqual([u(4, 3), u(3, 3, 'n')])
  expect(usageSince([u(4, 3)], [u(6, 5)])).toEqual([u(4, 3)])
})

describe('取消、超时、重启', () => {
  it('用户取消：运行结束，用户那条消息有答复，Lead 随下一条消息知道；Lead 自己取消的不再通知', async () => {
    await service.start({ question: 'a', inputSeq: await ask('a') })
    const c = await until(1)
    await service.cancel('R-1', 'user')
    expect(c.o.signal.aborted).toBe(true)
    expect(await rec('R-1')).toMatchObject({ status: 'cancelled', cancelledBy: 'user' })
    expect((await fromAssistant()).at(-1)?.text).toContain('已按你的操作取消')
    injector.enqueueOnce('input:9', '[input #9]\nx', { immediate: true })
    expect(written[0]).toContain('调研报告 R-1（用户已取消）')
    await service.start({ question: 'b', inputSeq: await ask('b') })
    await until(2)
    await service.cancel('R-2', 'lead')
    injector.enqueueOnce('input:10', '[input #10]\nx', { immediate: true })
    expect(written[1]).not.toContain('R-2')
    expect(await fromAssistant()).toHaveLength(1)
    await expect(service.cancel('R-2', 'user')).rejects.toThrow('已经结束')
    expect(await leftovers()).toEqual([])
  })

  it('超时：Lead 收到原因', async () => {
    await service.start({ question: 'a', inputSeq: await ask('a') })
    ;(await until(1)).fail(new OneShotError('调研超时（超过 600 秒）', true))
    await waitFor(() => expect(written.at(-1)).toContain('调研超时'))
  })

  const restart = async (): Promise<void> => {
    service.stop()
    await service.stopped()
    injector = makeInjector()
    service = make()
    await service.restoreReports()
  }

  it('没送到的报告重启后仍排在用户的下一条消息前面；已写进会话但没记账的不再送；给用户的不重复', async () => {
    await service.start({ question: 'a', inputSeq: await ask('a') })
    ;(await until(1)).finish(answer())
    await settled('R-1')
    // 写完用户消息、还没记下就退出
    await service.store.update('R-1', (r) => void delete r.userSentAt)
    await restart()
    await settled('R-1')
    expect(await fromAssistant()).toHaveLength(1)
    injector.enqueueOnce('input:9', '[input #9]\nx', { immediate: true })
    expect(written[0]).toContain('调研报告 R-1')
    await waitFor(async () => expect((await rec('R-1')).leadSentAt).toBeDefined())
    // 写进会话、还没记下就退出
    await service.store.update('R-1', (r) => void delete r.leadSentAt)
    await restart()
    expect((await rec('R-1')).leadSentAt).toBeDefined()
    injector.enqueueOnce('input:10', '[input #10]\nx', { immediate: true })
    expect(written[1]).not.toContain('调研报告')
  })

  it('查的过程中退出：下次激活重跑一次；再中断算没查成；排队的接着排', async () => {
    for (const q of ['a', 'b', 'c']) await service.start({ question: q })
    await until(2)
    await restart()
    expect((await service.store.list()).map((r) => r.status)).toEqual(['running', 'running', 'queued'])
    await service.activate()
    await until(4)
    expect((await rec('R-1')).attempts).toBe(2)
    await restart()
    await service.activate()
    const last = await until(5)
    expect(last.input).toContain('c')
    await waitFor(async () => expect((await rec('R-1')).status).toBe('failed'))
    expect((await rec('R-1')).error).toContain('中断')
    last.finish(answer())
    await waitFor(() => expect(service.working).toBe(false))
    expect(await leftovers()).toEqual([])
  })

  it('损坏的记录不影响别的，编号不被覆盖', async () => {
    await mkdir(join(dir, 'research'), { recursive: true })
    await writeFile(join(dir, 'research', 'R-7.json'), '{坏')
    service = make()
    await service.activate()
    expect(await service.start({ question: 'q' })).toContain('R-8')
    ;(await until(1)).finish(answer())
    await waitFor(() => expect(service.working).toBe(false))
  })
})

describe('会话消息的暂存', () => {
  it('不算排队、不触发写出；写失败时不丢；关闭开关后改为空闲时单独写出', () => {
    injector.park('research:R-1', '报告一')
    injector.park('research:R-1', '报告一')
    expect(injector.pending).toBe(0)
    ready = false
    injector.enqueueOnce('input:1', '[input #1]\nx', { immediate: true })
    expect(written).toEqual([])
    ready = true
    injector.flush()
    expect(written[0].match(/报告一/g)).toHaveLength(1)
    injector.park('research:R-2', '报告二')
    injector.unpark()
    expect(injector.pending).toBe(1)
  })
})
