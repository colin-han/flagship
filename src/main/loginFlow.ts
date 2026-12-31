import { pickRunner, type LoginAction, type LoginProfileState, type LoginView } from '../shared/login'
import type { SessionStatus } from '../shared/types'
import { FLAGSHIP_EVENT } from '../shared/messagePrefix'

// 认证失效 / 登录成功的输出模式表：集中定义，便于补充。只匹配文本片段，不读取、不记录任何凭据内容。
export const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
  /Please run \/login/i,
  /OAuth token (?:has )?expired/i,
  /Invalid API key/i,
  /authentication_error/i,
  /API Error:?\s*401/i,
  /Not logged in/i,
  /Invalid authentication credentials/i
]
export const LOGIN_SUCCESS_PATTERNS: readonly RegExp[] = [/Login successful/i, /Successfully logged in/i, /Logged in as/i]

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]/g

export const stripAnsi = (s: string): string => s.replace(ANSI_RE, '')

const SNIPPET_MAX = 120

/** 第一个匹配到的认证错误片段（只返回匹配到的原文，限长）；没有返回 undefined。 */
export function matchAuthError(text: string): { snippet: string; end: number } | undefined {
  let best: { snippet: string; end: number; at: number } | undefined
  for (const re of AUTH_ERROR_PATTERNS) {
    const m = re.exec(text)
    if (m && (!best || m.index < best.at)) best = { snippet: m[0].slice(0, SNIPPET_MAX), end: m.index + m[0].length, at: m.index }
  }
  return best && { snippet: best.snippet, end: best.end }
}

export const matchLoginSuccess = (text: string): boolean => LOGIN_SUCCESS_PATTERNS.some((re) => re.test(text))

export interface LoginSessionInfo {
  name: string
  role: string
  profile: string
  status: SessionStatus
}

export interface LoginFlowDeps {
  listSessions: () => LoginSessionInfo[]
  /** 向会话终端写入（原样，含回车） */
  write: (session: string, text: string) => void
  /** 向会话注入 app 事件（空闲时才写出） */
  inject: (session: string, text: string) => void
  /** 用该 profile 的环境跑一次轻量探测（claude -p "ping"） */
  probe: (profile: string) => Promise<{ ok: boolean; detail?: string }>
  restartSessions: (sessions: string[]) => Promise<void>
  log: (level: 'info' | 'error', text: string) => void
  /** 状态变化（含各会话是否需要登录） */
  onChange: (view: LoginView, authRequired: ReadonlySet<string>) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  loginTimeoutMs?: number
  recoverMs?: number
  /** "稍后 / 忽略"之后多久内不再为同一 profile 重复弹框 */
  dismissMs?: number
}

export const LOGIN_TIMEOUT_MS = 10 * 60_000
export const RECOVER_MS = 2 * 60_000
export const DISMISS_MS = 10 * 60_000
export const RECOVERY_MESSAGE = `${FLAGSHIP_EVENT} 登录已恢复，请继续之前被中断的工作`
const TAIL_MAX = 4000

interface Watch {
  sawOutput: boolean
  sawChange: boolean
  sawBusy: boolean
  error?: string
  done?: 'ok' | 'fail'
}

interface Flow {
  state: LoginProfileState
  timer?: unknown
  watches?: Map<string, Watch>
}

/**
 * agent 需要重新登录：检测（PTY 输出匹配认证错误）→ 确认框 → 在选定会话的终端执行 /login → 监视成功 →
 * 探测凭据 → 通知各会话继续并观察恢复 → 仍失败的再次确认。每个 Model Provider 一条流程（同一 profile 进行中不重复触发）。
 * app 不代填、不读取、不记录任何凭据：只处理匹配到的错误片段与登录成功的标志文本。
 */
export class LoginFlow {
  private readonly auth = new Map<string, { since: number; snippet: string }>()
  private readonly tails = new Map<string, string>()
  private readonly flows = new Map<string, Flow>()
  private readonly dismissedUntil = new Map<string, number>()

