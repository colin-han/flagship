import type { EventAction } from '../../shared/eventAction'
import { join } from 'node:path'
import {
  AGENT_CONFIRM_PREFIX,
  AGENT_GRANT_TTL_MS,
  AGENT_REQUEST_TTL_MS,
  agentOpLine,
  agentResultMessage,
  formatAgentValue,
  sameJson,
  type AgentDecision,
  type AgentGrant,
  type AgentLevel,
  type AgentOp,
  type AgentRequest,
  type JsonValue
} from '../../shared/agentControl'
import { writeFileAtomic } from '../store/atomicFile'
import { asObject, keptCounter, maxNumber, readDataFile, saveCounter } from '../store/dataFile'

/**
 * agent 操控 Flagship 的确认框架（D-67 / TK-356），每个项目一份：
 * - 写入类 MCP 工具调用 → 待确认请求 C-n（持久化在项目数据目录 `agent-requests.json`，app 重启后仍在）；
 * - 用户允许 → 执行器核对每项改动的「改前」值仍等于当前值，再整体执行；任何一步失败回滚已生效的部分；
 * - 结果以 `[flagship-event] C-n …` 注入给调用会话（休眠时沿用现有的唤醒与待投递机制）；
 * - 30 分钟没有处理作废（expired）；
 * - R1 免确认授权（会话 + 工具 + 项目，30 分钟；只在内存里，app 重启失效；会话重启后失效）。
 * 调用方校验（只有 Architect、只能改本项目）在 MCP 工具层做，不合格的不进入这里。
 */

/** 工具执行器：读 / 写一项改动的目标字段（写回 before 即回滚） */
export interface AgentToolHandler {
  tool: string
  /** 当前值（用于执行前核对「改前」） */
  read: (op: AgentOp) => Promise<JsonValue>
  /** 写入 value；actor 为发起请求的会话名（写进时间线等） */
  write: (op: AgentOp, value: JsonValue, actor: string) => Promise<void>
  /** 用户允许后接管其中一些字段：自己写入，或试跑之后再写（TK-723）。返回接管了哪些、要告诉调用者的话；不接管返回 undefined */
  hold?: (ops: readonly AgentOp[], request: string) => Promise<{ fields: readonly string[]; text: string } | undefined>
}

export interface AgentSubmit {
  caller: string
  callerLabel: string
  tool: string
  level: AgentLevel
  ops: AgentOp[]
  reason: string
  summary?: string
}

export interface AgentControlDeps {
  dir: string
  project: () => { slug: string; name: string }
  handler: (tool: string) => AgentToolHandler | undefined
  /** 注入给调用会话（main：休眠则唤醒，忙碌时排队） */
  inject: (session: string, key: string, text: string) => void
  /** 写时间线事件（kind：agent_request = 请求卡片；agent_result = 结果） */
  timeline: (e: { kind: 'agent_request' | 'agent_result'; actor: string; ref: string; text: string; action?: EventAction }) => Promise<void>
  /** 请求提交了或有了结果；在串行队列里调用，不能等本服务的其他操作 */
  onRequest?: (req: AgentRequest) => Promise<void>
  /** 请求 / 授权变化（推给界面） */
  onChange: () => void
  /** 会话本次运行的标识（重启后变化）：授权时记下，变了即失效；会话不存在返回 undefined */
  sessionEpoch: (session: string) => string | undefined
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  log?: (msg: string) => void
}

interface StoreFile {
  version: 1
  nextSeq: number
  requests: AgentRequest[]
}

/** 保留的已结束请求条数（待确认的全部保留） */
export const MAX_DONE_REQUESTS = 200
export const AGENT_REQUESTS_FILE = 'agent-requests.json'
const SWEEP_MS = 30_000

interface GrantEntry extends AgentGrant {
  epoch: string
}

export class AgentControlService {
  private file: StoreFile | undefined
  private loading: Promise<StoreFile> | undefined
  private chain: Promise<unknown> = Promise.resolve()
  private grantsList: GrantEntry[] = []
  private timer: unknown

