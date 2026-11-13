import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { IPC_PUSH, type CreateProjectOptions, type CreateProjectResult, type SessionAction } from '../shared/ipc'
import { GitSetupError } from './git/gitService'
import type {
  Discussion,
  DiscussionStatus,
  EventKind,
  FlagshipEvent,
  ProjectConfig,
  SessionRuntime,
  Task
} from '../shared/types'
import { tokenMatches, writeMcpConfig, type ToolContext } from './mcp/mcpServer'
import type { AppPaths } from './paths'
import { createProject, sessionNamesOf } from './project/createProject'
import { initialPromptFor, promptFilePath, writePromptFiles, type PromptVars } from './project/prompts'
import { TriageBridge } from './project/triageBridge'
import { createClaudeCli, resolveClaudeBinary, type ClaudeCli } from './session/claudeCli'
import { cleanEnv } from './session/envProfile'
import { buildSessionEnv } from './session/loginEnv'
import { PtyHub, type PtyProcess } from './session/ptyHub'
import { SessionManager } from './session/sessionManager'
import { writeFileAtomic } from './store/atomicFile'
import { BoardStore } from './store/boardStore'
import { EventLog } from './store/eventLog'
import { ProjectStore, defaultWorktreeRoot, validateSlug } from './store/projectStore'

/** 数据目录下 settings.json 的可选项（R9）。 */
export interface AppSettings {
  claudePath?: string
  mcpPort?: number
  /**
   * 覆盖/追加注入每个会话 `--settings` env 的固定条目（默认来自登录 shell 的 PATH/LANG/代理）。
   * 只放非敏感值：ANTHROPIC_* / CLAUDE_*（属于 env profile）与名称含 TOKEN/SECRET/KEY/PASSWORD 的键会被拒绝。
   */
  sessionEnv?: Record<string, string>
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN_SESSION_ENV_RE = /^(ANTHROPIC_|CLAUDE_)|TOKEN|SECRET|KEY|PASSWORD/i

function parseSessionEnv(file: string, v: unknown): Record<string, string> | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${file} 中 sessionEnv 必须是对象`)
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v)) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`${file} 中 sessionEnv 的键 ${k} 不是合法的环境变量名`)
    if (FORBIDDEN_SESSION_ENV_RE.test(k)) throw new Error(`${file} 中 sessionEnv 不允许键 ${k}（只能放非敏感配置）`)
    if (typeof val !== 'string') throw new Error(`${file} 中 sessionEnv.${k} 必须是字符串`)
    out[k] = val
  }
  return out
}

/** 同步读取 settings.json（启动早期、app ready 之前调用）；不存在返回 {}，格式错误抛出。 */
export function loadSettings(dataDir: string): AppSettings {
  const file = join(dataDir, 'settings.json')
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`解析 ${file} 失败（JSON 损坏）：${errMsg(e)}`, { cause: e })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${file} 必须是 JSON 对象`)
  const { claudePath, mcpPort, sessionEnv } = parsed as Record<string, unknown>
  if (claudePath !== undefined && (typeof claudePath !== 'string' || claudePath === '')) {
    throw new Error(`${file} 中 claudePath 必须是非空字符串`)
  }
  if (mcpPort !== undefined && (typeof mcpPort !== 'number' || !Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535)) {
    throw new Error(`${file} 中 mcpPort 必须是 1-65535 的整数`)
  }
  return { claudePath, mcpPort, sessionEnv: parseSessionEnv(file, sessionEnv) }
}

export type PtySpawner = (
  file: string,
  args: string[],
  opts: { cwd: string; cols: number; rows: number; env: Record<string, string> }
) => PtyProcess

export interface AppControllerDeps {
  paths: AppPaths
  settings: AppSettings
  /** main → renderer 推送 */
  push: (channel: string, ...args: unknown[]) => void
  /** node-pty 的 spawn（只在 main 中加载 node-pty） */
  spawnPty: PtySpawner
  /** 已叠加登录 shell PATH/LANG/代理的基础环境（loginEnv.mergeLoginEnv）；默认 process.env */
  baseEnv?: NodeJS.ProcessEnv
}

