import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import setupPrompt from '../../../resources/setup/assistant.md?raw'
import type { PtyProcess } from '../session/ptyHub'
import { tokenMatches, writeMcpConfig } from '../mcp/mcpServer'
import { SETUP_MCP_PROJECT, type SetupToolContext } from '../mcp/setupTools'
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

/** SIGHUP 后仍未退出时补发 SIGKILL 的等待时间。 */
export const KILL_GRACE_MS = 1000

/** 助手会话允许直接使用的工具（只读 + 预览工具）；其余工具在终端里逐次询问用户 */
export const SETUP_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'Bash(git log:*)', 'Bash(git branch:*)', 'Bash(git status:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'mcp__flagship']
/** 助手会话禁用的写入类工具：只读仓库 */
export const SETUP_DENIED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree']

export const SETUP_INITIAL_PROMPT = '请先读一下这个仓库（README、目录结构、git 分支），然后和我确认项目设置，并在右侧预览里写出 D-1 需求初稿和首批讨论 / 任务。'

/** 交互式助手会话的 claude 参数（不是后台会话：在窗口内的终端里运行，关闭即结束）。 */
export function setupAssistantArgs(spec: { name: string; model?: string; mcpConfigPath: string; promptFile: string; initialPrompt?: string }): string[] {
  return [
    '-n',
    spec.name,
    ...(spec.model ? ['--model', spec.model] : []),
    '--permission-mode',
    'default',
    '--allowedTools',
    SETUP_ALLOWED_TOOLS.join(','),
    '--disallowedTools',
    SETUP_DENIED_TOOLS.join(','),
    '--mcp-config',
    spec.mcpConfigPath,
    '--strict-mcp-config',
    '--append-system-prompt-file',
    spec.promptFile,
    '--',
    spec.initialPrompt ?? SETUP_INITIAL_PROMPT
  ]
}

/** 助手会话文件目录：`<数据目录>/setup/<id>/`（MCP 配置含 token，权限 600；结束即删除） */
export const setupDir = (dataDir: string, id: string): string => join(dataDir, 'setup', id)

/** 写出助手会话的 MCP 配置与提示词，返回 claude 参数。 */
export async function prepareSetupFiles(dir: string, opts: { port: number; id: string; token: string; name: string; model?: string }): Promise<string[]> {
  const mcpConfigPath = await writeMcpConfig(dir, { port: opts.port, project: SETUP_MCP_PROJECT, session: opts.id, token: opts.token })
  const promptFile = join(dir, 'assistant.md')
  await writeFile(promptFile, setupPrompt)
  return setupAssistantArgs({ name: opts.name, ...(opts.model ? { model: opts.model } : {}), mcpConfigPath, promptFile })
}


type Timer = ReturnType<typeof setTimeout>

export interface SetupAssistantDeps {
  /** 写出会话文件（MCP 配置、提示词），返回 claude 参数 */
  prepare: (id: string, token: string, sessionName: string) => Promise<string[]>
  /** 在仓库里拉起交互式 claude */
  spawn: (cwd: string, args: string[], cols: number, rows: number) => PtyProcess
  /** 删除会话文件（取消 / 创建完成 / 窗口关闭时）；失败只记日志 */
  removeFiles: (id: string) => Promise<void>
  /** 助手会话名：每次启动唯一（跨 app 重启也不重复），成本归属按它统计 */
  sessionName: (id: string) => string
  onData: (windowId: number, id: string, chunk: string) => void
  /** 助手进程结束（草案保留，仍可编辑、创建） */
  onEnd: (windowId: number, id: string, reason: SetupAssistantEndReason) => void
  /** 草案变化（助手经 MCP 修改时推送给界面） */
  onDraft: (windowId: number, id: string, draft: SetupDraft) => void
  /** 助手会话启动后（成本归属登记：会话名 + 仓库路径，TK-475） */
  onStarted?: (sessionName: string, repoPath: string) => void
  newToken?: () => string
  setTimer?: (fn: () => void, ms: number) => Timer
}

interface SetupSession {
  id: string
  windowId: number
  repoPath: string
  sessionName: string
  token: string
  draft: SetupDraft
  pty?: PtyProcess
  exited: boolean
  ended: boolean
}