  constructor(private readonly deps: AgentControlDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private log(msg: string): void {
    ;(this.deps.log ?? ((m: string) => console.log(m)))(`[agent 操控] ${msg}`)
  }

  private get path(): string {
    return join(this.deps.dir, AGENT_REQUESTS_FILE)
  }

  private async load(): Promise<StoreFile> {
    if (this.file) return this.file
    this.loading ??= (async () => {
      const raw = (await readDataFile(this.path, asObject, (text) => saveCounter(this.path, Math.max(maxNumber(text, /"nextSeq":\s*(\d+)/g), maxNumber(text, /"seq":\s*(\d+)/g) + 1)))) as Partial<StoreFile> | undefined
      const nextSeq = await keptCounter(this.path, typeof raw?.nextSeq === 'number' ? raw.nextSeq : 1)
      return { version: 1 as const, nextSeq, requests: Array.isArray(raw?.requests) ? raw.requests : [] }
    })().catch((e: unknown) => {
      this.loading = undefined
      throw e
    })
    this.file = await this.loading
    return this.file
  }

  private async save(f: StoreFile): Promise<void> {
    const pending = f.requests.filter((r) => r.status === 'pending')
    const done = f.requests.filter((r) => r.status !== 'pending').slice(-MAX_DONE_REQUESTS)
    f.requests = [...done, ...pending].sort((a, b) => a.seq - b.seq)
    await saveCounter(this.path, f.nextSeq)
    await writeFileAtomic(this.path, `${JSON.stringify(f, null, 2)}\n`)
  }

  /** 串行执行（提交 / 决定 / 作废互斥，避免同一请求被处理两次） */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  /** 开始定时作废超时请求（项目激活时调用；启动时先扫一次） */
  start(): void {
    if (this.timer !== undefined) return
    const setTimer = this.deps.setTimer ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
    const sweep = (): void => void this.sweep().catch((e: unknown) => this.log(`作废超时请求失败：${e instanceof Error ? e.message : String(e)}`))
    this.timer = setTimer(sweep, SWEEP_MS)
    sweep()
  }

  stop(): void {
    if (this.timer === undefined) return
    ;(this.deps.clearTimer ?? ((t: unknown) => clearInterval(t as ReturnType<typeof setInterval>)))(this.timer)
    this.timer = undefined
  }

  /** 全部请求（新的在后） */
  async list(): Promise<AgentRequest[]> {
    await this.sweep()
    return (await this.load()).requests.map((r) => ({ ...r }))
  }

  async get(id: string): Promise<AgentRequest | undefined> {
    return (await this.load()).requests.find((r) => r.id === id)
  }

  /** 当前有效的 R1 免确认授权 */
  grants(): AgentGrant[] {
    this.pruneGrants()
    return this.grantsList.map((g) => ({ session: g.session, sessionLabel: g.sessionLabel, tool: g.tool, project: g.project, from: g.from, grantedAt: g.grantedAt, expiresAt: g.expiresAt }))
  }

  /** 撤销授权（设置页） */
  revokeGrant(session: string, tool: string): boolean {
    const before = this.grantsList.length
    this.grantsList = this.grantsList.filter((g) => !(g.session === session && g.tool === tool))
    const removed = this.grantsList.length !== before
    if (removed) {
      this.log(`撤销免确认授权：${session} · ${tool}`)
      this.deps.onChange()
    }
    return removed
  }

  private pruneGrants(): void {
    const now = this.now()
    this.grantsList = this.grantsList.filter((g) => Date.parse(g.expiresAt) > now && this.deps.sessionEpoch(g.session) === g.epoch)
  }

  private grantFor(session: string, tool: string): GrantEntry | undefined {
    this.pruneGrants()
    const slug = this.deps.project().slug
    return this.grantsList.find((g) => g.session === session && g.tool === tool && g.project === slug)
  }

  /**
   * 提交一个写入类请求：R1 且有有效授权时直接执行（结果同步返回）；否则进入待确认。
   * 返回请求（待确认时 status = pending）。
   */
  submit(s: AgentSubmit): Promise<AgentRequest> {
    return this.serial(async () => {
      if (s.ops.length === 0) throw new Error('没有任何改动')
      if (!this.deps.handler(s.tool)) throw new Error(`未知工具 ${s.tool}`)
      const f = await this.load()
      const now = this.now()
      const project = this.deps.project()
      const seq = f.nextSeq
      f.nextSeq += 1
      const req: AgentRequest = {
        id: `C-${seq}`,
        seq,
        caller: s.caller,
        callerLabel: s.callerLabel,
        tool: s.tool,
        level: s.level,
        project: project.slug,
        projectName: project.name,
        ops: s.ops,
        reason: s.reason,
        ...(s.summary ? { summary: s.summary } : {}),
        status: 'pending',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + AGENT_REQUEST_TTL_MS).toISOString()
      }
      f.requests.push(req)
      const grant = s.level === 'R1' ? this.grantFor(s.caller, s.tool) : undefined
      const summary = s.ops.map(agentOpLine).join('；')
      if (grant) {
        req.decidedBy = 'grant'
        req.viaGrant = grant.from
        req.decidedAt = req.createdAt
        this.log(`${req.id} ${s.caller} 调用 ${s.tool}（${s.level}），免确认：沿用 ${grant.from} 的授权`)
        await this.deps.timeline({ kind: 'agent_request', actor: s.caller, ref: req.id, text: `免确认执行 ${s.tool}（${s.level}，沿用 ${grant.from} 的授权）：${summary}；理由：${s.reason}` })
        await this.execute(req)
        await this.save(f)
        await this.finish(req, false)
        return { ...req }
      }
      await this.save(f)
      await this.tellWatcher(req)
      this.start() // 项目没有窗口（只服务 MCP）时也要按时作废
      this.log(`${req.id} ${s.caller} 请求 ${s.tool}（${s.level}）：${summary}`)
      await this.deps.timeline({ kind: 'agent_request', actor: s.caller, ref: req.id, text: `${AGENT_CONFIRM_PREFIX}${s.tool}（${s.level}）：${summary}；理由：${s.reason}`, action: { type: 'agent_confirm' } })
      this.deps.onChange()
      return { ...req }
    })
  }

