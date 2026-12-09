import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import setupPrompt from '../../../resources/setup/assistant.md?raw'
import { tokenMatches, writeMcpConfig } from '../mcp/mcpServer'
import { SETUP_MCP_PROJECT, type SetupCreateOptions, type SetupToolContext } from '../mcp/setupTools'
import type { CreateProjectResult } from '../../shared/ipc'
import { applyChatEvent, emptyChat, StreamJsonParser, userInputLine, type ChatEvent, type ChatState } from '../../shared/setupChat'
import {
  applyDraftOp,
  draftBlockReason,
  emptyDraft,
  seedOfDraft,
  type DraftOp,
  type ProjectSeed,
  type SetupAssistantEndReason,
  type SetupAssistantStartResult,
  type SetupDraft
} from '../../shared/setupDraft'

/** SIGTERM 后仍未退出时补发 SIGKILL 的等待时间。 */
export const KILL_GRACE_MS = 1000
/** 进程退出时附带的 stderr 尾部长度（给用户看出错原因） */
const STDERR_TAIL = 2000

/** 助手会话可用的内置工具（只读）；不在这里的内置工具不可用 */
export const SETUP_TOOLS = ['Read', 'Glob', 'Grep', 'Bash']
/** 免询问直接放行的工具（只读 + 预览工具）；其余需要询问的操作在 print 模式下一律自动拒绝（--permission-prompts none） */
export const SETUP_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'Bash(git log:*)', 'Bash(git branch:*)', 'Bash(git status:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'mcp__flagship']
/** 助手会话禁用的写入类工具：只读仓库 */
export const SETUP_DENIED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree']

/** 开场时 app 代发的指令（不显示在聊天里）：让助手先读仓库、给出第一轮建议 */
export const SETUP_INITIAL_PROMPT =
  '（app 代发）用户刚选好这个仓库进入对话，界面已经显示过开场介绍。请先读一下仓库（README、目录结构、git 分支），用几句话说明你看到了什么，给出项目名称与主工作分支的建议并请用户确认，同时把已经能确定的内容写进右侧预览。'

/**
 * 助手会话的 claude 参数（TK-478）：非交互的 stream-json 多轮会话——stdin 逐条写入用户消息，stdout 逐行输出事件。
 * resume = 进程意外退出后续上原会话（沿用同一会话名）。
 */
export function setupAssistantArgs(spec: { name: string; model?: string; mcpConfigPath: string; promptFile: string; resume?: string }): string[] {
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
}

/** 写出助手会话的 MCP 配置与提示词。 */
export async function prepareSetupFiles(dir: string, opts: { port: number; id: string; token: string }): Promise<SetupFiles> {
  const mcpConfigPath = await writeMcpConfig(dir, { port: opts.port, project: SETUP_MCP_PROJECT, session: opts.id, token: opts.token })
  const promptFile = join(dir, 'assistant.md')
  await writeFile(promptFile, setupPrompt)
  return { mcpConfigPath, promptFile }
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

export interface SetupAssistantDeps {
  /** 写出会话文件（MCP 配置、提示词） */
  prepare: (id: string, token: string) => Promise<SetupFiles>
  /** 默认模型（设置里的 defaultModel；未设置时不传 --model） */
  model?: () => string | undefined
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
  /** 用当前草案创建项目：与界面按钮走同一条路径（主进程拼配置 → 一次性创建 → 成功后结束助手） */
  create: (windowId: number, id: string, opts: SetupCreateOptions) => Promise<CreateProjectResult>
  newToken?: () => string
  setTimer?: (fn: () => void, ms: number) => Timer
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
  stderr: string
  ended: boolean
  msgSeq: number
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
      draft: emptyDraft({ name: basename(repoPath) }),
      chat: emptyChat(),
      parser: new StreamJsonParser(),
      stderr: '',
      ended: false,
      msgSeq: 0
    }
    this.sessions.set(id, s)
    try {
      s.files = await this.deps.prepare(id, s.token)
      if (s.ended) throw new Error('助手已关闭')
      this.spawn(s)
      this.deps.onStarted?.(s.sessionName, repoPath)
      this.sendLine(s, SETUP_INITIAL_PROMPT, true)
    } catch (e) {
      this.finish(s, undefined, false)
      throw e
    }
    return { id, sessionName: s.sessionName, draft: s.draft, chat: s.chat }
  }

  /** 用户发一条消息；进程意外退出过就先续上原会话 */
  send(windowId: number, id: string, text: string): void {
    const s = this.mustOwn(windowId, id)
    const t = text.trim()
    if (t === '') return
    if (!s.proc) this.spawn(s)
    this.sendLine(s, t, false)
  }

  get(windowId: number, id: string): SetupDraft {
    return this.mustOwn(windowId, id).draft
  }

  /** 用户在预览里修改：返回新草案（不再推送给本窗口，调用方直接用返回值） */
  apply(windowId: number, id: string, op: DraftOp): SetupDraft {
    const s = this.mustOwn(windowId, id)
    s.draft = applyDraftOp(s.draft, op)
    return s.draft
  }

  /** 界面「创建项目」按钮：与 setup_create 同一条路径 */
  create(windowId: number, id: string, opts: SetupCreateOptions = {}): Promise<CreateProjectResult> {
    this.mustOwn(windowId, id)
    return this.deps.create(windowId, id, opts)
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
      apply: (op) => {
        if (s.ended) throw new Error('助手已关闭')
        s.draft = applyDraftOp(s.draft, op)
        this.deps.onDraft(s.windowId, id, s.draft)
        return s.draft
      },
      create: (opts) => {
        if (s.ended) return Promise.reject(new Error('助手已关闭'))
        return this.deps.create(s.windowId, id, opts)
      }
    }
  }

  /** 进行中的助手数（测试用） */
  activeCount(): number {
    return this.sessions.size
  }

  /** 当前聊天记录（测试用） */
  chatOf(id: string): ChatState | undefined {
    return this.sessions.get(id)?.chat
  }

  private emit(s: SetupSession, ev: ChatEvent): void {
    s.chat = applyChatEvent(s.chat, ev)
    this.deps.onChat(s.windowId, s.id, ev)
  }

  private sendLine(s: SetupSession, text: string, hidden: boolean): void {
    this.emit(s, { t: 'user', id: `u${++s.msgSeq}`, text, ...(hidden ? { hidden: true } : {}) })
    try {
      s.proc?.write(userInputLine(text))
    } catch (e) {
      this.emit(s, { t: 'turnEnd', error: `发送失败：${e instanceof Error ? e.message : String(e)}` })
    }
  }

  private spawn(s: SetupSession): void {
    if (!s.files) throw new Error('助手会话文件未就绪')
    const model = this.deps.model?.()
    const args = setupAssistantArgs({ name: s.sessionName, ...(model ? { model } : {}), ...s.files, ...(s.claudeSessionId ? { resume: s.claudeSessionId } : {}) })
    const proc = this.deps.spawn(s.repoPath, args)
    s.proc = proc
    s.parser = new StreamJsonParser()
    s.stderr = ''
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