/**
 * 建项目助手（D-96 场景一，TK-472）：在用户选的仓库里拉起一个临时、只读的交互式 claude，
 * 它通过 setup_* 工具（MCP 项目段 `_setup`）写窗口里的预览草案；用户点「创建项目」时由界面取走草案一次性创建。
 * 每个窗口至多一个；取消、创建完成、窗口关闭、app 退出时结束进程并删除会话文件，不留残余。
 */
export class SetupAssistantService {
  private readonly sessions = new Map<string, SetupSession>()
  private seq = 0
  private readonly setTimer: (fn: () => void, ms: number) => Timer

  constructor(private readonly deps: SetupAssistantDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  }

  /** 开始：结束本窗口旧的助手，写会话文件并拉起新的；草案的项目名称先按仓库目录名给出。 */
  async start(windowId: number, repoPath: string, cols: number, rows: number): Promise<SetupAssistantStartResult> {
    if (!repoPath.trim()) throw new Error('请先选择仓库')
    for (const s of [...this.sessions.values()]) if (s.windowId === windowId) this.finish(s, 'closed', false)
    const id = `setup-${Date.now().toString(36)}-${++this.seq}`
    const token = this.deps.newToken?.() ?? randomBytes(24).toString('hex')
    const s: SetupSession = {
      id,
      windowId,
      repoPath,
      sessionName: this.deps.sessionName(id),
      token,
      draft: emptyDraft({ name: basename(repoPath) }),
      exited: false,
      ended: false
    }
    this.sessions.set(id, s)
    try {
      const args = await this.deps.prepare(id, token, s.sessionName)
      if (s.ended) throw new Error('助手已关闭')
      const pty = this.deps.spawn(repoPath, args, cols, rows)
      s.pty = pty
      this.deps.onStarted?.(s.sessionName, repoPath)
      pty.onData((chunk) => {
        if (!s.ended) this.deps.onData(windowId, id, chunk)
      })
      pty.onExit(() => {
        s.exited = true
        // 进程退出（用户在终端里 /exit、崩溃）：保留草案，界面仍可编辑、创建
        if (!s.ended) this.deps.onEnd(windowId, id, 'exited')
      })
    } catch (e) {
      this.finish(s, undefined, false)
      throw e
    }
    return { id, sessionName: s.sessionName, draft: s.draft }
  }

  write(windowId: number, id: string, data: string): void {
    const s = this.own(windowId, id)
    if (s?.pty && !s.exited) s.pty.write(data)
  }

  resize(windowId: number, id: string, cols: number, rows: number): void {
    const s = this.own(windowId, id)
    if (s?.pty && !s.exited) s.pty.resize(cols, rows)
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

  /** 创建项目用：草案能创建时返回 seed 与助手会话名；不能创建抛出原因 */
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
      }
    }
  }

  /** 进行中的助手数（测试用） */
  activeCount(): number {
    return this.sessions.size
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

  /** 结束：结束进程（SIGHUP，1 秒后仍在则 SIGKILL）、删除会话文件；notify 为 true 时通知界面 */
  private finish(s: SetupSession, reason: SetupAssistantEndReason | undefined, notify: boolean): void {
    if (s.ended) return
    s.ended = true
    this.sessions.delete(s.id)
    if (s.pty && !s.exited) this.kill(s, s.pty)
    void this.deps.removeFiles(s.id).catch((e: unknown) => {
      console.warn(`[建项目助手] 删除会话文件失败：${e instanceof Error ? e.message : String(e)}`)
    })
    if (notify && reason) this.deps.onEnd(s.windowId, s.id, reason)
  }

  private kill(s: SetupSession, pty: PtyProcess): void {
    try {
      pty.kill('SIGHUP')
    } catch {
      return // 进程已不存在
    }
    const t = this.setTimer(() => {
      if (s.exited) return
      try {
        pty.kill('SIGKILL')
      } catch {
        // 进程已不存在
      }
    }, KILL_GRACE_MS)
    ;(t as { unref?: () => void }).unref?.()
  }
}
