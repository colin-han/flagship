import { randomBytes } from 'node:crypto'
import { denySecretsSettings } from '../session/oneShotClaude'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setupSlugOf } from '../../shared/projectDefaults'
import type { SetupRuntimeConfig } from './setupRuntime'
import setupPrompt from '../../../resources/setup/assistant.md?raw'
import { tokenMatches, writeMcpConfig } from '../mcp/mcpServer'
import { keepSecretsOffArgv } from '../session/settingsFile'
import { GitReader } from '../research/gitRead'
import { SETUP_MCP_PROJECT, type SetupCreateOptions, type SetupToolContext } from '../mcp/setupTools'
import type { CreateProjectResult, RepoSettingsReadView } from '../../shared/ipc'
import { settingsFileName } from '../../shared/projectSettingsFile'
import { applyChatEvent, buildSetupChatLog, emptyChat, StreamJsonParser, userInputLine, type ChatEvent, type ChatState, type SetupChatLog } from '../../shared/setupChat'
import {
  applyDraftOp,
  applyRepoFileToDraft,
  draftBlockReason,
  emptyDraft,
  restoreRepoFile,
  seedOfDraft,
  type DraftOp,
  type ProjectSeed,
  type SetupAssistantEndReason,
  type SetupAssistantStartResult,
  type SetupDraft,
  type SetupDraftSettings,
  type SetupSettingsPatch
} from '../../shared/setupDraft'

/** SIGTERM 后仍未退出时补发 SIGKILL 的等待时间。 */
export const KILL_GRACE_MS = 1000
/** 进程退出时附带的 stderr 尾部长度（给用户看出错原因） */
const STDERR_TAIL = 2000

/**
 * 助手会话可用的内置工具（只读）；不在这里的内置工具不可用。没有 Bash：claude 会直接执行 `git show` 这类只读命令，
 * 能读出已提交的密钥文件；git 历史走 MCP 的 git_* 工具。
 */
export const SETUP_TOOLS = ['Read', 'Glob', 'Grep']
/** 免询问直接放行的工具（只读 + 预览工具）；其余需要询问的操作在 print 模式下一律自动拒绝（--permission-prompts none） */
export const SETUP_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'mcp__flagship']
/** 助手会话禁用的写入类工具：只读仓库 */
export const SETUP_DENIED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree']

/** CLAUDE.md 不随设置自动加载，让助手自己读 */
const READ_CLAUDE_MD = '仓库根目录有 CLAUDE.md 的话先用 Read 读一下，当作项目资料参考。'

/** 开场时 app 代发的指令（不显示在聊天里）：让助手先读仓库、给出第一轮建议 */
export const SETUP_INITIAL_PROMPT =
  '（app 代发）用户刚选好这个仓库进入对话，界面已经显示过开场介绍。请先读一下仓库（README、目录结构、git_branches 查分支），用几句话说明你看到了什么，给出项目名称与主工作分支的建议并请用户确认，同时把已经能确定的内容写进右侧预览。' + READ_CLAUDE_MD

/**
 * 助手会话的 claude 参数（TK-478）：非交互的 stream-json 多轮会话——stdin 逐条写入用户消息，stdout 逐行输出事件。
 * resume = 进程意外退出后续上原会话（沿用同一会话名）。
 */
export function setupAssistantArgs(spec: { name: string; model?: string; settings?: string; mcpConfigPath: string; promptFile: string; resume?: string }): string[] {
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '-n',
    spec.name,
    ...(spec.model ? ['--model', spec.model] : []),
    '--tools',
    SETUP_TOOLS.join(','),
    '--permission-mode',
    'default',
    '--permission-prompts',
    'none',
    '--allowedTools',
    SETUP_ALLOWED_TOOLS.join(','),
    '--disallowedTools',
    SETUP_DENIED_TOOLS.join(','),
    '--mcp-config',
    spec.mcpConfigPath,
    '--strict-mcp-config',
    // 不加载个人与仓库设置：所选仓库可能是第三方的，它的放行规则和 hooks 不在助手里生效（CLAUDE.md 由助手自己读，见开场指令）
    '--setting-sources',
    '',
    '--settings',
    denySecretsSettings(spec.settings),
    '--append-system-prompt-file',
    spec.promptFile,
    ...(spec.resume ? ['--resume', spec.resume] : [])
  ]
}

