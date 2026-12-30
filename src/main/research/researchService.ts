/**
 * 调研助手（docs/requirements/readonly-agents.md）：排队、运行、写给用户、送给 Lead、重启后接着处理。
 * 每次调研是一个用完就退出的 `claude -p`，不常驻。
 */
import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { canComment } from '@flagship/board-core'
import { RESEARCH_ACTOR, RESEARCH_PARALLEL, researchHeading, type ResearchView } from '../../shared/research'
import type { FlagshipEvent } from '../../shared/types'
import type { SummaryUsage } from '../activity/summarizer'
import { appendActivityUsage } from '../cost/activityUsage'
import { recordExec } from '../execStats'
import { awakeTimeout } from '../proc/awakeClock'
import { retryableError } from '../review/decisionVerdict'
import { clearMarker, killLeftover, markProcess } from '../review/leftoverProcess'
import { claudeFailure, OneShotError, oneShotEnv, parseClaudeOutput, profileSecrets, runClaude, usageOf, type ClaudeOutput, type ClaudeRun, type OneShotRuntime } from '../session/oneShotClaude'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import type { AppData } from './appData'
import type { AssistantToolContext } from './assistantTools'
import { GitReader, type GitText } from './gitRead'
import { buildResearchInput, INLINE_DIFF_LIMIT, parseAnswer, researchArgs, type PreviousAnswer } from './prompt'
import { redactOutput } from './redactOutput'
import { isUrgent, leadReport, userText } from './report'
import { isFinal, ResearchStore, researchDir, type ResearchRecord } from './researchStore'
import { runSandboxed, type SandboxOptions, type ScriptRequest, type ScriptResult } from './sandbox'

export const RESEARCH_TIMEOUT_MS = 10 * 60_000
/** 中断过一次就重跑一次，再中断算没查成 */
const MAX_ATTEMPTS = 2
const MAX_PREVIOUS = 5
const TMP_PREFIX = 'flagship-research-'
const MARKER_CLAUDE = 'claude.json'

export interface ResearchStartInput {
  question: string
  background?: string
  inputSeq?: number
  /** 提交或分支：看它的改动 */
  target?: string
  /** 接着哪一次调研（R-n） */
  continueFrom?: string
}

export interface ResearchDeps {
  /** 项目目录 */
  dir: string
  project: string
  board: Pick<BoardStore, 'replyDiscussion' | 'getDiscussion' | 'addComment' | 'getTask'>
  events: Pick<EventLog, 'append' | 'list'>
  /** 能不能接新的（开关打开） */
  enabled: () => boolean
  /** 主工作目录；没有检出时先建出来 */
  codeDir: () => Promise<string>
  /** 这个目录现在有没有需要在结果里说明的状况 */
  codeDirNote?: (dir: string) => Promise<string | undefined>
  mainBranch: () => string
  data: (redact: (s: string) => string) => AppData
  binary: () => string
  baseEnv: () => NodeJS.ProcessEnv
  sessionEnv: () => Record<string, string>
  runtime: () => OneShotRuntime
  mcpPort: number
  /** 密钥库里的值：给出去的内容里出现时打码 */
  secrets: () => string[]
  /** 会话记录还在不在（决定能不能恢复上一次的会话） */
  hasTranscript: (cwd: string, sessionId: string) => Promise<boolean>
  lead: {
    /** urgent = 立即写出并叫醒；否则随它的下一条消息写出 */
    deliver: (id: string, text: string, urgent: boolean) => void
    /** 会话记录里已经有这份报告 */
    has: (id: string) => Promise<boolean>
  }
  usageFile: string
  onChange: () => void
  log: (m: string) => void
  now?: () => number
  timeoutMs?: number
  /** 测试注入 */
  run?: typeof runClaude
  sandbox?: (req: ScriptRequest, o: SandboxOptions) => Promise<ScriptResult>
  git?: GitText
}

interface Live {
  abort: AbortController
  done: Promise<void>
  token?: string
  tools?: AssistantToolContext
}