interface ProjectContext {
  cfg: ProjectConfig
  dir: string
  sessionNames: Record<string, string>
  triageName: string
  events: EventLog
  board: BoardStore
  sessions: SessionManager
  bridge: TriageBridge
  lastBridgeError?: string
}

const USER = 'user'
const MAX_APP_ERRORS = 50
const APP_EVENT_ACTOR = 'flagship'
const ALIVE: ReadonlySet<SessionRuntime['status']> = new Set(['busy', 'idle', 'waiting'])
const BOARD_KINDS: ReadonlySet<EventKind> = new Set([
  'discussion_created',
  'discussion_replied',
  'discussion_status',
  'task_created',
  'task_updated',
  'merge_requested',
  'merge_result'
])

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 主进程业务组装：当前打开的项目、会话、看板、PTY、TriageBridge，以及 MCP 的会话鉴权。 */
export class AppController {
  readonly ptyHub: PtyHub
  private readonly store: ProjectStore
  private readonly stateFile: string
  private active: ProjectContext | undefined
  private cliInstance: ClaudeCli | undefined
  private binary: string | undefined
  /** 打开/创建项目串行执行 */
  private opChain: Promise<unknown> = Promise.resolve()
  private readonly appErrors: string[] = []
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly sessionEnv: Record<string, string>

  constructor(private readonly deps: AppControllerDeps) {
    this.baseEnv = deps.baseEnv ?? process.env
    const sessionEnv = buildSessionEnv(this.baseEnv, deps.settings.sessionEnv)
    this.sessionEnv = sessionEnv.env
    this.store = new ProjectStore(deps.paths)
    this.stateFile = join(deps.paths.dataDir, 'state.json')
    this.ptyHub = new PtyHub((req) => this.spawnAttach(req), { isAlive: (name, bgId) => this.isAlive(name, bgId) })
    this.ptyHub.on('data', (name, chunk) => deps.push(IPC_PUSH.ptyData, name, chunk))
    this.ptyHub.on('attached', (name) => {
      const ctx = this.active
      if (ctx && name === ctx.triageName) {
        ctx.lastBridgeError = undefined
        ctx.bridge.flush()
      }
    })
    for (const w of sessionEnv.warnings) this.reportAppError(w)
  }

  // ---- claude CLI ----

  private claudeBinary(): string {
    this.binary ??= resolveClaudeBinary({
      claudePath: this.deps.settings.claudePath,
      home: homedir(),
      pathEnv: this.baseEnv.PATH ?? ''
    })
    return this.binary
  }

  private cli(): ClaudeCli {
    this.cliInstance ??= createClaudeCli({ binary: this.claudeBinary(), baseEnv: this.baseEnv })
    return this.cliInstance
  }

  /** R8：以 claude agents 的实时结果判断存活，避免 attach 复活已停止的会话。 */
  private async isAlive(name: string, bgId: string): Promise<boolean> {
    if (!this.active || !Object.values(this.active.sessionNames).includes(name)) return false
    const alive = await this.cli().listAlive()
    return alive.some((a) => a.name === name && a.id === bgId)
  }

  private spawnAttach(req: { name: string; bgId: string; cols: number; rows: number }): PtyProcess {
    const rt = this.active?.sessions.list().find((r) => r.name === req.name)
    if (!rt?.cwd) throw new Error(`会话 ${req.name} 的工作目录未知`)
    // 最小环境（baseEnv 已含登录 shell 的 PATH/LANG）；attach 输出给 xterm.js 渲染，固定 TERM。
    const env = { ...cleanEnv(this.baseEnv), TERM: 'xterm-256color' }
    return this.deps.spawnPty(this.claudeBinary(), ['attach', req.bgId], { cwd: rt.cwd, cols: req.cols, rows: req.rows, env })
  }