/** 助手会话文件目录：`<数据目录>/setup/<id>/`（MCP 配置含 token，权限 600；结束即删除） */
export const setupDir = (dataDir: string, id: string): string => join(dataDir, 'setup', id)

export interface SetupFiles {
  mcpConfigPath: string
  promptFile: string
  /** `--settings` 里有密钥时写到这里 */
  settingsPath: string
}

/** 写出助手会话的 MCP 配置与提示词。 */
export async function prepareSetupFiles(dir: string, opts: { port: number; id: string; token: string }): Promise<SetupFiles> {
  const mcpConfigPath = await writeMcpConfig(dir, { port: opts.port, project: SETUP_MCP_PROJECT, session: opts.id, token: opts.token })
  const promptFile = join(dir, 'assistant.md')
  await writeFile(promptFile, setupPrompt)
  return { mcpConfigPath, promptFile, settingsPath: join(dir, 'settings.json') }
}

/** 助手进程（stdin 写入、stdout 逐块读出） */
export interface ChatProcess {
  write(data: string): void
  onStdout(cb: (chunk: string) => void): void
  onStderr(cb: (chunk: string) => void): void
  onExit(cb: (code: number | null) => void): void
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
}

type Timer = ReturnType<typeof setTimeout>

/** 信任检查结果（TK-490） */
export interface SetupTrustStatus {
  trusted: boolean
  detail?: string
}

/** 创建被「仓库未信任」拦下时的结果码与说明（界面与 setup_create 共用） */
export const NOT_TRUSTED_CODE = 'NOT_TRUSTED'
export const NOT_TRUSTED_MESSAGE = '仓库还没有被 Claude Code 信任：等待用户在界面上确认信任（聊天里的「去信任」卡片），确认前不能创建项目。'

export interface SetupAssistantDeps {
  /** 写出会话文件（MCP 配置、提示词） */
  prepare: (id: string, token: string) => Promise<SetupFiles>
  /**
   * 本次拉起所用的运行配置（TK-20：按系统默认 Model Profile 的 plan 槽位解析；每次拉起时重新求值），
   * awaitingNetwork 时不拉起、等网络确认后由下一条用户消息触发；缺省 = 不传 --model / --settings（行为同回退）。
   */
  runtime?: () => SetupRuntimeConfig
  /** 在仓库里拉起 claude（参数见 setupAssistantArgs） */
  spawn: (cwd: string, args: string[]) => ChatProcess
  /** 删除会话文件（取消 / 创建完成 / 窗口关闭时）；失败只记日志 */
  removeFiles: (id: string) => Promise<void>
  /** 助手会话名：每次启动唯一（跨 app 重启也不重复），成本归属按它统计 */
  sessionName: (id: string) => string
  /** 聊天事件（推送给界面） */
  onChat: (windowId: number, id: string, ev: ChatEvent) => void
  /** 助手结束（closed = 用户取消；created = 项目已创建） */
  onEnd: (windowId: number, id: string, reason: SetupAssistantEndReason) => void
  /** 草案变化（助手经 MCP 修改时推送给界面） */
  onDraft: (windowId: number, id: string, draft: SetupDraft) => void
  /** 助手会话启动后（成本归属登记：会话名 + 仓库路径，TK-475） */
  onStarted?: (sessionName: string, repoPath: string) => void
  /** 全局相关的设置校验（如模型 Profile 必须存在，TK-481）：返回错误原因，通过为 null；纯格式校验在 applyDraftOp 里 */
  checkSettings?: (patch: SetupSettingsPatch) => string | null
  /** 换仓库前的校验（与新建项目预检同一套规则，TK-481）：errors 非空则不切换；warnings 只作提示 */
  checkRepo?: (repoPath: string) => Promise<{ errors: string[]; warnings: string[] }>
  /** 仓库是否被 Claude Code 信任（TK-490，与预检同一判断） */
  checkTrust?: (repoPath: string) => Promise<SetupTrustStatus>
  /** 信任状态推送给界面（创建因未信任被拦下时，界面据此显示信任卡片） */
  onTrust?: (windowId: number, id: string, status: SetupTrustStatus) => void
  /** 用当前草案创建项目：与界面按钮走同一条路径（主进程拼配置 → 一次性创建 → 成功后结束助手） */
  create: (windowId: number, id: string, opts: SetupCreateOptions) => Promise<CreateProjectResult>
  /**
   * 读仓库里某主工作分支的项目设置文件（TK-23，新建项目预填）：草案的仓库目录 + 主工作分支确定后读一次，
   * 有文件就用它的可移植设置做草案的初始值。缺省 = 不读。
   */
  readRepoSettings?: (repoPath: string, mainBranch: string) => Promise<RepoSettingsReadView>
  newToken?: () => string
  setTimer?: (fn: () => void, ms: number) => Timer
  /** 当前时间（epoch ms，默认 Date.now）：创建对话留档给消息打时间戳，测试注入 */
  now?: () => number
}