/** 脚本可能留下没有权限的目录：补上权限再删。只跟真实目录，不跟链接。 */
async function removeTree(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch {
    const open = async (d: string): Promise<void> => {
      if (!(await lstat(d)).isDirectory()) return
      await chmod(d, 0o700)
      for (const n of await readdir(d)) await open(join(d, n))
    }
    await open(dir)
    await rm(dir, { recursive: true, force: true })
  }
}

/** 恢复的会话报的是从头累计的用量：减去上次为止的，只留这一次的。比上次还少说明不是累计值，照原样算。 */
export function usageSince(total: readonly SummaryUsage[], before: readonly SummaryUsage[]): SummaryUsage[] {
  return total.map((t) => {
    const b = before.find((x) => x.model === t.model)
    const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
    if (!b || keys.some((k) => t[k] < b[k])) return t
    return { ...t, ...Object.fromEntries(keys.map((k) => [k, t[k] - b[k]])) }
  })
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export class ResearchService {
  readonly store: ResearchStore
  private readonly live = new Map<string, Live>()
  private queue: string[] = []
  private stopping = false
  private active = false
  private readonly now: () => number

  constructor(private readonly d: ResearchDeps) {
    this.store = new ResearchStore(researchDir(d.dir), d.log)
    this.now = d.now ?? Date.now
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }

  /** 有没跑完的（休眠、后台自动关闭、关闭确认都算忙） */
  get working(): boolean {
    return this.active && (this.live.size > 0 || this.queue.length > 0)
  }

  async view(): Promise<ResearchView> {
    const all = await this.store.list()
    return { items: all.flatMap((r) => (r.status === 'queued' || r.status === 'running' ? [{ id: r.id, question: r.question, status: r.status, ...(r.startedAt && r.status === 'running' ? { startedAt: Date.parse(r.startedAt) } : {}) }] : [])) }
  }

  // ---- 派出与取消 ----

  async start(i: ResearchStartInput): Promise<string> {
    if (!this.d.enabled()) throw new Error('项目没有打开「调研交给只读临时 agent」')
    const question = i.question.trim()
    if (question === '') throw new Error('question 不能为空')
    if (i.inputSeq !== undefined && (await this.inputOf(i.inputSeq)) === undefined) throw new Error(`没有编号为 #${i.inputSeq} 的用户消息：inputSeq 填消息首行 [input #n] 里的 n，没有对应的用户消息就不填`)
    if (i.continueFrom !== undefined && !isFinal((await this.store.get(i.continueFrom)).status)) throw new Error(`${i.continueFrom} 还没有结束，不能接着它查`)
    if (i.target !== undefined) await new GitReader(await this.d.codeDir(), this.d.git).resolve(i.target)
    const r = await this.store.create({ question, createdAt: this.iso(), ...(i.background?.trim() ? { background: i.background.trim() } : {}), ...(i.target !== undefined ? { target: i.target } : {}), ...(i.continueFrom !== undefined ? { continueFrom: i.continueFrom } : {}), ...(i.inputSeq !== undefined ? { inputSeq: i.inputSeq } : {}) })
    const waiting = this.live.size + this.queue.length >= RESEARCH_PARALLEL
    this.queue.push(r.id)
    this.d.onChange()
    this.pump()
    return `已派出 ${r.id}${waiting ? `（已有 ${RESEARCH_PARALLEL} 个在查，先排队）` : ''}。不用等：${i.inputSeq === undefined ? '没有关联用户消息，结果只会给你' : '结果由 app 直接发给用户，并送给你一份报告'}。`
  }

  async cancel(id: string, by: 'user' | 'lead'): Promise<string> {
    const r = await this.store.get(id)
    if (isFinal(r.status)) throw new Error(`${id} 已经结束`)
    await this.finish(id, (x) => {
      x.status = 'cancelled'
      x.cancelledBy = by
      if (by === 'lead') x.userSentAt = x.leadSentAt = this.iso() // 它自己取消的，不用再告诉它；用户那边由它答复
    })
    this.queue = this.queue.filter((x) => x !== id)
    const live = this.live.get(id)
    live?.abort.abort()
    await live?.done
    await this.deliver(id)
    this.d.onChange()
    return `已取消 ${id}`
  }

  /** 只有还没结束的才能写结果：取消与跑完同时发生时先到的算数。返回是否写成。 */
  private async finish(id: string, change: (r: ResearchRecord) => void): Promise<boolean> {
    let ok = false
    await this.store.update(id, (r) => {
      if (isFinal(r.status)) return
      ok = true
      change(r)
      r.finishedAt = this.iso()
      delete r.tmp
    })
    return ok
  }

  // ---- 启动、停止 ----

  /**
   * 项目激活时、放回其他待送达消息之前调用：把没送到的报告排回去。
   * 已经写进会话、只是没来得及记账的不再送。
   */
  async restoreReports(): Promise<void> {
    for (const r of await this.store.list()) if (isFinal(r.status) && (r.leadSentAt === undefined || r.userSentAt === undefined)) await this.deliver(r.id, true)
  }

  /** 项目激活：结束上次留下的进程，没跑完的重跑一次。 */
  async activate(): Promise<void> {
    this.stopping = false
    this.active = true
    for (const r of await this.store.list()) {
      if (isFinal(r.status) || this.live.has(r.id) || this.queue.includes(r.id)) continue
      if (r.status === 'running') {
        await this.killLeft(r)
        if (r.attempts >= MAX_ATTEMPTS) {
          if (await this.finish(r.id, (x) => void Object.assign(x, { status: 'failed', error: '两次在查的过程中被中断（Flagship 退出或项目停止）' }))) await this.deliver(r.id)
          continue
        }
        await this.store.update(r.id, (x) => void (x.status = 'queued'))
      }
      this.queue.push(r.id)
    }
    this.d.onChange()
    this.pump()
  }

  private markerDir(id: string): string {
    return join(researchDir(this.d.dir), 'running', id)
  }

  private async killLeft(r: ResearchRecord): Promise<void> {
    const dir = this.markerDir(r.id)
    for (const name of await readdir(dir).catch(() => [])) await killLeftover(join(dir, name), name === MARKER_CLAUDE ? (r.cwd ?? dir) : (r.tmp ?? dir))
    await rm(dir, { recursive: true, force: true })
    // 只删自己建的临时目录
    if (r.tmp !== undefined && basename(r.tmp).startsWith(TMP_PREFIX) && dirname(r.tmp) === (await realpath(tmpdir()))) await removeTree(r.tmp).catch((e: unknown) => this.d.log(`[调研] 清理 ${r.tmp} 失败：${errText(e)}`))
  }

  /** 项目停用或 app 退出：结束正在跑的，记录保持 running，下次激活时重跑。 */
  stop(): void {
    this.stopping = true
    this.active = false
    this.queue = []
    for (const l of this.live.values()) l.abort.abort()
  }

  async stopped(): Promise<void> {
    await Promise.all([...this.live.values()].map((l) => l.done))
    await this.store.idle()
  }

  // ---- 运行 ----

  private pump(): void {
    while (this.active && !this.stopping && this.live.size < RESEARCH_PARALLEL && this.queue.length > 0) {
      const id = this.queue.shift() as string
      const abort = new AbortController()
      const entry: Live = { abort, done: Promise.resolve() }
      this.live.set(id, entry)
      entry.done = this.execute(id, entry)
        .catch((e: unknown) => this.d.log(`[调研] ${id} 处理失败：${errText(e)}`))
        .finally(() => {
          this.live.delete(id)
          this.d.onChange()
          this.pump()
        })
    }
  }

  private async execute(id: string, live: Live): Promise<void> {
    const { signal } = live.abort
    const r = await this.store.update(id, (x) => {
      if (isFinal(x.status)) return
      x.status = 'running'
      x.attempts++
      x.startedAt = this.iso()
      x.scripts = []
    })
    if (isFinal(r.status)) return
    this.d.onChange()
    let secrets = this.d.secrets().filter((s) => s.length >= 6)
    const redact = (s: string): string => redactOutput(s, secrets)
    let tmp: string | undefined
    let change: (x: ResearchRecord) => void
    try {
      const runtime = this.d.runtime()
      if ('awaitingNetwork' in runtime) throw new OneShotError(`等待网络确认（智能 Profile ${runtime.awaitingNetwork}）`, true)
      secrets = [...secrets, ...profileSecrets(runtime.profile)]
      const cwd = await realpath(await this.d.codeDir())
      const dirNote = await this.d.codeDirNote?.(cwd)
      tmp = await mkdtemp(join(await realpath(tmpdir()), TMP_PREFIX))
      const dirs = { priv: join(tmp, 'private'), work: join(tmp, 'work'), data: join(tmp, 'data') }
      await Promise.all(Object.values(dirs).map((p) => mkdir(p, { mode: 0o700 })))
      await mkdir(this.markerDir(id), { recursive: true })
      const git = new GitReader(cwd, this.d.git)
      const commit = await git.resolve('HEAD')
      const target = r.target === undefined ? undefined : await git.target(r.target, this.d.mainBranch())
      const diff = target && (await git.changes(target.base, target.head))
      await this.store.update(id, (x) => void Object.assign(x, { commit, cwd, tmp, model: runtime.model, ...(target ? { targetNote: target.note } : {}), ...(dirNote !== undefined ? { dirNote } : {}) }))
      signal.throwIfAborted()

      live.token = randomBytes(32).toString('hex')
      live.tools = this.tools(id, { cwd, dirs, git, redact, signal, ...(target ? { target } : {}) })
      const mcpConfig = join(dirs.priv, 'mcp.json')
      await writeFile(mcpConfig, JSON.stringify({ mcpServers: { flagship: { type: 'http', url: `http://127.0.0.1:${this.d.mcpPort}/mcp/${encodeURIComponent(this.d.project)}/${researchSession(id)}`, headers: { Authorization: `Bearer ${live.token}` } } } }), { mode: 0o600 })

      const previous = await this.previousOf(r)
      const last = previous.at(-1)
      const canResume = last?.sessionId !== undefined && last.cwd === cwd && (await this.d.hasTranscript(cwd, last.sessionId))
      const input = (resumed: boolean): string =>
        buildResearchInput({
          question: r.question,
          ...(r.background ? { background: r.background } : {}),
          ...(target && diff ? { target: { note: target.note, files: diff.files, ...(diff.text.length <= INLINE_DIFF_LIMIT ? { diff: redact(diff.text) } : {}) } } : {}),
          ...(!resumed && previous.length > 0 ? { previous: previous.map((p): PreviousAnswer => ({ id: p.id, question: p.question, answer: p.answer ?? '', evidence: p.evidence ?? '' })) } : {})
        })
      const deadline = this.now() + (this.d.timeoutMs ?? RESEARCH_TIMEOUT_MS)
      const attempt = async (resume?: string): Promise<{ run: ClaudeRun; out: ClaudeOutput | undefined }> => {
        recordExec('claude:research')
        const marker = join(this.markerDir(id), MARKER_CLAUDE)
        try {
          const run = await (this.d.run ?? runClaude)(this.d.binary(), researchArgs({ model: runtime.model, mcpConfig, ...(resume !== undefined ? { resume } : {}) }), input(resume !== undefined), {
            cwd,
            // 工具不多，直接全部给出，不用先搜索工具
            env: { ...oneShotEnv(this.d.baseEnv(), this.d.sessionEnv(), runtime.profile), ENABLE_TOOL_SEARCH: 'false' },
            timeoutMs: Math.max(1, deadline - this.now()),
            signal,
            what: '调研',
            startTimer: awakeTimeout,
            onSpawn: (pid) => markProcess(marker, pid, Date.now())
          })
          const out = parseClaudeOutput(run.stdout)
          const total = usageOf(out)
          const usage = resume === undefined ? total : usageSince(total, last?.sessionUsage ?? [])
          const ref = await this.sourceRef(r)
          for (const u of usage) await appendActivityUsage(this.d.usageFile, { t: this.iso(), ...u, ...(ref !== undefined ? { ref } : {}) })
          if (total.length > 0)
            await this.store.update(id, (x) => {
              x.usage.push(...usage)
              x.sessionUsage = total
            })
          return { run, out }
        } finally {
          clearMarker(marker)
        }
      }
      let result = await attempt(canResume ? last?.sessionId : undefined)
      // 恢复不了上次的会话（记录损坏等）：没有产生任何输出就退出，带上之前的问答重新开始
      if (canResume && result.run.code !== 0 && usageOf(result.out).length === 0) result = await attempt()
      const { run, out } = result
      const failed = claudeFailure(run, out)
      if (failed !== undefined) throw new OneShotError(`claude 出错：${failed.slice(0, 300)}`, retryableError(failed))
      if (typeof out?.result !== 'string' || out.result.trim() === '') throw new OneShotError('claude 没有给出回答', true)
      const answer = parseAnswer(redact(out.result))
      const end = await git.resolve('HEAD').catch(() => commit)
      change = (x) => void Object.assign(x, { status: 'done', ...answer, ...(end !== commit ? { movedTo: end } : {}), ...(typeof out.session_id === 'string' ? { sessionId: out.session_id } : {}) })
    } catch (e) {
      const error = redact(errText(e))
      change = (x) => void Object.assign(x, { status: 'failed', error })
      if (!signal.aborted) this.d.log(`[调研] ${id} 没查成：${error}`)
    }
    // 先收回凭证、结束脚本、清掉临时目录，再写结果
    delete live.token
    delete live.tools
    live.abort.abort()
    await Promise.allSettled(this.scripts.get(id) ?? [])
    this.scripts.delete(id)
    if (tmp !== undefined) await removeTree(tmp).catch((e: unknown) => this.d.log(`[调研] 清理 ${tmp} 失败：${errText(e)}`))
    await rm(this.markerDir(id), { recursive: true, force: true })
    if (this.stopping) return // 项目停用或 app 退出：留到下次重跑
    if (await this.finish(id, change)) await this.deliver(id)
  }

  private readonly scripts = new Map<string, Promise<unknown>[]>()

  private tools(id: string, o: { cwd: string; dirs: { priv: string; work: string; data: string }; git: GitReader; redact: (s: string) => string; signal: AbortSignal; target?: { base: string; head: string } }): AssistantToolContext {
    const data = this.d.data(o.redact)
    const track = <T>(p: Promise<T>): Promise<T> => {
      this.scripts.set(id, [...(this.scripts.get(id) ?? []), p])
      return p
    }
    return {
      git: o.git,
      data,
      redact: o.redact,
      ...(o.target ? { target: o.target } : {}),
      exportData: (kinds) => track(data.export(kinds, o.dirs.data)),
      runScript: (req) =>
        track(
          (async () => {
            const at = this.iso()
            const marker = join(this.markerDir(id), `script-${randomBytes(4).toString('hex')}.json`)
            const keep = (x: Omit<ScriptResult, 'truncated'>): Promise<unknown> => this.store.update(id, (r) => void r.scripts.push({ at, interpreter: req.interpreter, script: o.redact(req.script), ...x }))
            try {
              const res = await (this.d.sandbox ?? runSandboxed)(req, { readDirs: [o.cwd, o.dirs.data], workDir: o.dirs.work, privateDir: o.dirs.priv, home: homedir(), signal: o.signal, onSpawn: (pid, token) => markProcess(marker, pid, Date.now(), token) })
              const output = `${o.redact(res.output)}${res.truncated ? '\n…（输出超过 64 KB，已截断）' : ''}`
              await keep({ output, exitCode: res.exitCode, ms: res.ms, ...(res.stopped !== undefined ? { stopped: res.stopped } : {}) })
              return `${res.stopped !== undefined ? `没有跑完：${res.stopped}` : `退出码 ${res.exitCode}`}\n${output}`
            } catch (e) {
              await keep({ output: '', exitCode: null, ms: 0, stopped: o.redact(errText(e)) })
              throw e
            } finally {
              clearMarker(marker)
            }
          })()
        )
    }
  }

  /** 助手的 MCP 请求：只有正在跑的那次、带着它自己的一次性凭证才认。 */
  toolsFor(session: string, matches: (expected: string) => boolean): AssistantToolContext | undefined {
    for (const [id, l] of this.live) if (researchSession(id) === session && l.token !== undefined && matches(l.token)) return l.tools
    return undefined
  }

  /** 接着的那几次，从早到晚。 */
  private async previousOf(r: ResearchRecord): Promise<ResearchRecord[]> {
    const out: ResearchRecord[] = []
    for (let id = r.continueFrom; id !== undefined && out.length < MAX_PREVIOUS; ) {
      const p: ResearchRecord = await this.store.get(id)
      out.unshift(p)
      id = p.continueFrom
    }
    return out
  }

  // ---- 送达 ----

  private async inputOf(seq: number): Promise<FlagshipEvent | undefined> {
    return (await this.d.events.list()).find((e) => e.seq === seq && e.kind === 'user_input')
  }

  /** 问题是在哪个讨论或任务里提的；主入口为 undefined。 */
  private async sourceRef(r: ResearchRecord): Promise<string | undefined> {
    const ref = r.inputSeq === undefined ? undefined : (await this.inputOf(r.inputSeq))?.targetRef
    return ref !== undefined && /^(D|TK)-\d+$/.test(ref) ? ref : undefined
  }

  /** 结果已经落盘；分别送给 Lead 和用户，各自记下送达，任何一步中断后都能接着送。 */
  private async deliver(id: string, restored = false): Promise<void> {
    const r = await this.store.get(id)
    if (r.leadSentAt === undefined) {
      if (restored && (await this.d.lead.has(id))) await this.leadDelivered(id)
      else this.d.lead.deliver(id, leadReport(r), isUrgent(r))
    }
    if (r.userSentAt !== undefined) return
    try {
      if (r.inputSeq !== undefined) await this.tellUser(r)
      await this.store.update(id, (x) => void (x.userSentAt = this.iso()))
    } catch (e) {
      this.d.log(`[调研] ${id} 的结果写给用户失败（下次启动重试）：${errText(e)}`)
    }
  }

  /** 报告已写进 Lead 的会话。 */
  async leadDelivered(id: string): Promise<void> {
    await this.store.update(id, (x) => void (x.leadSentAt ??= this.iso()))
  }

  /** 写在问题提出的地方；写之前先看是不是已经写过（写完、还没记下时退出了 app）。 */
  private async tellUser(r: ResearchRecord): Promise<void> {
    const text = userText(r)
    const mark = researchHeading(r.id, '')
    const o = { inputSeq: r.inputSeq as number, ...(r.status === 'failed' ? { ack: true } : {}) }
    const ref = await this.sourceRef(r)
    if ((await this.d.events.list()).some((e) => e.actor === RESEARCH_ACTOR && e.kind === 'message_to_user' && e.text.startsWith(mark))) return
    if (ref?.startsWith('D-')) {
      if ((await this.d.board.getDiscussion(ref)).body.includes(mark)) return
      await this.d.board.replyDiscussion(ref, RESEARCH_ACTOR, text, undefined, o)
      return
    }
    if (ref !== undefined) {
      const t = await this.d.board.getTask(ref)
      if (t.comments?.some((c) => c.author === RESEARCH_ACTOR && c.body.startsWith(mark))) return
      if (canComment(t.status)) {
        await this.d.board.addComment(ref, RESEARCH_ACTOR, text, o)
        return
      }
    }
    // 任务已经不能留言时发到主入口
    await this.d.events.append({ actor: RESEARCH_ACTOR, kind: 'message_to_user', text, ...(ref !== undefined ? { ref } : {}), ...o })
  }
}

/** 助手在 MCP 地址里的会话段 */
export const researchSession = (id: string): string => `research-${id}`
