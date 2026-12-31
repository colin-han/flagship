import { spawn as spawnChild } from 'node:child_process'
import { ensureLoopbackNoProxy } from '../session/loginEnv'
import { homedir } from 'node:os'
import { createClaudeCli, resolveClaudeBinary, type ClaudeCli } from '../session/claudeCli'
import { sessionSettingsDir } from '../session/settingsFile'
import { cleanEnv } from '../session/modelProvider'
import type { PtyProcess } from '../session/ptyHub'
import type { ChatProcess } from '../project/setupAssistant'
import { recordExec } from '../execStats'
import { AgentsPoller, DEFAULT_AGENTS_POLL, type AgentsFeed } from '../session/agentsPoller'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

/** ClaudeRuntimeService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ClaudeRuntimeServiceHost = Pick<AppController, 'baseEnv' | 'contexts' | 'deps' | 'sessionEnv'>

/** claude CLI / 二进制 / 会话列表轮询 / attach 子进程 */
export class ClaudeRuntimeService {
  private cliInstance: ClaudeCli | undefined
  private binary: string | undefined
  agentsPoller: AgentsPoller | undefined

  private readonly h: ClaudeRuntimeServiceHost

  constructor(h: ClaudeRuntimeServiceHost) {
    this.h = h
  }

  claudeBinary(): string {
    this.binary ??= resolveClaudeBinary({
      claudePath: this.h.deps.settings.claudePath,
      home: homedir(),
      pathEnv: this.h.baseEnv.PATH ?? ''
    })
    return this.binary
  }

  /** app 级共享的会话列表轮询（TK-81）；测试用 session.pollMs 指定间隔时沿用各项目自己的定时器。 */
  agentsFeed(): AgentsFeed | undefined {
    if (this.h.deps.session?.pollMs !== undefined) return undefined
    this.agentsPoller ??= new AgentsPoller({
      list: () => this.cli().listAlive(),
      intervals: () => ({ ...DEFAULT_AGENTS_POLL, ...this.h.deps.settings.agentsPoll }),
      transient: () => [...this.h.contexts.values()].some((c) => c.activated && (c.sessions.isTransient() || c.login.isBusy())),
      visible: () => this.h.deps.host.anyVisible?.() ?? true,
      openProjects: () => [...this.h.contexts.values()].filter((c) => c.activated).length,
      onError: (m) => console.error('[轮询]', m)
    })
    return this.agentsPoller
  }

  cli(): ClaudeCli {
    this.cliInstance ??= this.h.deps.cli ?? createClaudeCli({ binary: this.claudeBinary(), baseEnv: this.h.baseEnv, settingsDir: sessionSettingsDir(this.h.deps.paths.dataDir) })
    return this.cliInstance
  }

  /** 正在被窗口使用（已激活）、且拥有该会话名的项目上下文。 */
  activeContextOfSession(name: string): ProjectContext | undefined {
    for (const ctx of this.h.contexts.values()) {
      if (ctx.activated && Object.values(ctx.sessionNames).includes(name)) return ctx
    }
    return undefined
  }

  /** R8：以 claude agents 的实时结果判断存活，避免 attach 复活已停止的会话。 */
  async isAlive(name: string, bgId: string): Promise<boolean> {
    if (!this.activeContextOfSession(name)) return false
    const alive = await this.cli().listAlive()
    return alive.some((a) => a.name === name && a.id === bgId)
  }

  spawnAttach(req: { name: string; bgId: string; reason: string; cols: number; rows: number }): PtyProcess {
    const rt = this.activeContextOfSession(req.name)
      ?.sessions.list()
      .find((r) => r.name === req.name)
    if (!rt?.cwd) throw new Error(`会话 ${req.name} 的工作目录未知`)
    // 最小环境（baseEnv 已含登录 shell 的 PATH/LANG）；attach 输出给 xterm.js 渲染，固定 TERM。
    const env = { ...cleanEnv(this.h.baseEnv), TERM: 'xterm-256color' }
    recordExec(`pty:attach:${req.reason}`) // 按挂载原因打标签，观察是否频繁重连（TK-116）
    return this.h.deps.spawnPty(this.claudeBinary(), ['attach', req.bgId], { cwd: rt.cwd, cols: req.cols, rows: req.rows, env })
  }

  /** 「去信任」临时终端（TK-254）：在仓库里拉起交互式 claude；用会话的固定环境（最小环境 + sessionEnv），不额外注入 token。 */
  spawnTrust(cwd: string, cols: number, rows: number): PtyProcess {
    const env = { ...cleanEnv(this.h.baseEnv), ...this.h.sessionEnv, TERM: 'xterm-256color' }
    recordExec('pty:trust')
    return this.h.deps.spawnPty(this.claudeBinary(), [], { cwd, cols, rows, env })
  }

  /** 建项目助手（TK-478）：在仓库里拉起 stream-json 多轮会话（参数见 setupAssistantArgs），环境同「去信任」终端；stdin / stdout 走管道。 */
  spawnSetup(cwd: string, args: string[]): ChatProcess {
    const env = ensureLoopbackNoProxy({ ...cleanEnv(this.h.baseEnv), ...this.h.sessionEnv })
    recordExec('proc:setup')
    const child = spawnChild(this.claudeBinary(), args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    // 写入已退出进程的 stdin 会报 EPIPE：吞掉，由 exit 事件统一处理
    child.stdin.on('error', () => undefined)
    // 拉起失败（如 claude 不存在）只有 error 没有 exit：当作退出，原因写进 stderr 供界面显示
    const stderrCbs: Array<(c: string) => void> = []
    const exitCbs: Array<(code: number | null) => void> = []
    let done: { code: number | null } | undefined
    const exited = (code: number | null): void => {
      if (done) return
      done = { code }
      for (const cb of exitCbs.splice(0)) cb(code)
    }
    child.on('error', (e) => {
      for (const cb of stderrCbs) cb(`无法启动 claude：${e.message}\n`)
      exited(null)
    })
    child.on('exit', (code) => exited(code))
    child.stderr.on('data', (c: string) => {
      for (const cb of stderrCbs) cb(c)
    })
    return {
      write: (data) => {
        if (!done) child.stdin.write(data)
      },
      onStdout: (cb) => void child.stdout.on('data', (c: string) => cb(c)),
      onStderr: (cb) => void stderrCbs.push(cb),
      onExit: (cb) => {
        if (done) cb(done.code)
        else exitCbs.push(cb)
      },
      kill: (signal) => {
        child.stdin.end()
        child.kill(signal)
      }
    }
  }
}