  // ---- 项目上下文 ----

  private promptVarsOf(cfg: ProjectConfig): PromptVars {
    return {
      slug: cfg.slug,
      sessionNames: sessionNamesOf(this.deps.paths, cfg),
      mainBranch: cfg.mainBranch,
      goal: cfg.goal,
      envProfiles: Object.fromEntries(cfg.sessions.map((s) => [s.role, s.envProfile]))
    }
  }

  private buildContext(cfg: ProjectConfig): ProjectContext {
    const { paths } = this.deps
    const dir = paths.projectDir(cfg.slug)
    const sessionNames = sessionNamesOf(paths, cfg)
    const triageName = sessionNames['triage']
    if (!triageName) throw new Error(`项目 ${cfg.slug} 缺少 triage 会话`)
    const events = new EventLog(dir)
    events.on('listenerError', (err, e) => {
      console.error(`[事件] 事件 #${e.seq}（${e.kind}）的监听器出错：`, errMsg(err))
    })
    const board = new BoardStore(dir, events)
    const sessions = new SessionManager({
      cli: this.cli(),
      events,
      paths,
      project: cfg,
      writeMcpConfig: (sessionName, token) =>
        writeMcpConfig(dir, { port: paths.mcpPort, project: cfg.slug, session: sessionName, token }),
      promptFileFor: (role) => promptFilePath(dir, role),
      initialPromptFor,
      sessionEnv: this.sessionEnv
    })
    const bridge = new TriageBridge({
      write: (name, text) => this.ptyHub.write(name, text),
      triageName,
      getStatus: () => sessions.list().find((r) => r.name === triageName)?.status,
      // attach 刚 spawn 时尚未进入 bracketed paste，注入会丢失回车；就绪后 PtyHub 发 'attached' 再 flush。
      isReady: () => this.ptyHub.isReady(triageName),
      // 回调只会在构造完成之后触发，此时 ctx 已初始化。
      onError: (e) => this.onBridgeError(ctx, e)
    })
    const ctx: ProjectContext = { cfg, dir, sessionNames, triageName, events, board, sessions, bridge }
    return ctx
  }

  private onBridgeError(ctx: ProjectContext, e: unknown): void {
    const msg = errMsg(e)
    console.error(`[TriageBridge] 向 ${ctx.triageName} 注入消息失败（已保留在队列中，稍后重试）：`, msg)
    if (msg === ctx.lastBridgeError) return
    ctx.lastBridgeError = msg
    ctx.events
      .append({ actor: APP_EVENT_ACTOR, kind: 'error', ref: ctx.triageName, text: `向 ${ctx.triageName} 注入消息失败（已保留在队列中，稍后重试）：${msg}` })
      .catch((err: unknown) => console.error('[TriageBridge] 写入 error 事件失败：', errMsg(err)))
  }

  private deactivate(): void {
    const old = this.active
    if (!old) return
    this.active = undefined
    old.sessions.stopPolling()
    old.sessions.removeAllListeners('change')
    old.sessions.removeAllListeners('polled')
    old.events.removeAllListeners('event')
    for (const name of Object.values(old.sessionNames)) this.ptyHub.detach(name)
  }

  private activate(ctx: ProjectContext): void {
    this.deactivate()
    this.active = ctx
    ctx.events.on('event', (e: FlagshipEvent) => {
      this.deps.push(IPC_PUSH.event, e)
      if (BOARD_KINDS.has(e.kind)) this.deps.push(IPC_PUSH.boardChanged)
    })
    ctx.sessions.on('change', (list: SessionRuntime[]) => {
      if (this.active !== ctx) return
      this.deps.push(IPC_PUSH.sessions, list)
      this.syncPty(ctx, list)
      ctx.bridge.flush()
    })
    // 每个轮询周期都补一次挂载与注入：状态稳定（不发 'change'）时也能从瞬时失败中恢复。
    ctx.sessions.on('polled', () => {
      if (this.active !== ctx) return
      this.syncPty(ctx, ctx.sessions.list())
      ctx.bridge.flush()
    })
    this.deps.push(IPC_PUSH.projectChanged, ctx.cfg)
    this.deps.push(IPC_PUSH.sessions, ctx.sessions.list())
  }

