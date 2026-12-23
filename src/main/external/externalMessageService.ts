import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  cleanBody,
  DEFAULT_EXPIRES_MS,
  EXIT,
  EXTERNAL_BODY_MAX,
  EXTERNAL_KEY_MAX,
  externalMessageText,
  MAX_DURATION_MS,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  retryReminderText,
  validSource,
  type ExternalPendingCard,
  type ExternalSessionInfo,
  type ExternalSnapshot,
  type ExternalSource,
  type SendRequest,
  type SendResult,
  type SendStatus,
  type SessionsResult,
  type SourceDecision
} from '../../shared/externalMessages'
import type { AgentListEntry, SessionStatus } from '../../shared/types'
import { writeFileAtomic } from '../store/atomicFile'
import { wrapInput } from '../project/triageBridge'

export const STATE_FILE = 'external-messages.json'
/** 命令最多等这么久看能不能写入；等不到就回「已排队」（命令整体上限 5 秒） */
export const SEND_WAIT_MS = 3000
/** 读会话列表 / 进程表的等待上限：超时退回 app 已知的状态 */
const LIST_TIMEOUT_MS = 2000
/** 有消息排队时的兜底重试间隔（会话状态变化、终端就绪会立即触发，不靠它） */
export const RETRY_MS = 10_000
/** 会话刚启动、还在处理启动提示时写入会被吞掉（与 TriageBridge 的启动保持期同理） */
const STARTUP_HOLD_MS = 20_000
/** 同时等待用户确认的新来源上限：防止程序用不同名称刷屏 */
const MAX_PENDING = 5
/** app 关着时错过的提醒，超过这么久就不再补发 */
const REMINDER_TTL_MS = 10 * 60_000

/** 正在运行的项目里的一个会话。 */
export interface ExternalTarget {
  project: string
  projectName: string
  /** 会话名（内部） */
  session: string
  /** 给用户看的名字：显示名，没有则角色名 */
  label: string
  id?: string
  role: string
  status: SessionStatus
  bgId?: string
  pid?: number
}

interface QueueEntry {
  id: number
  source: string
  key?: string
  project: string
  session: string
  label: string
  body: string
  expiresAt: number
  retryAfterMs?: number
  /** `--retry-after` 的到点提醒 */
  reminder?: boolean
}

interface Reminder {
  source: string
  project: string
  session: string
  label: string
  body: string
  at: number
}

interface StateFile {
  sources: ExternalSource[]
  queue: QueueEntry[]
  reminders: Reminder[]
  /** 我们建的命令行链接的目标 */
  cliTarget?: string
}

export interface ExternalMessageDeps {
  dataDir: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 所有正在运行的项目的会话 */
  targets: () => Promise<ExternalTarget[]>
  /** 实时会话列表（只含有进程的） */
  listAlive: () => Promise<AgentListEntry[]>
  /** 进程表：pid → ppid */
  parents: () => Promise<ReadonlyMap<number, number>>
  /** 用户正在该会话终端里输入（介入中或刚键入过） */
  userTyping: (session: string) => boolean
  /** 终端已可输入；否则触发挂载并返回 false，就绪后由调用方 flush */
  ready: (session: string) => boolean
  /** 终端画面上是否有等待选择的对话框 */
  dialogOpen: (session: string) => Promise<boolean>
  write: (session: string, data: string) => void
  timeline: (project: string, session: string, text: string) => Promise<void>
  onChange: () => void
  onPending: (card: ExternalPendingCard) => void
  log?: (m: string) => void
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const WRITABLE = new Set(['idle', 'busy'])
const GONE = new Set<SessionStatus>(['dormant', 'offline', 'failed'])

/** 从 pid 沿父进程向上走，返回第一个命中 hits 的进程号。 */
export function ancestorIn(pid: number, parents: ReadonlyMap<number, number>, hits: ReadonlySet<number>): number | undefined {
  const seen = new Set<number>()
  for (let p: number | undefined = pid; p !== undefined && p > 1 && !seen.has(p); p = parents.get(p)) {
    if (hits.has(p)) return p
    seen.add(p)
  }
  return undefined
}

/**
 * 外部消息的投递（D-117）。与 SessionInjector 的区别：忙碌时也立即写入、休眠不唤醒、会过期；
 * 写入前当场重查会话状态并看终端画面——停在提问 / 权限提示时写入，会被当成用户的回答（实测），所以只排队。
 */
export class ExternalMessageService {
  private state: StateFile = { sources: [], queue: [], reminders: [] }
  /** 等用户确认的新来源（只在内存：重启后该来源再发消息会重新弹卡） */
  private readonly pending = new Map<string, { card: ExternalPendingCard; entry: Omit<QueueEntry, 'id'> }>()
  private readonly sent = new Map<string, number[]>()
  private readonly waiters = new Map<number, (delivered: boolean) => void>()
  private nextId = 1
  private timer: unknown
  private pumping: Promise<void> | undefined
  private again = false
  /** 下一轮不看轮询到的（可能过时的）状态、直接实时核对的会话 */
  private readonly force = new Set<string>()
  private disposed = false
  private saving: Promise<void> = Promise.resolve()