  /** 用户决定（界面）：允许则执行，拒绝则通知调用者。返回处理后的请求。 */
  decide(id: string, d: AgentDecision): Promise<AgentRequest> {
    return this.serial(async () => {
      await this.sweepLocked()
      const f = await this.load()
      const req = f.requests.find((r) => r.id === id)
      if (!req) throw new Error(`请求 ${id} 不存在`)
      if (req.status !== 'pending') throw new Error(`请求 ${id} 已处理（${req.status}）`)
      const note = d.note?.trim()
      req.decidedAt = new Date(this.now()).toISOString()
      req.decidedBy = 'user'
      if (note) req.note = note
      if (!d.approve) {
        req.status = 'rejected'
        this.log(`${req.id} 用户拒绝${note ? `：${note}` : ''}`)
      } else {
        if (d.grant && req.level === 'R1') {
          req.grant = true
          this.addGrant(req)
        }
        this.log(`${req.id} 用户允许${req.grant ? '（30 分钟内同类免确认）' : ''}`)
        await this.execute(req)
      }
      await this.save(f)
      await this.finish(req, true)
      return { ...req }
    })
  }

  private addGrant(req: AgentRequest): void {
    const epoch = this.deps.sessionEpoch(req.caller)
    if (epoch === undefined) return
    const now = this.now()
    this.grantsList = this.grantsList.filter((g) => !(g.session === req.caller && g.tool === req.tool && g.project === req.project))
    this.grantsList.push({
      session: req.caller,
      sessionLabel: req.callerLabel,
      tool: req.tool,
      project: req.project,
      from: req.id,
      grantedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + AGENT_GRANT_TTL_MS).toISOString(),
      epoch
    })
  }

  /** 执行：核对改前值 → 依次写入 → 失败时按相反顺序写回改前值。只改 req 的状态，不落盘。 */
  private async execute(req: AgentRequest): Promise<void> {
    const handler = this.deps.handler(req.tool)
    if (!handler) {
      req.status = 'failed'
      req.error = `未知工具 ${req.tool}`
      return
    }
    // 1. 核对：任何一项当前值与「改前」不同就整体作废
    const changed: string[] = []
    try {
      for (const op of req.ops) {
        const cur = await handler.read(op)
        if (!sameJson(cur, op.before)) changed.push(`${op.targetLabel} ${op.fieldLabel} 当前为 ${formatAgentValue(cur, op.secret)}，发起时为 ${formatAgentValue(op.before, op.secret)}`)
      }
    } catch (e) {
      req.status = 'failed'
      req.error = `读取当前值失败：${e instanceof Error ? e.message : String(e)}`
      return
    }
    if (changed.length > 0) {
      req.status = 'stale'
      req.result = `目标已变化（${changed.join('；')}）`
      return
    }
    // 2. 执行；失败回滚
    const applied: AgentOp[] = []
    let held: Awaited<ReturnType<NonNullable<AgentToolHandler['hold']>>>
    try {
      held = await handler.hold?.(req.ops, req.id)
    } catch (e) {
      req.status = 'failed'
      req.error = e instanceof Error ? e.message : String(e)
      return
    }
    const rest = req.ops.filter((op) => !held?.fields.includes(op.field))
    for (const op of rest) {
      try {
        await handler.write(op, op.after, req.caller)
        applied.push(op)
      } catch (e) {
        req.status = 'failed'
        req.error = `${agentOpLine(op)} 失败：${e instanceof Error ? e.message : String(e)}`
        const failures: string[] = []
        for (const done of [...applied].reverse()) {
          try {
            await handler.write(done, done.before, req.caller)
          } catch (re) {
            failures.push(`${agentOpLine(done)}（${re instanceof Error ? re.message : String(re)}）`)
          }
        }
        if (failures.length > 0) req.rollbackFailures = failures
        return
      }
    }
    req.status = 'approved'
    if (held) req.held = held.text
    req.result = [...(held ? [held.text] : []), ...(rest.length > 0 ? [`已生效：${rest.map(agentOpLine).join('；')}`] : [])].join('。')
  }

  /** 收尾：写结果事件、通知调用会话、推给界面 */
  private async finish(req: AgentRequest, notifyCaller: boolean): Promise<void> {
    const msg = agentResultMessage(req)
    this.log(`${req.id} → ${req.status}${req.error ? `：${req.error}` : req.result ? `：${req.result}` : ''}`)
    await this.deps.timeline({ kind: 'agent_result', actor: 'flagship', ref: req.id, text: msg.replace(/^\[flagship-event\] /, '') }).catch((e: unknown) => this.log(`写时间线失败：${e instanceof Error ? e.message : String(e)}`))
    await this.tellWatcher(req)
    // 免确认执行的结果已同步返回给调用者，不再注入
    if (notifyCaller) this.deps.inject(req.caller, `agent-request:${req.id}`, msg)
    this.deps.onChange()
  }

  private async tellWatcher(req: AgentRequest): Promise<void> {
    await this.deps.onRequest?.(req).catch((e: unknown) => this.log(`${req.id} 的后续处理失败：${e instanceof Error ? e.message : String(e)}`))
  }

  /** 作废超时的待确认请求 */
  sweep(): Promise<void> {
    return this.serial(() => this.sweepLocked())
  }

  private async sweepLocked(): Promise<void> {
    const f = await this.load()
    const now = this.now()
    const expired = f.requests.filter((r) => r.status === 'pending' && Date.parse(r.expiresAt) <= now)
    if (expired.length === 0) return
    for (const r of expired) {
      r.status = 'expired'
      r.decidedBy = 'app'
      r.decidedAt = new Date(now).toISOString()
    }
    await this.save(f)
    for (const r of expired) await this.finish(r, true)
  }
}