interface SetupSession {
  id: string
  windowId: number
  repoPath: string
  sessionName: string
  token: string
  files?: SetupFiles
  draft: SetupDraft
  chat: ChatState
  proc?: ChatProcess
  parser: StreamJsonParser
  /** 续上会话用（进程意外退出后，下一条消息带 --resume） */
  claudeSessionId?: string
  /** 没有进程时发出的消息行（等待网络确认、拉起失败等）：成功拉起后按序补发（TK-20） */
  pending: string[]
  /** 是否已提示「等待网络确认后启动」（避免每次 send 重复提示；成功拉起后复位） */
  heldForNetwork: boolean
  /** 最近一次读过项目设置文件的「仓库目录 + 主工作分支」（TK-23）；两者没变就不重复读 */
  repoFileKey?: string
  /** 用仓库项目设置文件预填前的草案设置：之后换了仓库 / 分支而没有文件时恢复成它 */
  repoBase?: SetupDraftSettings
  stderr: string
  ended: boolean
  msgSeq: number
  /** 创建对话留档（TK-520）：消息 id → 首次出现的时间；工具调用（只记名字）按发生顺序 */
  msgTimes: Map<string, number>
  toolLog: { id: string; name: string; at: number; after: number }[]
}

/**
 * 建项目助手（D-96 场景一，TK-472 / TK-478）：在用户选的仓库里拉起一个临时、只读的 claude（stream-json 多轮会话），
 * 界面以聊天框呈现；助手通过 setup_* 工具（MCP 项目段 `_setup`）写窗口里的预览草案，也可以经 setup_create 直接创建项目。
 * 每个窗口至多一个；取消、创建完成、窗口关闭、app 退出时结束进程并删除会话文件，不留残余。
 */
export class SetupAssistantService {
  private readonly sessions = new Map<string, SetupSession>()
  private seq = 0
  private readonly setTimer: (fn: () => void, ms: number) => Timer

  constructor(private readonly deps: SetupAssistantDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  }