  constructor(private readonly deps: ExternalMessageDeps) {}

  private log(m: string): void {
    ;(this.deps.log ?? console.log)(`[外部消息] ${m}`)
  }

  async start(): Promise<void> {
    const raw = await readFile(join(this.deps.dataDir, STATE_FILE), 'utf8').catch(() => undefined)
    if (raw !== undefined) {
      try {
        const f = JSON.parse(raw) as Partial<StateFile>
        this.state = { sources: f.sources ?? [], queue: f.queue ?? [], reminders: f.reminders ?? [], ...(f.cliTarget ? { cliTarget: f.cliTarget } : {}) }
        this.nextId = Math.max(0, ...this.state.queue.map((q) => q.id)) + 1
      } catch {
        this.log(`${STATE_FILE} 不是合法 JSON，按空状态处理（所有来源需重新确认）`)
      }
    }
    this.schedule()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    this.timer = undefined
  }

  /** 等在途的写文件与投递结束（测试收尾用）。 */
  async whenIdle(): Promise<void> {
    while (this.pumping) await this.pumping
    await this.saving
  }

  snapshot(): ExternalSnapshot {
    return { sources: structuredClone(this.state.sources), pending: [...this.pending.values()].map((p) => ({ ...p.card })) }
  }

  get cliTarget(): string | undefined {
    return this.state.cliTarget
  }
  async setCliTarget(target: string | undefined): Promise<void> {
    if (target === undefined) delete this.state.cliTarget
    else this.state.cliTarget = target
    await this.save()
  }

  /** 有消息待写入的会话：终端挂载策略据此挂载它们。 */
  pendingSessions(): string[] {
    return [...new Set(this.state.queue.map((q) => q.session))]
  }

  // ---------- 接口 ----------

  async sessions(callerPid: number): Promise<SessionsResult> {
    const [alive, parents, targets] = await Promise.all([this.alive(), this.deps.parents(), this.deps.targets()])
    const refused = refuseSelf(callerPid, pidMap(targets, alive), parents)
    if (refused) return { code: refused.code, message: refused.message, sessions: [] }
    const sessions = targets.map((t): ExternalSessionInfo => {
      const e = alive ? entryOf(t, alive) : undefined
      const status = e ? (e.status ?? t.status) : alive && !GONE.has(t.status) ? 'offline' : t.status
      return { project: t.project, projectName: t.projectName, name: t.label, ...(t.id ? { id: t.id } : {}), role: t.role, status, pid: (alive ? e?.pid : t.pid) ?? null }
    })
    return { code: EXIT.ok, sessions }
  }