  constructor(private readonly deps: LoginFlowDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }
  private setTimer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f, t) => setTimeout(f, t)))(fn, ms)
  }
  private clearTimer(t: unknown): void {
    if (t !== undefined) (this.deps.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(t)
  }

  get view(): LoginView {
    return { profiles: [...this.flows.values()].map((f) => f.state) }
  }
  get authRequired(): ReadonlySet<string> {
    return new Set(this.auth.keys())
  }

  private emit(): void {
    this.deps.onChange(this.view, this.authRequired)
  }

  private infoOf(session: string): LoginSessionInfo | undefined {
    return this.deps.listSessions().find((s) => s.name === session)
  }

  private sessionsOf(profile: string): LoginSessionInfo[] {
    return this.deps.listSessions().filter((s) => s.profile === profile)
  }

  // ---- 检测 ----

  /** PTY 输出：检测认证失效；登录等待中检测成功；恢复观察中记录正常输出 / 再次失败。 */
  onOutput(session: string, chunk: string): void {
    const info = this.infoOf(session)
    if (!info) return
    const tail = (this.tails.get(session) ?? '') + stripAnsi(chunk)
    const err = matchAuthError(tail)
    // 只保留尾部（跨块的匹配需要上一块的末尾）；匹配过的部分丢弃，避免重复触发。
    this.tails.set(session, (err ? tail.slice(err.end) : tail).slice(-TAIL_MAX))
    const flow = this.flows.get(info.profile)
    if (flow?.state.phase === 'waiting' && flow.state.runner === session && matchLoginSuccess(tail)) {
      this.tails.set(session, '')
      void this.loginSucceeded(info.profile)
      return
    }
    const watch = flow?.watches?.get(session)
    if (watch && !watch.done) {
      if (err) watch.error = err.snippet
      else if (chunk.trim() !== '') watch.sawOutput = true
    }
    if (err) this.markAuth(info, err.snippet)
  }

  private markAuth(info: LoginSessionInfo, snippet: string): void {
    const first = !this.auth.has(info.name)
    if (first) {
      this.auth.set(info.name, { since: this.now(), snippet })
      this.deps.log('error', `检测到会话 ${info.name} 需要重新登录（profile：${info.profile}）：${snippet}`)
    }
    const flow = this.flows.get(info.profile)
    if (flow) {
      if (flow.state.phase === 'prompt') this.refreshPrompt(flow)
      return this.emit()
    }
    const until = this.dismissedUntil.get(info.profile)
    if (until !== undefined && this.now() < until) return this.emit() // 刚选过"稍后 / 忽略"：只显示左栏标记
    this.openPrompt(info.profile)
  }

  private candidatesOf(profile: string): { candidates: string[]; defaultRunner?: string; sessions: string[] } {
    const all = this.sessionsOf(profile)
    const needing = all.filter((s) => this.auth.has(s.name)).map((s) => s.name)
    return { candidates: all.map((s) => s.name), defaultRunner: pickRunner(all, needing), sessions: needing }
  }

  private openPrompt(profile: string): void {
    const c = this.candidatesOf(profile)
    this.flows.set(profile, { state: { profile, phase: 'prompt', failures: [], ...c } })
    this.emit()
  }

  private refreshPrompt(flow: Flow): void {
    Object.assign(flow.state, this.candidatesOf(flow.state.profile))
  }

  /** 会话状态变化：重启 / 停止的会话清除需要登录标记；恢复观察中记录状态变化与"忙→闲"。 */
  /** 是否有进行中的登录流程（等待登录 / 验证 / 恢复会话）：轮询据此临时加快 */
  isBusy(): boolean {
    for (const f of this.flows.values()) if (f.state.phase === 'waiting' || f.state.phase === 'verifying' || f.state.phase === 'recovering') return true
    return false
  }

  /** 登录流程涉及的会话（等待登录的执行会话、恢复观察中的会话）：需要保持终端挂载（TK-116）。 */
  activeSessions(): string[] {
    const out: string[] = []
    for (const f of this.flows.values()) {
      if (f.state.phase === 'waiting' && f.state.runner) out.push(f.state.runner)
      if (f.watches) out.push(...f.watches.keys())
    }
    return out
  }

  onSessions(): void {
    let changed = false
    for (const s of this.deps.listSessions()) {
      if (this.auth.has(s.name) && (s.status === 'starting' || s.status === 'offline')) {
        this.auth.delete(s.name)
        this.tails.delete(s.name)
        changed = true
      }
      const watch = this.flows.get(s.profile)?.watches?.get(s.name)
      if (watch && !watch.done) {
        const wasBusy = watch.sawBusy
        if (s.status === 'busy') watch.sawBusy = true
        if (s.status !== 'idle' || wasBusy) watch.sawChange = true
        if (s.status === 'idle' && wasBusy && !watch.error) {
          this.settle(s.profile, s.name, 'ok') // 一轮工作做完且没再出现认证错误：提前判定恢复
          changed = true
        }
      }
    }
    // 没有会话需要登录了：关掉 prompt（已被用户或重启处理）。
    for (const [profile, flow] of this.flows) {
      if (flow.state.phase === 'prompt') {
        this.refreshPrompt(flow)
        if (flow.state.sessions.length === 0) {
          this.flows.delete(profile)
          changed = true
        }
      }
    }
    if (changed) this.emit()
  }

  // ---- 用户操作 ----

  async act(a: LoginAction): Promise<void> {
    const flow = this.flows.get(a.profile)
    switch (a.action) {
      case 'start': {
        if (!flow || (flow.state.phase !== 'prompt' && flow.state.phase !== 'failed')) return
        if (!this.sessionsOf(a.profile).some((s) => s.name === a.runner)) throw new Error(`会话 ${a.runner} 不属于 profile ${a.profile}`)
        return this.startLogin(flow, a.runner)
      }
      case 'later':
      case 'ignore': {
        if (!flow || (flow.state.phase !== 'prompt' && flow.state.phase !== 'failed')) return
        this.end(a.profile)
        this.dismissedUntil.set(a.profile, this.now() + (this.deps.dismissMs ?? DISMISS_MS))
        this.deps.log('info', `登录提示已${a.action === 'later' ? '推后' : '忽略'}（profile：${a.profile}）`)
        return this.emit()
      }
      case 'cancel': {
        if (!flow || flow.state.phase !== 'waiting') return
        this.end(a.profile)
        this.deps.log('info', `已取消登录（profile：${a.profile}）`)
        return this.emit()
      }
      case 'relogin': {
        if (!flow || flow.state.phase !== 'failed') return
        this.clearFlow(flow)
        this.openPrompt(a.profile)
        return
      }
      case 'restart': {
        if (!flow || flow.state.phase !== 'failed') return
        const names = flow.state.failures.length > 0 ? flow.state.failures.map((f) => f.session) : flow.state.sessions
        this.end(a.profile)
        for (const n of names) this.auth.delete(n)
        this.deps.log('info', `重启仍未恢复的会话：${names.join('、')}`)
        this.emit()
        await this.deps.restartSessions(names)
        return
      }
    }
  }

  private startLogin(flow: Flow, runner: string): void {
    const { profile } = flow.state
    this.clearFlow(flow)
    const deadline = this.now() + (this.deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS)
    const next: Flow = { state: { ...flow.state, phase: 'waiting', runner, deadline, failures: [], message: undefined } }
    this.flows.set(profile, next)
    next.timer = this.setTimer(() => this.loginTimedOut(profile), this.deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS)
    this.deps.log('info', `开始登录（profile：${profile}，执行会话：${runner}）`)
    this.emit()
    try {
      this.deps.write(runner, '/login\r')
    } catch (e) {
      this.fail(profile, `向 ${runner} 的终端写入 /login 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private loginTimedOut(profile: string): void {
    const flow = this.flows.get(profile)
    if (!flow || flow.state.phase !== 'waiting') return
    this.fail(profile, `登录超时（${(this.deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS) / 60_000} 分钟内没有看到登录成功）`)
  }

  // ---- 验证 ----

  private async loginSucceeded(profile: string): Promise<void> {
    const flow = this.flows.get(profile)
    if (!flow || flow.state.phase !== 'waiting') return
    this.clearFlow(flow)
    flow.state.phase = 'verifying'
    this.deps.log('info', `登录成功，正在验证凭据（profile：${profile}）`)
    this.emit()
    let probe: { ok: boolean; detail?: string }
    try {
      probe = await this.deps.probe(profile)
    } catch (e) {
      probe = { ok: false, detail: e instanceof Error ? e.message : String(e) }
    }
    if (this.flows.get(profile) !== flow) return // 期间被取消 / 重置
    if (!probe.ok) return this.fail(profile, `凭据探测失败：${probe.detail ?? '未知错误'}`)
    this.deps.log('info', `凭据有效，通知各会话继续（profile：${profile}）`)
    this.recover(flow)
  }

  private recover(flow: Flow): void {
    const { profile } = flow.state
    const names = [...this.auth.keys()].filter((n) => this.infoOf(n)?.profile === profile)
    flow.state.phase = 'recovering'
    flow.state.sessions = names
    flow.state.failures = []
    flow.watches = new Map(names.map((n) => [n, { sawOutput: false, sawChange: false, sawBusy: false }]))
    for (const n of names) this.tails.set(n, '')
    this.emit()
    if (names.length === 0) return this.finishRecovery(profile)
    for (const n of names) this.deps.inject(n, RECOVERY_MESSAGE)
    flow.timer = this.setTimer(() => this.recoveryDeadline(profile), this.deps.recoverMs ?? RECOVER_MS)
  }

  private recoveryDeadline(profile: string): void {
    const flow = this.flows.get(profile)
    if (!flow?.watches) return
    for (const [n, w] of flow.watches) {
      if (w.done) continue
      this.settle(profile, n, !w.error && (w.sawOutput || w.sawChange) ? 'ok' : 'fail', w.error ?? '2 分钟内没有任何响应')
    }
  }

  private settle(profile: string, session: string, result: 'ok' | 'fail', detail?: string): void {
    const flow = this.flows.get(profile)
    const w = flow?.watches?.get(session)
    if (!flow || !w || w.done) return
    w.done = result
    if (result === 'ok') {
      this.auth.delete(session)
      this.deps.log('info', `会话 ${session} 已恢复`)
    } else {
      flow.state.failures.push({ session, detail: detail ?? w.error ?? '仍需登录' })
      this.deps.log('error', `会话 ${session} 登录后仍未恢复：${detail ?? w.error ?? '仍需登录'}`)
    }
    if ([...(flow.watches?.values() ?? [])].every((x) => x.done)) this.finishRecovery(profile)
  }

  private finishRecovery(profile: string): void {
    const flow = this.flows.get(profile)
    if (!flow) return
    this.clearFlow(flow)
    if (flow.state.failures.length === 0) {
      this.flows.delete(profile)
      this.deps.log('info', `登录流程完成：全部会话已恢复（profile：${profile}）`)
    } else {
      flow.state.phase = 'failed'
      flow.state.message = `${flow.state.failures.length} 个会话登录后仍未恢复`
      flow.watches = undefined
    }
    this.emit()
  }

  private fail(profile: string, message: string): void {
    const flow = this.flows.get(profile)
    if (!flow) return
    this.clearFlow(flow)
    flow.state.phase = 'failed'
    flow.state.message = message
    flow.state.failures = []
    flow.watches = undefined
    Object.assign(flow.state, { sessions: this.candidatesOf(profile).sessions })
    this.deps.log('error', `登录失败（profile：${profile}）：${message}`)
    this.emit()
  }

  private clearFlow(flow: Flow): void {
    this.clearTimer(flow.timer)
    flow.timer = undefined
  }

  private end(profile: string): void {
    const flow = this.flows.get(profile)
    if (flow) this.clearFlow(flow)
    this.flows.delete(profile)
  }

  dispose(): void {
    for (const f of this.flows.values()) this.clearFlow(f)
  }
}
