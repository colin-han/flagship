import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentListEntry, ProjectConfig, SessionConfig, SessionRuntime, SessionStatus } from '../../shared/types'
import { ensureWorktree as realEnsureWorktree, resolveSessionCwd as realResolveSessionCwd } from '../git/gitService'
import type { AppPaths } from '../paths'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { EventLog } from '../store/eventLog'
import type { ClaudeCli } from './claudeCli'
import { BUILTIN_PROFILES, type StartSpec } from './envProfile'
import { ensureTrusted as realEnsureTrusted } from './trust'

export interface SessionRecord {
  sessionId?: string
  bgId?: string
  cwd: string
  token: string
}

export interface SessionManagerDeps {
  cli: ClaudeCli
  events: EventLog
  paths: AppPaths
  project: ProjectConfig
  writeMcpConfig: (sessionName: string, token: string) => Promise<string>
  promptFileFor: (role: string) => string
  initialPromptFor: (role: string) => string
  pollMs?: number
  git?: {
    resolveSessionCwd: typeof realResolveSessionCwd
    ensureWorktree: typeof realEnsureWorktree
  }
  ensureTrusted?: (dir: string) => Promise<void>
}

export type EnvReport = { model: string; env: Record<string, 'set' | 'empty' | 'unset'> }

const ACTOR = 'flagship'
/** start() 之后会话出现在 listAlive 之前允许停留在 starting 的最长时间。 */
const START_GRACE_MS = 30_000
const QUIET: ReadonlySet<SessionStatus> = new Set(['busy', 'idle'])

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function mapStatus(raw: string | undefined): SessionStatus {
  if (raw === 'busy' || raw === 'idle' || raw === 'waiting') return raw
  return 'starting'
}

export class SessionManager extends EventEmitter {
  private readonly deps: SessionManagerDeps
  private readonly sessions = new Map<string, SessionRuntime>() // key: role
  private records: Record<string, SessionRecord> = {}
  private recordsLoaded = false
  private readonly startedAt = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | undefined
  private polling = false
  private lastPollError: string | undefined
  private readonly sessionsFile: string
  private readonly lockFile: string

  constructor(deps: SessionManagerDeps) {
    super()
    this.deps = deps
    const dir = deps.paths.projectDir(deps.project.slug)
    this.sessionsFile = join(dir, 'sessions.json')
    this.lockFile = join(dir, 'sessions.lock')
    for (const s of deps.project.sessions) {
      this.sessions.set(s.role, {
        name: this.nameOf(s.role),
        role: s.role,
        model: s.model,
        cwd: '',
        status: 'offline'
      })
    }
  }

  private nameOf(role: string): string {
    return this.deps.paths.sessionName(this.deps.project.slug, role)
  }

  private configOf(role: string): SessionConfig {
    const cfg = this.deps.project.sessions.find((s) => s.role === role)
    if (!cfg) throw new Error(`未知的会话角色：${role}`)
    return cfg
  }

  private runtimeOf(role: string): SessionRuntime {
    const rt = this.sessions.get(role)
    if (!rt) throw new Error(`未知的会话角色：${role}`)
    return rt
  }

  list(): SessionRuntime[] {
    return [...this.sessions.values()].map((s) => ({ ...s }))
  }

  tokenFor(name: string): string | undefined {
    return this.records[name]?.token
  }

  private emitChange(): void {
    this.emit('change', this.list())
  }

  private logEvent(kind: 'session_started' | 'session_status' | 'session_env_mismatch' | 'error', name: string, text: string): Promise<unknown> {
    return this.deps.events.append({ actor: ACTOR, kind, ref: name, text })
  }

  // ---- sessions.json ----