  /** 存活会话保持挂载；停止/失败的会话断开（重连前 PtyHub 仍会再次确认存活）。 */
  private syncPty(ctx: ProjectContext, list: SessionRuntime[]): void {
    if (this.active !== ctx) return
    for (const rt of list) {
      if (ALIVE.has(rt.status) && rt.bgId) this.ptyHub.ensure(rt.name, rt.bgId)
      else if (rt.status === 'offline' || rt.status === 'failed') this.ptyHub.detach(rt.name)
    }
  }

  /** 对账（关联存活会话、启动缺失会话）后开始轮询并挂载终端；对账失败仍轮询，错误向上抛出。 */
  private async startTeam(ctx: ProjectContext): Promise<void> {
    try {
      await ctx.sessions.reconcile()
    } finally {
      if (this.active === ctx) {
        ctx.sessions.startPolling()
        this.syncPty(ctx, ctx.sessions.list())
      }
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn)
    this.opChain = run.catch(() => undefined)
    return run
  }

  private async saveLastProject(slug: string): Promise<void> {
    await writeFileAtomic(this.stateFile, `${JSON.stringify({ lastProject: slug }, null, 2)}\n`)
  }

  private requireActive(): ProjectContext {
    if (!this.active) throw new Error('尚未打开项目')
    return this.active
  }

  private requireSessionName(name: string): ProjectContext {
    const ctx = this.requireActive()
    if (!Object.values(ctx.sessionNames).includes(name)) throw new Error(`会话 ${name} 不属于当前项目`)
    return ctx
  }

  // ---- 对 IPC 暴露的操作（参数已由 ipc.ts 校验类型） ----

  defaultWorktreeRoot(repo: string): string {
    return defaultWorktreeRoot(repo, this.deps.paths.isDev)
  }

  listProjects(): Promise<ProjectConfig[]> {
    return this.store.list()
  }