  async send(req: SendRequest): Promise<SendResult> {
    const startedAt = this.deps.now()
    const bad = invalidReason(req)
    if (bad) return result(EXIT.badArgs, 'invalid', bad)
    const [alive, parents, targets] = await Promise.all([this.alive(), this.deps.parents(), this.deps.targets()])
    const pids = pidMap(targets, alive)
    const refused = refuseSelf(req.callerPid, pids, parents)
    if (refused) return refused

    let target: ExternalTarget | undefined
    if (req.pid !== undefined) {
      const hit = ancestorIn(req.pid, parents, new Set(pids.keys()))
      target = hit === undefined ? undefined : pids.get(hit)
    } else {
      try {
        target = resolveTarget(targets, req.project ?? '', req.to ?? '')
      } catch (e) {
        return result(EXIT.notFound, 'not_found', errMsg(e))
      }
    }
    if (!target) return result(EXIT.notFound, 'not_found', `进程 ${req.pid} 不属于任何正在运行的 Flagship 会话`)
    const where = { project: target.project, session: target.label }

    const entry: Omit<QueueEntry, 'id'> = {
      source: req.from.trim(),
      ...(req.key ? { key: req.key } : {}),
      project: target.project,
      session: target.session,
      label: target.label,
      body: cleanBody(req.message),
      expiresAt: startedAt + (req.expiresMs ?? DEFAULT_EXPIRES_MS),
      ...(req.retryAfterMs ? { retryAfterMs: req.retryAfterMs } : {})
    }
    const decision = this.state.sources.find((s) => s.name === entry.source)?.decision
    if (decision === 'denied') return result(EXIT.sourceNotAllowed, 'source_denied', `来源「${entry.source}」已被用户拒绝；可在 Flagship 设置页改回允许`, where)
    if (decision === undefined) return { ...this.askUser(entry, target, startedAt), ...where }

    if (entry.key && this.state.queue.some((q) => q.source === entry.source && q.key === entry.key && q.session === entry.session)) {
      return result(EXIT.ok, 'duplicate', '同一标识的消息还在排队，没有重复加入', where)
    }
    if (!this.takeQuota(entry.source, entry.session, startedAt)) {
      return result(EXIT.rateLimited, 'rate_limited', `发得太频繁：同一来源对同一会话每分钟最多 ${RATE_LIMIT} 条`, where)
    }
    if (isGone(target, alive)) {
      await this.record(entry, '未送达：会话休眠或离线')
      return result(EXIT.asleep, 'asleep', '会话休眠或离线，没有送达（不会为此唤醒它）', where)
    }
    const delivered = await this.enqueueAndWait(entry, Math.max(0, SEND_WAIT_MS - (this.deps.now() - startedAt)))
    return delivered ? result(EXIT.ok, 'delivered', '已写入会话', where) : result(EXIT.ok, 'queued', '会话暂时不能接收（正停在提问 / 权限提示、用户正在输入，或终端未就绪），已排队；可写时送达，到期丢弃', where)
  }

  // ---------- 来源管理 ----------

  /** 确认卡上的决定。允许时补发还没过期的那条。 */
  async decide(source: string, allow: boolean): Promise<void> {
    const p = this.pending.get(source)
    if (!p) throw new Error(`没有待确认的来源「${source}」（可能已在别的窗口处理）`)
    this.pending.delete(source)
    this.putSource(source, allow ? 'allowed' : 'denied')
    await this.save()
    this.deps.onChange()
    if (!allow) return this.record(p.entry, '未送达：来源被用户拒绝')
    if (p.entry.expiresAt <= this.deps.now()) return this.record(p.entry, '未送达：用户允许时已过期')
    const target = (await this.deps.targets()).find((t) => t.project === p.entry.project && t.session === p.entry.session)
    if (!target || isGone(target, await this.alive())) return this.record(p.entry, '未送达：会话休眠或离线')
    this.enqueue(p.entry)
  }

  /** 设置页：切换来源的允许 / 拒绝。 */
  async setSource(source: string, decision: SourceDecision): Promise<void> {
    if (!this.state.sources.some((s) => s.name === source)) throw new Error(`没有来源「${source}」`)
    this.putSource(source, decision)
    if (decision === 'denied') await this.dropOf(source)
    await this.save()
    this.deps.onChange()
  }

  /** 设置页：移除来源；它下次发消息会重新弹确认卡。 */
  async removeSource(source: string): Promise<void> {
    this.state.sources = this.state.sources.filter((s) => s.name !== source)
    await this.dropOf(source)
    await this.save()
    this.deps.onChange()
  }