  private async readRecords(): Promise<Record<string, SessionRecord>> {
    let text: string
    try {
      text = await readFile(this.sessionsFile, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw e
    }
    try {
      return JSON.parse(text) as Record<string, SessionRecord>
    } catch (e) {
      throw new Error(`解析 ${this.sessionsFile} 失败（JSON 损坏）：${errMsg(e)}`, { cause: e })
    }
  }

  private async loadRecords(): Promise<void> {
    if (this.recordsLoaded) return
    this.records = await this.readRecords()
    this.recordsLoaded = true
  }

  /** 在锁内读-改-写 sessions.json 的单条记录。 */
  private async updateRecord(name: string, fn: (prev: SessionRecord | undefined) => SessionRecord): Promise<SessionRecord> {
    return withLock(this.lockFile, async () => {
      const all = await this.readRecords()
      const next = fn(all[name])
      all[name] = next
      await writeFileAtomic(this.sessionsFile, JSON.stringify(all, null, 2) + '\n')
      this.records = all
      this.recordsLoaded = true
      return next
    })
  }

  // ---- lifecycle ----

  async reconcile(): Promise<void> {
    await this.loadRecords()
    let alive: AgentListEntry[]
    try {
      alive = await this.deps.cli.listAlive()
    } catch (e) {
      // 无法确认哪些会话存活时不能盲目启动（会产生重复会话），响亮失败。
      await this.logEvent('error', 'sessions', `对账失败，无法读取会话列表：${errMsg(e)}`).catch(() => undefined)
      throw e
    }
    const byName = new Map(alive.map((a) => [a.name, a]))
    for (const cfg of this.deps.project.sessions) {
      const name = this.nameOf(cfg.role)
      const entry = byName.get(name)
      if (!entry) {
        await this.start(cfg.role)
        continue
      }
      const rt = this.runtimeOf(cfg.role)
      rt.bgId = entry.id
      rt.sessionId = entry.sessionId
      rt.cwd = entry.cwd
      rt.status = mapStatus(entry.status)
      rt.error = undefined
      const prev = this.records[name]
      if (!prev?.token) {
        await this.logEvent('error', name, `会话 ${name} 已在运行但缺少 MCP 令牌记录，请重启该会话`).catch(() => undefined)
      }
      if (prev && (prev.bgId !== entry.id || prev.sessionId !== entry.sessionId)) {
        await this.updateRecord(name, (p) => ({ ...(p as SessionRecord), bgId: entry.id, sessionId: entry.sessionId }))
      }
      this.emitChange()
    }
  }

  async start(role: string): Promise<void> {
    const cfg = this.configOf(role)
    const rt = this.runtimeOf(role)
    const name = rt.name
    rt.status = 'starting'
    rt.error = undefined
    this.emitChange()
    try {
      await this.loadRecords()
      const profile = BUILTIN_PROFILES[cfg.envProfile]
      if (!profile) throw new Error(`未知的 env profile：${cfg.envProfile}（会话 ${name}）`)

      const git = this.deps.git ?? { resolveSessionCwd: realResolveSessionCwd, ensureWorktree: realEnsureWorktree }
      const ensureTrusted = this.deps.ensureTrusted ?? ((d: string) => realEnsureTrusted(d))
      const resolved = await git.resolveSessionCwd(this.deps.project, cfg)
      if (cfg.cwd === 'repo') {
        await ensureTrusted(this.deps.project.repoPath)
      } else {
        await git.ensureWorktree(this.deps.project.repoPath, resolved.dir, {
          branch: resolved.branch ?? this.deps.project.mainBranch,
          createFrom: resolved.createFrom
        })
        await ensureTrusted(resolved.dir)
      }
      rt.cwd = resolved.dir

      const token = this.records[name]?.token ?? randomBytes(32).toString('hex')
      const rec = await this.updateRecord(name, (prev) => ({ ...prev, cwd: resolved.dir, token: prev?.token ?? token }))
      const mcpConfigPath = await this.deps.writeMcpConfig(name, rec.token)
      const spec: StartSpec = {
        name,
        model: cfg.model,
        cwd: resolved.dir,
        mcpConfigPath,
        promptFile: this.deps.promptFileFor(role),
        profile,
        initialPrompt: this.deps.initialPromptFor(role),
        resumeSessionId: rec.sessionId
      }
      const { bgId } = await this.deps.cli.start(spec)
      rt.bgId = bgId
      this.startedAt.set(role, Date.now())
      await this.updateRecord(name, (prev) => ({ ...(prev as SessionRecord), bgId }))
      await this.logEvent('session_started', name, `会话 ${name} 已启动${rec.sessionId ? '（恢复）' : ''}`)
    } catch (e) {
      rt.status = 'failed'
      rt.error = errMsg(e)
      await this.logEvent('error', name, `会话 ${name} 启动失败：${errMsg(e)}`).catch(() => undefined)
    }
    this.emitChange()
  }

  async stop(role: string): Promise<void> {
    const rt = this.runtimeOf(role)
    try {
      await this.deps.cli.stop(rt.name)
    } catch (e) {
      rt.error = errMsg(e)
      await this.logEvent('error', rt.name, `停止会话 ${rt.name} 失败：${errMsg(e)}`).catch(() => undefined)
      this.emitChange()
      throw e
    }
    this.startedAt.delete(role)
    rt.status = 'offline'
    rt.bgId = undefined
    rt.error = undefined
    await this.logEvent('session_status', rt.name, `会话 ${rt.name} 已停止（offline）`)
    this.emitChange()
  }

  async restart(role: string): Promise<void> {
    await this.stop(role)
    await this.start(role)
  }

  // ---- polling ----

  startPolling(): void {
    if (this.timer) return
    const ms = this.deps.pollMs ?? 2000
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, ms)
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  private async pollOnce(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      await this.loadRecords()
      let alive: AgentListEntry[]
      try {
        alive = await this.deps.cli.listAlive()
      } catch (e) {
        const msg = errMsg(e)
        if (msg !== this.lastPollError) {
          this.lastPollError = msg
          await this.logEvent('error', 'sessions', `轮询会话状态失败：${msg}`)
        }
        return
      }
      this.lastPollError = undefined
      const byName = new Map(alive.map((a) => [a.name, a]))
      let changed = false
      for (const [role, rt] of this.sessions) {
        const entry = byName.get(rt.name)
        const before = rt.status
        let next: SessionStatus
        if (entry) {
          next = mapStatus(entry.status)
          if (rt.bgId !== entry.id || rt.sessionId !== entry.sessionId) {
            rt.bgId = entry.id
            rt.sessionId = entry.sessionId
            changed = true
            await this.updateRecord(rt.name, (p) => ({ ...(p as SessionRecord), bgId: entry.id, sessionId: entry.sessionId }))
          }
          if (rt.cwd !== entry.cwd && rt.cwd === '') rt.cwd = entry.cwd
          if (next !== 'starting') this.startedAt.delete(role)
        } else if (before === 'failed') {
          continue
        } else if (before === 'starting' && Date.now() - (this.startedAt.get(role) ?? 0) < START_GRACE_MS) {
          continue
        } else {
          next = 'offline'
        }
        if (next !== before) {
          rt.status = next
          if (next === 'offline') rt.bgId = undefined
          changed = true
          if (!(QUIET.has(before) && QUIET.has(next))) {
            await this.logEvent('session_status', rt.name, `会话 ${rt.name} 状态：${before} → ${next}`)
          }
        }
      }
      if (changed) this.emitChange()
    } catch (e) {
      const msg = errMsg(e)
      if (msg !== this.lastPollError) {
        this.lastPollError = msg
        await this.logEvent('error', 'sessions', `轮询处理失败：${msg}`).catch(() => undefined)
      }
    } finally {
      this.polling = false
      this.emit('polled')
    }
  }