  /** 失败以结构化结果返回（Electron IPC 会丢掉 Error 的自定义字段，界面需要 code 判断是否询问创建分支）。 */
  createProject(cfg: ProjectConfig, opts?: CreateProjectOptions): Promise<CreateProjectResult> {
    return this.serial(async (): Promise<CreateProjectResult> => {
     try {
      validateSlug(cfg.slug)
      const ctx = this.buildContext(cfg)
      await createProject(cfg, {
        paths: this.deps.paths,
        store: this.store,
        boardFor: () => ctx.board,
        // 全部校验、保存与提示词写出成功后才切换到新项目并启动团队。
        sessionsFor: () => ({
          reconcile: async () => {
            this.activate(ctx)
            await this.saveLastProject(cfg.slug)
            await this.startTeam(ctx)
          }
        })
      }, opts)
      return { ok: true }
     } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (e instanceof GitSetupError) return { ok: false, code: e.code, branch: e.branch, message }
      // 非预期失败：记录堆栈便于排查（错误对象不含令牌等敏感值）。
      console.error(`[项目] 创建项目 ${cfg.slug} 失败：`, e instanceof Error ? (e.stack ?? message) : message)
      return { ok: false, message }
     }
    })
  }

  openProject(slug: string): Promise<void> {
    return this.serial(async () => {
      validateSlug(slug)
      if (this.active?.cfg.slug === slug) return
      const cfg = await this.store.get(slug)
      if (!cfg) throw new Error(`项目 ${slug} 不存在`)
      const ctx = this.buildContext(cfg)
      // 提示词须在对账（可能启动会话）之前写出。
      await writePromptFiles(
        ctx.dir,
        cfg.sessions.map((s) => s.role),
        this.promptVarsOf(cfg)
      )
      this.activate(ctx)
      await this.saveLastProject(slug)
      await this.startTeam(ctx)
    })
  }

  /** 启动时打开上次的项目；失败只记录日志（界面仍可列出/切换项目）。 */
  async openLastProject(): Promise<void> {
    let slug: unknown
    try {
      slug = (JSON.parse(await readFile(this.stateFile, 'utf8')) as { lastProject?: unknown }).lastProject
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[项目] 读取 ${this.stateFile} 失败：`, errMsg(e))
      return
    }
    if (typeof slug !== 'string') return
    try {
      await this.openProject(slug)
      console.log(`[项目] 已打开上次的项目 ${slug}`)
    } catch (e) {
      this.reportAppError(`打开上次的项目 ${slug} 失败：${errMsg(e)}`)
    }
  }

  /** 应用级错误：记录日志、保留最近若干条供界面拉取，并推送给 renderer。 */
  reportAppError(message: string): void {
    console.error(`[应用] ${message}`)
    this.appErrors.push(message)
    if (this.appErrors.length > MAX_APP_ERRORS) this.appErrors.shift()
    this.deps.push(IPC_PUSH.appError, message)
  }

  async getCurrentProject(): Promise<ProjectConfig | null> {
    return this.active?.cfg ?? null
  }

  async listAppErrors(): Promise<string[]> {
    return [...this.appErrors]
  }

  async getSessions(): Promise<SessionRuntime[]> {
    return this.active?.sessions.list() ?? []
  }

  async sessionAction(role: string, action: SessionAction): Promise<void> {
    const ctx = this.requireActive()
    if (!ctx.cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
    await ctx.sessions[action](role)
  }

  async ptySnapshot(name: string): Promise<string> {
    this.requireSessionName(name)
    return this.ptyHub.snapshot(name)
  }

  async ptyWrite(name: string, data: string): Promise<void> {
    this.requireSessionName(name)
    this.ptyHub.write(name, data)
  }

  async ptyResize(name: string, cols: number, rows: number): Promise<void> {
    this.requireSessionName(name)
    this.ptyHub.resize(name, cols, rows)
  }

  listEvents(afterSeq?: number): Promise<FlagshipEvent[]> {
    return this.requireActive().events.list(afterSeq)
  }

  listDiscussions(): Promise<Discussion[]> {
    return this.requireActive().board.listDiscussions()
  }

  listTasks(): Promise<Task[]> {
    return this.requireActive().board.listTasks()
  }

  async replyDiscussion(id: string, body: string, status?: DiscussionStatus): Promise<void> {
    const ctx = this.requireActive()
    const d = await ctx.board.replyDiscussion(id, USER, body, status)
    ctx.bridge.discussionReplied(d, body)
  }

  async setDiscussionStatus(id: string, status: DiscussionStatus): Promise<void> {
    await this.requireActive().board.setDiscussionStatus(id, USER, status)
  }

  async sendUserInput(text: string): Promise<void> {
    const ctx = this.requireActive()
    await ctx.events.append({ actor: USER, kind: 'user_input', text })
    ctx.bridge.userInput(text)
  }

  // ---- MCP 鉴权（R3） ----

  resolveMcp(project: string, session: string, token: string): ToolContext | undefined {
    const ctx = this.active
    if (!ctx || ctx.cfg.slug !== project) return undefined
    if (!Object.values(ctx.sessionNames).includes(session)) return undefined
    const expected = ctx.sessions.tokenFor(session)
    if (!expected || !tokenMatches(expected, token)) return undefined
    return {
      project: ctx.cfg,
      session,
      sessionNames: ctx.sessionNames,
      board: ctx.board,
      events: ctx.events,
      sessions: ctx.sessions
    }
  }

  /** 退出时：停止轮询、结束全部 attach 进程（不停止 claude 后台会话）。 */
  dispose(): void {
    this.deactivate()
    this.ptyHub.dispose()
  }
}