  /** 开始：结束本窗口旧的助手，写会话文件、拉起进程并代发开场指令；草案的项目名称先按仓库目录名给出。 */
  async start(windowId: number, repoPath: string): Promise<SetupAssistantStartResult> {
    if (!repoPath.trim()) throw new Error('请先选择仓库')
    for (const s of [...this.sessions.values()]) if (s.windowId === windowId) this.finish(s, 'closed', false)
    const id = `setup-${Date.now().toString(36)}-${++this.seq}`
    const s: SetupSession = {
      id,
      windowId,
      repoPath,
      sessionName: this.deps.sessionName(id),
      token: this.deps.newToken?.() ?? randomBytes(24).toString('hex'),
      draft: emptyDraft({ name: basename(repoPath), repoPath }),
      chat: emptyChat(),
      parser: new StreamJsonParser(),
      pending: [],
      heldForNetwork: false,
      stderr: '',
      ended: false,
      msgSeq: 0,
      msgTimes: new Map(),
      toolLog: []
    }
    this.sessions.set(id, s)
    try {
      s.files = await this.deps.prepare(id, s.token)
      if (s.ended) throw new Error('助手已关闭')
      const held = this.spawn(s) === 'held'
      this.sendLine(s, SETUP_INITIAL_PROMPT, true)
      if (held) this.emit(s, { t: 'turnEnd' }) // 没有进程：不显示「正在思考」
    } catch (e) {
      this.finish(s, undefined, false)
      throw e
    }
    return { id, sessionName: s.sessionName, draft: s.draft, chat: s.chat }
  }

  /** 用户发一条消息；进程意外退出过就先续上原会话；等待网络确认时消息排队（确认后随拉起一起发出） */
  send(windowId: number, id: string, text: string): void {
    const s = this.mustOwn(windowId, id)
    const t = text.trim()
    if (t === '') return
    const held = !s.proc && this.spawn(s) === 'held'
    this.sendLine(s, t, false)
    if (held) this.emit(s, { t: 'turnEnd' }) // 没有进程：不显示「正在思考」
  }

  get(windowId: number, id: string): SetupDraft {
    return this.mustOwn(windowId, id).draft
  }

  /** 用户在预览里修改：返回新草案（不再推送给本窗口，调用方直接用返回值）；改仓库目录时先校验、再重启助手进程（TK-481） */
  async apply(windowId: number, id: string, op: DraftOp): Promise<SetupDraft> {
    return this.applyOp(this.mustOwn(windowId, id), op, 'preview')
  }

  /** 界面「创建项目」按钮：与 setup_create 同一条路径 */
  create(windowId: number, id: string, opts: SetupCreateOptions = {}): Promise<CreateProjectResult> {
    return this.guardedCreate(this.mustOwn(windowId, id), opts)
  }

  /** 重新检查信任（进入助手、换仓库后、用户信任结束后由界面调用）；结果同时推送给界面。 */
  async checkTrust(windowId: number, id: string): Promise<SetupTrustStatus> {
    const s = this.mustOwn(windowId, id)
    const st = (await this.deps.checkTrust?.(s.repoPath)) ?? { trusted: true }
    this.deps.onTrust?.(s.windowId, s.id, st)
    return st
  }

  /** 创建前先查信任：未信任直接返回明确的错误（不去创建），并让界面显示信任卡片；创建过程中才发现未信任同样转成这个错误。 */
  private async guardedCreate(s: SetupSession, opts: SetupCreateOptions): Promise<CreateProjectResult> {
    const blocked = (detail?: string): CreateProjectResult => {
      this.deps.onTrust?.(s.windowId, s.id, { trusted: false, ...(detail ? { detail } : {}) })
      return { ok: false, code: NOT_TRUSTED_CODE, message: NOT_TRUSTED_MESSAGE }
    }
    const pre = await this.deps.checkTrust?.(s.repoPath)
    if (pre && !pre.trusted) return blocked(pre.detail)
    const r = await this.deps.create(s.windowId, s.id, opts)
    if (!r.ok && r.message.includes('尚未被 Claude Code 信任')) return blocked(r.message)
    return r
  }

  /** 创建项目用：草案能创建时返回 seed、草案与助手会话名；不能创建抛出原因 */
  seedFor(windowId: number, id: string): { seed: ProjectSeed; draft: SetupDraft; sessionName: string; repoPath: string } {
    const s = this.mustOwn(windowId, id)
    const block = draftBlockReason(s.draft)
    if (block) throw new Error(block)
    return { seed: seedOfDraft(s.draft), draft: s.draft, sessionName: s.sessionName, repoPath: s.repoPath }
  }