  private putSource(name: string, decision: SourceDecision): void {
    const next: ExternalSource = { name, decision, decidedAt: new Date(this.deps.now()).toISOString() }
    this.state.sources = [...this.state.sources.filter((s) => s.name !== name), next].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 来源不再被允许：丢弃它排队中的消息与提醒。 */
  private async dropOf(source: string): Promise<void> {
    this.state.reminders = this.state.reminders.filter((r) => r.source !== source)
    for (const q of this.state.queue.filter((x) => x.source === source)) await this.finish(q, '未送达：来源已不被允许')
  }

  private askUser(entry: Omit<QueueEntry, 'id'>, t: ExternalTarget, now: number): SendResult {
    const waiting = result(EXIT.sourceNotAllowed, 'source_pending', `来源「${entry.source}」还没有获得允许，已请用户在 Flagship 里确认；允许后，触发确认的那条消息会在过期前补发`)
    const cur = this.pending.get(entry.source)
    if (cur && cur.card.expiresAt > now) return waiting // 卡片还开着：这一条不另外保留
    if (!cur && this.pending.size >= MAX_PENDING) return result(EXIT.sourceNotAllowed, 'source_pending', '等待用户确认的新来源太多，这个来源暂不弹确认卡')
    const card: ExternalPendingCard = { source: entry.source, project: t.project, projectName: t.projectName, session: t.label, body: entry.body, createdAt: now, expiresAt: entry.expiresAt }
    this.pending.set(entry.source, { card, entry })
    this.deps.onChange()
    if (!cur) this.deps.onPending(card)
    return waiting
  }

  // ---------- 投递 ----------

  /** 会话状态变化 / 终端就绪 / 轮询后调用：尝试写出排队的消息。 */
  flush(): void {
    if (this.state.queue.length > 0) this.pump()
  }

  private enqueue(e: Omit<QueueEntry, 'id'>): QueueEntry {
    const entry: QueueEntry = { id: this.nextId++, ...e }
    this.state.queue.push(entry)
    void this.save()
    this.force.add(entry.session)
    this.pump()
    return entry
  }

  private enqueueAndWait(e: Omit<QueueEntry, 'id'>, waitMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const id = this.nextId
      const timer = this.deps.setTimer(() => {
        this.waiters.delete(id)
        resolve(false)
      }, waitMs)
      this.waiters.set(id, (ok) => {
        this.deps.clearTimer(timer)
        this.waiters.delete(id)
        resolve(ok)
      })
      this.enqueue(e)
    })
  }

  /** 串行执行投递；执行中再次触发则结束后再跑一轮。 */
  private pump(): void {
    if (this.disposed) return
    if (this.pumping) {
      this.again = true
      return
    }
    this.pumping = (async () => {
      do {
        this.again = false
        await this.pumpOnce().catch((e: unknown) => this.log(`投递出错（稍后重试）：${errMsg(e)}`))
      } while (this.again && !this.disposed)
    })().finally(() => {
      this.pumping = undefined
      this.schedule()
    })
  }

  private async pumpOnce(): Promise<void> {
    const now = this.deps.now()
    const due = this.state.reminders.filter((r) => r.at <= now)
    if (due.length > 0) {
      this.state.reminders = this.state.reminders.filter((r) => r.at > now)
      for (const r of due) {
        if (now - r.at > REMINDER_TTL_MS) continue
        this.state.queue.push({ id: this.nextId++, source: r.source, project: r.project, session: r.session, label: r.label, body: r.body, expiresAt: r.at + REMINDER_TTL_MS, reminder: true })
        this.force.add(r.session)
      }
      await this.save()
    }
    for (const q of [...this.state.queue]) if (q.expiresAt <= now) await this.finish(q, '未送达：已过期')

    const targets = new Map((await this.deps.targets()).map((t) => [t.session, t]))
    // 便宜的条件先判断：读一次会话列表要启动 claude CLI，不必要就不读
    const candidates = this.pendingSessions().filter((s) => {
      const t = targets.get(s)
      if (!t || GONE.has(t.status)) return false
      if (!this.force.has(s) && !WRITABLE.has(t.status)) return false
      return !this.deps.userTyping(s) && this.deps.ready(s)
    })
    if (candidates.length === 0) return
    const alive = await this.deps.listAlive()
    for (const s of candidates) {
      this.force.delete(s)
      const e = entryOf(targets.get(s) as ExternalTarget, alive)
      if (!e || !WRITABLE.has(e.status ?? '')) continue
      if (e.status === 'busy' && this.deps.now() - startedMs(e) < STARTUP_HOLD_MS) continue
      if (await this.deps.dialogOpen(s)) continue
      // 以上有等待：写之前再确认一次，之后到写完全部是同步的
      if (this.disposed || this.deps.userTyping(s) || !this.deps.ready(s)) continue
      // 一次只写一条：写入后会话可能马上弹出提问，下一条要重新核对
      const next = this.state.queue.find((q) => q.session === s && q.expiresAt > this.deps.now())
      if (!next) continue
      try {
        this.deps.write(s, wrapInput(next.reminder ? retryReminderText(next.source, next.body) : externalMessageText(next.source, next.body)))
      } catch (err) {
        this.log(`写入 ${s} 失败（稍后重试）：${errMsg(err)}`)
        continue
      }
      await this.finish(next, '已送达')
      if (this.state.queue.some((x) => x.session === s)) {
        this.force.add(s)
        this.again = true
      }
    }
  }