  // ---- env self-check ----

  recordHello(sessionName: string, report: EnvReport): { ok: boolean; mismatches: string[] } {
    const rt = [...this.sessions.values()].find((s) => s.name === sessionName)
    if (!rt) throw new Error(`未知的会话：${sessionName}`)
    const cfg = this.configOf(rt.role)
    const profile = BUILTIN_PROFILES[cfg.envProfile]
    if (!profile) throw new Error(`未知的 env profile：${cfg.envProfile}（会话 ${sessionName}）`)
    const mismatches: string[] = []
    for (const k of profile.clear) {
      const v = report.env[k]
      if (v !== 'empty' && v !== 'unset') mismatches.push(k)
    }
    for (const k of Object.keys(profile.set)) {
      if (report.env[k] !== 'set') mismatches.push(k)
    }
    const ok = mismatches.length === 0
    rt.envOk = ok
    if (!ok) {
      // 只列键名，不含任何值。
      void this.logEvent('session_env_mismatch', sessionName, `会话 ${sessionName} 环境自检不一致：${mismatches.join(', ')}`).catch(
        (e: unknown) => console.error('[SessionManager] 写入 session_env_mismatch 事件失败：', errMsg(e))
      )
    }
    this.emitChange()
    return { ok, mismatches }
  }
}