  /** 项目创建成功：结束助手 */
  created(windowId: number, id: string): void {
    const s = this.own(windowId, id)
    if (s) this.finish(s, 'created', true)
  }

  /** 用户取消 / 关闭助手：丢弃草案、结束进程、删除会话文件 */
  stop(windowId: number, id: string): void {
    const s = this.own(windowId, id)
    if (s) this.finish(s, 'closed', true)
  }

  windowClosed(windowId: number): void {
    for (const s of [...this.sessions.values()]) if (s.windowId === windowId) this.finish(s, undefined, false)
  }

  dispose(): void {
    for (const s of [...this.sessions.values()]) this.finish(s, undefined, false)
  }

  /** MCP 鉴权：会话 id + token 都对上才返回工具上下文 */
  resolveMcp(id: string, token: string): SetupToolContext | undefined {
    const s = this.sessions.get(id)
    if (!s || s.ended || !tokenMatches(s.token, token)) return undefined
    return {
      id,
      get: () => s.draft,
      git: () => new GitReader(s.repoPath),
      apply: async (op) => {
        if (s.ended) throw new Error('助手已关闭')
        const draft = await this.applyOp(s, op, 'assistant')
        if (!s.ended) this.deps.onDraft(s.windowId, id, draft)
        return draft
      },
      create: (opts) => {
        if (s.ended) return Promise.reject(new Error('助手已关闭'))
        return this.guardedCreate(s, opts)
      }
    }
  }

  /** 进行中的助手数（测试用） */
  activeCount(): number {
    return this.sessions.size
  }

  /** 创建成功时导出对话留档（TK-520）：只含可见文本与工具名摘要；会话已结束 / 不属于该窗口返回 undefined。须在 {@link created} 之前调用。 */
  exportChatLog(windowId: number, id: string, slug: string, createdAt: number): SetupChatLog | undefined {
    const s = this.own(windowId, id)
    if (!s) return undefined
    return buildSetupChatLog({ slug, createdAt }, s.chat.messages, s.msgTimes, s.toolLog)
  }

  /** 当前聊天记录（测试用） */
  chatOf(id: string): ChatState | undefined {
    return this.sessions.get(id)?.chat
  }

  /** 应用一个草案操作；设置里带仓库目录且与当前不同时，先校验、切换仓库（重启助手进程），再应用其余字段。全部校验通过才动手，失败草案不变。 */
  private async applyOp(s: SetupSession, op: DraftOp, source: 'preview' | 'assistant'): Promise<SetupDraft> {
    if (op.op !== 'settings') {
      s.draft = applyDraftOp(s.draft, op)
      return s.draft
    }
    const { repoPath, ...rest } = op.patch
    const settingsError = this.deps.checkSettings?.(op.patch)
    if (settingsError) throw new Error(settingsError)
    applyDraftOp(s.draft, op) // 先整体试算：格式不合法在切换仓库前就失败
    const target = repoPath?.trim()
    if (repoPath !== undefined && target === '') throw new Error('仓库目录不能为空')
    if (target && target !== s.repoPath) await this.switchRepo(s, target, source)
    if (s.ended) throw new Error('助手已关闭')
    s.draft = applyDraftOp(s.draft, { op: 'settings', patch: rest })
    await this.refreshRepoFile(s)
    return s.draft
  }