  /** 一条消息有了结果：移出队列、记时间线、答复还在等的命令；送达且带 `--retry-after` 时排提醒。 */
  private async finish(q: QueueEntry, outcome: string): Promise<void> {
    const delivered = outcome === '已送达'
    this.state.queue = this.state.queue.filter((x) => x.id !== q.id)
    if (delivered && q.retryAfterMs) {
      // 同一来源对同一会话只保留最新的提醒
      this.state.reminders = this.state.reminders.filter((r) => !(r.source === q.source && r.session === q.session))
      this.state.reminders.push({ source: q.source, project: q.project, session: q.session, label: q.label, body: q.body, at: this.deps.now() + q.retryAfterMs })
    }
    this.waiters.get(q.id)?.(delivered)
    await this.save()
    await this.record(q, outcome)
  }

  private async record(q: Omit<QueueEntry, 'id'>, outcome: string): Promise<void> {
    const text = `外部程序「${q.source}」→ ${q.label}（${outcome}）：${q.reminder ? '建议等待的时间已到。原通知：' : ''}${q.body}`
    await this.deps.timeline(q.project, q.session, text).catch((e: unknown) => this.log(`写时间线失败：${errMsg(e)}`))
  }

  private schedule(): void {
    if (this.disposed) return
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    this.timer = undefined
    const now = this.deps.now()
    const at = [...this.state.reminders.map((r) => r.at), ...this.state.queue.map((q) => Math.min(q.expiresAt, now + RETRY_MS))]
    if (at.length === 0) return
    this.timer = this.deps.setTimer(() => {
      this.timer = undefined
      this.pump()
    }, Math.max(50, Math.min(...at) - now))
  }

  // ---------- 辅助 ----------

  /** 实时会话列表；失败或太慢返回 undefined，由调用处退回 app 已知的状态。 */
  private alive(): Promise<AgentListEntry[] | undefined> {
    return new Promise((resolve) => {
      const timer = this.deps.setTimer(() => resolve(undefined), LIST_TIMEOUT_MS)
      const end = (v: AgentListEntry[] | undefined): void => {
        this.deps.clearTimer(timer)
        resolve(v)
      }
      this.deps.listAlive().then(end, (e: unknown) => {
        this.log(`读取会话列表失败：${errMsg(e)}`)
        end(undefined)
      })
    })
  }