  /**
   * 仓库的项目设置文件（TK-23）：草案的「仓库目录 + 主工作分支」变了就重新判断。有文件且合法时，用它的可移植设置覆盖草案
   * （作为初始值，助手与用户仍可改）；之后换了仓库 / 分支而没有文件时，恢复成预填前的值。文件不合法 / 读不了只在聊天里提示，
   * 不阻塞——预填只是锦上添花，不能挡住创建项目。只改服务里的草案：预览区一侧由调用方用返回值，助手一侧由调用方推送。
   */
  private async refreshRepoFile(s: SetupSession): Promise<void> {
    const st = s.draft.settings
    const repoPath = st.repoPath?.trim() ?? ''
    const mainBranch = st.mainBranch.trim()
    const key = repoPath !== '' && mainBranch !== '' ? `${repoPath}\n${mainBranch}` : ''
    if (key === s.repoFileKey) return
    s.repoFileKey = key
    const drop = (): void => {
      if (!s.draft.repoFile) return
      s.draft = restoreRepoFile(s.draft, s.repoBase ?? s.draft.settings)
      s.repoBase = undefined
    }
    if (key === '' || !this.deps.readRepoSettings) return drop()
    let view: RepoSettingsReadView
    try {
      view = await this.deps.readRepoSettings(repoPath, mainBranch)
    } catch (e) {
      view = { status: 'unreadable', path: settingsFileName(mainBranch), error: e instanceof Error ? e.message : String(e) }
    }
    // 读取期间仓库 / 分支又变了：以那一次为准
    if (s.ended || key !== s.repoFileKey) return
    if (view.status !== 'found') {
      drop()
      if (view.status !== 'missing') {
        const reason = view.error.replace(/^设置文件不合法：/, '')
        this.emit(s, { t: 'notice', id: `n${++s.msgSeq}`, text: `仓库的 ${view.path} 无法读取（${reason}），没有用它预填项目设置；不影响创建项目。` })
      }
      return
    }
    if (!s.draft.repoFile) s.repoBase = s.draft.settings
    s.draft = applyRepoFileToDraft(s.draft, { path: view.path, savedAt: view.file.savedAt, settings: view.file.settings }, view)
  }

  /**
   * 换仓库目录（TK-481）：按预检规则校验，不通过抛错、什么都不动；通过后结束旧进程、在新目录重启（会话名沿用，不依赖 --resume），
   * 聊天里插一条系统提示，向新进程发一条隐藏的交接消息（当前草案 + 用户的要求）。名称 / 标识若还是旧仓库的自动值就跟着新目录名走。
   */
  private async switchRepo(s: SetupSession, repoPath: string, source: 'preview' | 'assistant'): Promise<void> {
    const check = await this.deps.checkRepo?.(repoPath)
    if (s.ended) throw new Error('助手已关闭')
    if (check && check.errors.length > 0) throw new Error(`不能切换到 ${repoPath}：${check.errors.join('；')}`)
    const old = s.repoPath
    const oldProc = s.proc
    s.proc = undefined
    if (oldProc) this.kill(oldProc)
    s.repoPath = repoPath
    s.claudeSessionId = undefined
    const lastUser = [...s.chat.messages].reverse().find((m) => m.role === 'user')?.text
    s.draft = followRepo(s.draft, old, repoPath)
    if (s.repoBase) s.repoBase = followRepo({ ...s.draft, settings: s.repoBase, discussions: [], tasks: [] }, old, repoPath).settings // 预填前的快照里自动生成的名称 / 标识同样跟着新目录走
    // 新仓库里该主工作分支有没有项目设置文件要重新判断：先更新草案，交接消息里带的才是最新内容
    await this.refreshRepoFile(s)
    if (s.ended) return
    this.deps.onDraft(s.windowId, s.id, s.draft)
    this.emit(s, { t: 'turnEnd' }) // 旧进程可能正忙：清掉「正在思考」
    this.emit(s, { t: 'notice', id: `n${++s.msgSeq}`, text: `已切换到仓库 ${repoPath}（原仓库 ${old}）` })
    try {
      this.spawn(s)
    } catch (e) {
      // 起不来：保留聊天与草案，用户再发一条消息时会重试
      this.emit(s, { t: 'exited', error: `在新仓库拉起助手失败：${e instanceof Error ? e.message : String(e)}；再发一条消息会重试。` })
      return
    }
    const request = source === 'preview' ? '用户在预览区直接把仓库目录改成了新路径。' : lastUser ? `用户刚才说：${lastUser.slice(0, 300)}` : '（无）'
    this.sendLine(s, handoffText(old, repoPath, request, s.draft, check?.warnings ?? []), true)
  }

  private emit(s: SetupSession, ev: ChatEvent): void {
    s.chat = applyChatEvent(s.chat, ev)
    const at = (this.deps.now ?? Date.now)()
    for (const m of s.chat.messages) if (!s.msgTimes.has(m.id)) s.msgTimes.set(m.id, at)
    if (ev.t === 'status' && ev.tool && !s.toolLog.some((t) => t.id === ev.tool?.id)) s.toolLog.push({ id: ev.tool.id, name: ev.tool.name, at, after: s.chat.messages.length })
    this.deps.onChat(s.windowId, s.id, ev)
  }

  private sendLine(s: SetupSession, text: string, hidden: boolean): void {
    this.emit(s, { t: 'user', id: `u${++s.msgSeq}`, text, ...(hidden ? { hidden: true } : {}) })
    const line = userInputLine(text)
    if (!s.proc) {
      s.pending.push(line) // 没有进程（等待网络确认等）：排队，成功拉起后按序补发
      return
    }
    try {
      s.proc.write(line)
    } catch (e) {
      this.emit(s, { t: 'turnEnd', error: `发送失败：${e instanceof Error ? e.message : String(e)}` })
    }
  }

  /** 拉起助手进程（每次都按当前 runtime 依赖重新解析，TK-20）；'held' = 等待网络确认，未拉起。 */
  private spawn(s: SetupSession): 'ok' | 'held' {
    if (!s.files) throw new Error('助手会话文件未就绪')
    const rt = this.deps.runtime?.()
    if (rt?.awaitingNetwork !== undefined) {
      if (!s.heldForNetwork) {
        s.heldForNetwork = true
        this.emit(s, { t: 'notice', id: `n${++s.msgSeq}`, text: `默认 Model Profile 是尚未确认网络的智能 Profile（${rt.awaitingNetwork}），等待网络确认后启动。` })
      }
      return 'held'
    }
    s.heldForNetwork = false
    const model = rt?.model
    const args = keepSecretsOffArgv(
      setupAssistantArgs({
        name: s.sessionName,
        ...(model ? { model } : {}),
        ...(rt?.settings ? { settings: rt.settings } : {}),
        ...s.files,
        ...(s.claudeSessionId ? { resume: s.claudeSessionId } : {})
      }),
      s.files.settingsPath
    )
    if (rt?.fallback) this.emit(s, { t: 'notice', id: `n${++s.msgSeq}`, text: rt.fallback })
    const proc = this.deps.spawn(s.repoPath, args)
    s.proc = proc
    s.parser = new StreamJsonParser()
    s.stderr = ''
    this.deps.onStarted?.(s.sessionName, s.repoPath)
    for (const line of s.pending.splice(0)) proc.write(line)
    proc.onStdout((chunk) => {
      if (s.ended || s.proc !== proc) return
      for (const ev of s.parser.push(chunk)) this.emit(s, ev)
      if (s.parser.sessionId) s.claudeSessionId = s.parser.sessionId
    })
    proc.onStderr((chunk) => {
      s.stderr = (s.stderr + chunk).slice(-STDERR_TAIL)
    })
    proc.onExit((code) => {
      if (s.proc !== proc) return
      s.proc = undefined
      if (s.ended) return
      // 进程意外退出：保留聊天与草案，下一条消息自动续上会话
      const tail = s.stderr.trim().split('\n').slice(-3).join('\n')
      const failed = code !== 0 || s.chat.busy
      this.emit(s, { t: 'exited', ...(failed ? { error: `助手进程已退出${code !== null ? `（退出码 ${code}）` : ''}${tail ? `：${tail}` : ''}；再发一条消息会自动续上对话。` } : {}) })
    })
    return 'ok'
  }