  private takeQuota(source: string, session: string, now: number): boolean {
    for (const [k, ts] of this.sent) if (ts.every((t) => now - t >= RATE_WINDOW_MS)) this.sent.delete(k)
    const k = `${source}\n${session}`
    const recent = (this.sent.get(k) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
    if (recent.length >= RATE_LIMIT) return false
    this.sent.set(k, [...recent, now])
    return true
  }

  private save(): Promise<void> {
    this.saving = this.saving
      .then(() => writeFileAtomic(join(this.deps.dataDir, STATE_FILE), `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 }))
      .catch((e: unknown) => this.log(`保存状态失败：${errMsg(e)}`))
    return this.saving
  }
}

function result(code: SendResult['code'], status: SendStatus, message: string, where: { project?: string; session?: string } = {}): SendResult {
  return { code, status, message, ...where }
}

/** Flagship 自己的会话（或它启动的命令）调用时拒绝：会话之间有自己的沟通规则。 */
function refuseSelf(callerPid: number, pids: ReadonlyMap<number, ExternalTarget>, parents: ReadonlyMap<number, number>): SendResult | undefined {
  if (!parents.has(callerPid)) return result(EXIT.badArgs, 'invalid', '无法确认调用方进程')
  if (ancestorIn(callerPid, parents, new Set(pids.keys())) === undefined) return undefined
  return result(EXIT.sourceNotAllowed, 'self_refused', 'Flagship 自己的会话不能用这个命令；会话之间请用 SendMessage 或跨项目工具')
}

function pidMap(targets: readonly ExternalTarget[], alive: readonly AgentListEntry[] | undefined): Map<number, ExternalTarget> {
  const out = new Map<number, ExternalTarget>()
  for (const t of targets) {
    const pid = alive ? entryOf(t, alive)?.pid : t.pid
    if (pid !== undefined) out.set(pid, t)
  }
  return out
}

/** 按项目（slug 或名字）与成员（显示名、编号、角色名、会话名）找会话；找不到或重名时抛错，文字给调用方看。 */
export function resolveTarget(targets: readonly ExternalTarget[], project: string, to: string): ExternalTarget {
  const p = project.trim()
  const q = to.trim()
  const bySlug = targets.filter((t) => t.project === p)
  const inProject = bySlug.length > 0 ? bySlug : targets.filter((t) => t.projectName === p)
  if (inProject.length === 0) throw new Error(`没有正在运行的项目「${p}」`)
  if (new Set(inProject.map((t) => t.project)).size > 1) throw new Error(`有多个项目叫「${p}」，请改用项目标识（见 flagship sessions）`)
  const exact = inProject.find((t) => t.role === q || t.session === q || t.id === q)
  if (exact) return exact
  const hits = inProject.filter((t) => t.label.toLowerCase() === q.toLowerCase())
  if (hits.length > 1) throw new Error(`「${q}」对应多个会话，请改用编号`)
  if (!hits[0]) throw new Error(`项目「${p}」里没有会话「${q}」`)
  return hits[0]
}

/** 会话对应的正在运行的条目：先按后台会话 id，id 过时则按名字。 */
function entryOf(t: ExternalTarget, alive: readonly AgentListEntry[]): AgentListEntry | undefined {
  const running = alive.filter((a) => a.pid !== undefined)
  return running.find((a) => a.id === t.bgId) ?? running.find((a) => a.name === t.session)
}

function isGone(t: ExternalTarget, alive: AgentListEntry[] | undefined): boolean {
  return alive ? entryOf(t, alive) === undefined : GONE.has(t.status)
}

function startedMs(e: AgentListEntry): number {
  const t = typeof e.startedAt === 'number' ? e.startedAt : Date.parse(e.startedAt ?? '')
  return Number.isNaN(t) ? 0 : t
}

function invalidReason(r: SendRequest): string | undefined {
  const byPid = r.pid !== undefined
  const byName = r.project !== undefined || r.to !== undefined
  if (byPid === byName) return '收件会话用 --pid，或用 --project 加 --to，二选一'
  if (byName && (!r.project?.trim() || !r.to?.trim())) return '--project 和 --to 要一起给出'
  if (!validSource(r.from.trim())) return '--from 不合法：以文字或数字开头，最长 40 字，只能含文字、数字、空格和 . _ - / : @'
  const body = cleanBody(r.message)
  if (body === '') return '消息正文是空的'
  if ([...body].length > EXTERNAL_BODY_MAX) return `消息正文太长：最多 ${EXTERNAL_BODY_MAX} 字`
  if (r.key !== undefined && (r.key === '' || r.key.length > EXTERNAL_KEY_MAX)) return `--key 不能为空，最长 ${EXTERNAL_KEY_MAX} 字`
  for (const ms of [r.expiresMs, r.retryAfterMs]) if (ms !== undefined && !(ms > 0 && ms <= MAX_DURATION_MS)) return '时长不合法：写成 30s、5m、1h，最长 24h'
  return undefined
}