  private own(windowId: number, id: string): SetupSession | undefined {
    const s = this.sessions.get(id)
    return s && s.windowId === windowId && !s.ended ? s : undefined
  }

  private mustOwn(windowId: number, id: string): SetupSession {
    const s = this.own(windowId, id)
    if (!s) throw new Error('建项目助手已关闭，请重新开始')
    return s
  }

  /** 结束：结束进程（SIGTERM，1 秒后仍在则 SIGKILL）、删除会话文件；notify 为 true 时通知界面 */
  private finish(s: SetupSession, reason: SetupAssistantEndReason | undefined, notify: boolean): void {
    if (s.ended) return
    s.ended = true
    this.sessions.delete(s.id)
    const proc = s.proc
    s.proc = undefined
    if (proc) this.kill(proc)
    void this.deps.removeFiles(s.id).catch((e: unknown) => {
      console.warn(`[建项目助手] 删除会话文件失败：${e instanceof Error ? e.message : String(e)}`)
    })
    if (notify && reason) this.deps.onEnd(s.windowId, s.id, reason)
  }

  private kill(proc: ChatProcess): void {
    let exited = false
    proc.onExit(() => {
      exited = true
    })
    try {
      proc.kill('SIGTERM')
    } catch {
      return // 进程已不存在
    }
    const t = this.setTimer(() => {
      if (exited) return
      try {
        proc.kill('SIGKILL')
      } catch {
        // 进程已不存在
      }
    }, KILL_GRACE_MS)
    ;(t as { unref?: () => void }).unref?.()
  }
}

/** 换仓库后草案的处理：仓库目录改为新的；名称还是旧仓库目录名（自动值）就跟着新目录名走，标识若还是按旧名称 / 旧仓库自动生成的也清掉让它重新自动生成；用户改过的保留。 */
export function followRepo(draft: SetupDraft, oldRepo: string, newRepo: string): SetupDraft {
  const s = { ...draft.settings, repoPath: newRepo }
  if (s.name === '' || s.name === basename(oldRepo)) {
    if (s.slug !== undefined && s.slug === setupSlugOf(s.name, oldRepo)) delete s.slug
    s.name = basename(newRepo)
  }
  return { ...draft, settings: s, rev: draft.rev + 1 }
}

/** 换仓库后发给新进程的隐藏交接消息：当前草案全部内容 + 用户的要求，并要求重新读仓库。 */
export function handoffText(oldRepo: string, newRepo: string, request: string, draft: SetupDraft, warnings: string[]): string {
  return [
    `（app 代发）用户把仓库目录从 ${oldRepo} 换成了 ${newRepo}。你的工作目录现在是新仓库，之前读到的旧仓库内容不再适用；聊天记录用户仍能看到。`,
    READ_CLAUDE_MD,
    request,
    ...(warnings.length > 0 ? [`预检提示：${warnings.join('；')}`] : []),
    '',
    '当前预览里的草案（JSON，包含全部设置、D-1 需求初稿、讨论与任务）：',
    JSON.stringify(draft, null, 2),
    ...(draft.repoFile
      ? [`预览里标着「来自仓库文件」的项目设置读自新仓库的 ${draft.repoFile.path}（草案 JSON 的 repoFile 字段），是这个仓库之前保存过的项目设置：除非用户要求，否则不要改动。`]
      : []),
    '',
    `请重新读新仓库（README、目录结构、分支、最近提交），用几句话说明你看到了什么。主工作分支「${draft.settings.mainBranch || '（未确认）'}」要在新仓库里重新确认：用 git_branches 查它是否存在，不存在就告诉用户并请他确认；发布分支同理。需求初稿、讨论和任务如果与新仓库不符，建议用户调整，不要擅自删改用户确认过的内容。`
  ].join('\n')
}
