import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { recordExec } from '../execStats'
import { mkdir, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path, { join } from 'node:path'
import type { ProjectConfig, SessionConfig, WorktreeSetup } from '../../shared/types'
import type { AppPaths } from '../paths'
import { CHECK_TOKEN_ENV, killProcessTree } from '../proc/killTree'
import { clearMarker, killLeftoversIn, markIn } from '../review/leftoverProcess'
import { DirGate } from './dirGate'
import { MainWorkDirSetup, type MainWorkDirSetupOptions } from './mainWorkDirSetup'
import { logName, withToolPath } from '../update/selfUpdate'

export const DEFAULT_SETUP_TIMEOUT_SEC = 900

export type SetupResult = { ok: true; logFile: string } | { ok: false; logFile: string; error: string; timedOut: boolean }

export interface SetupChild {
  pid?: number
  once(event: 'error', cb: (e: Error) => void): unknown
  once(event: 'close', cb: (code: number | null) => void): unknown
}
/** 可注入的进程启动函数（测试用）；真实实现 detached 启动，使其成为独立进程组便于整组 kill。 */
export type SetupSpawn = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdout: number }) => SetupChild
export type KillGroup = (pid: number, signal: NodeJS.Signals) => void

const defaultSpawn: SetupSpawn = (cmd, args, opts): ChildProcess => {
  recordExec('worktree-setup')
  return realSpawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', opts.stdout, opts.stdout] })
}

/** 钩子脚本的环境：补全 volta / homebrew 的 PATH，非 TTY，加上 FLAGSHIP_* 上下文。 */
export function setupEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  ctx: { project: string; role: string; worktree: string; mainBranch: string; repo: string }
): NodeJS.ProcessEnv {
  return {
    ...withToolPath(base, home),
    BOOTSTRAP_NO_LIVE: '1',
    CI: '1',
    FLAGSHIP_PROJECT: ctx.project,
    FLAGSHIP_ROLE: ctx.role,
    FLAGSHIP_WORKTREE: ctx.worktree,
    FLAGSHIP_MAIN_BRANCH: ctx.mainBranch,
    FLAGSHIP_REPO: ctx.repo
  }
}

/** 默认用登录 shell：线上需要它加载用户 profile 中的 volta / homebrew 等 PATH。 */
export const DEFAULT_SETUP_SHELL_ARGS: readonly string[] = ['-lc']

/** 在 cwd 中用 `bash <shellArgs> <command>`（默认 `bash -lc`）执行钩子命令，输出写入日志文件；超时 kill 整个进程组。不抛出。 */
export async function runSetupCommand(opts: {
  command: string
  timeoutSec: number
  cwd: string
  env: NodeJS.ProcessEnv
  logFile: string
  /** bash 参数（命令之前）；测试传 `['-c']` 避免加载用户 profile（登录 shell 单次约 1~2 秒，且随用户配置变化）。 */
  shellArgs?: readonly string[]
  /** 中止时结束整个进程组，结果为失败 */
  signal?: AbortSignal
  /** 进程启动后立即回调（pid 也是进程组号；token 是它和后代环境里的标记，见 proc/killTree.ts） */
  onSpawn?: (pid: number, token: string) => void
  /** 命令结束后把它留下的后台进程也结束（检查命令用；worktree 初始化钩子可能有意启动后台服务，默认保留） */
  sweep?: boolean
  spawn?: SetupSpawn
  kill?: KillGroup
}): Promise<SetupResult> {
  const { logFile } = opts
  try {
    await mkdir(join(logFile, '..'), { recursive: true })
    const handle = await open(logFile, 'a')
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      const token = randomUUID()
      const env = { ...opts.env, [CHECK_TOKEN_ENV]: token }
      const child = (opts.spawn ?? defaultSpawn)('bash', [...(opts.shellArgs ?? DEFAULT_SETUP_SHELL_ARGS), opts.command], { cwd: opts.cwd, env, stdout: handle.fd })
      if (child.pid !== undefined) opts.onSpawn?.(child.pid, token)
      // 中止 / 超时：连同单独成组的后代一起结束
      const kill: KillGroup = opts.kill ?? ((pid) => void killProcessTree({ pgid: pid, token }))
      let timedOut = false
      onAbort = () => {
        if (child.pid !== undefined) kill(child.pid, 'SIGKILL')
      }
      if (opts.signal?.aborted) onAbort()
      opts.signal?.addEventListener('abort', onAbort)
      timer = setTimeout(() => {
        timedOut = true
        if (child.pid !== undefined) kill(child.pid, 'SIGKILL')
      }, opts.timeoutSec * 1000)
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (c) => resolve(c))
      })
      if (opts.sweep && child.pid !== undefined) killProcessTree({ pgid: child.pid, token })
      if (timedOut) return { ok: false, logFile, error: `超过 ${opts.timeoutSec} 秒未完成，已终止`, timedOut: true }
      return code === 0 ? { ok: true, logFile } : { ok: false, logFile, error: `退出码 ${String(code)}`, timedOut: false }
    } finally {
      clearTimeout(timer)
      if (onAbort) opts.signal?.removeEventListener('abort', onAbort)
      await handle.close()
    }
  } catch (e) {
    return { ok: false, logFile, error: e instanceof Error ? e.message : String(e), timedOut: false }
  }
}

export interface EnsureGit {
  ensureWorktree(repoPath: string, dir: string, opts: { branch: string; createFrom?: string; requireBranch?: boolean }): Promise<'created' | 'reused'>
}

export interface WorktreeSetupServiceOptions {
  paths: AppPaths
  /** 测试注入：替代真正执行命令 */
  run?: (o: Parameters<typeof runSetupCommand>[0]) => Promise<SetupResult>
  env?: NodeJS.ProcessEnv
  home?: string
  now?: () => Date
  /** 透传给 runSetupCommand 的 bash 参数；缺省为登录 shell（见 DEFAULT_SETUP_SHELL_ARGS）。 */
  shellArgs?: readonly string[]
  /** 主工作目录初始化读 git 公共目录（放文档锁）；测试注入 */
  git?: MainWorkDirSetupOptions['git']
  sleep?: MainWorkDirSetupOptions['sleep']
  /** 初始化脚本执行之前先建好子仓库（docs/requirements/multi-repo.md §6）；失败不影响脚本执行 */
  prepare?: (cfg: ProjectConfig, role: string, dir: string, isMainWorkDir: boolean) => Promise<void>
}

/** worktree 创建后的钩子脚本（worktreeSetup）：只在新建时自动执行，也可手动对已有 worktree 重跑。 */
export class WorktreeSetupService {
  private readonly running = new Set<string>()
  /** 正在执行的脚本的进程登记 */
  private readonly markers = new Set<string>()
  /** 按目录独占：往 worktree 里补建子仓库时用它和新建、初始化错开（TK-707） */
  readonly gate = new DirGate()
  /** 主工作目录的初始化：独立的执行记录、并发合并与文档锁 */
  readonly mainWorkDirSetup: MainWorkDirSetup

  constructor(private readonly opts: WorktreeSetupServiceOptions) {
    this.mainWorkDirSetup = new MainWorkDirSetup({
      paths: opts.paths,
      exec: (cfg, role, dir, signal) => this.exec(cfg, role, dir, true, signal),
      ...(opts.git ? { git: opts.git } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.now ? { now: opts.now } : {})
    })
  }

  logDir(slug: string): string {
    return join(this.opts.paths.projectDir(slug), 'logs')
  }

  private markerDir(slug: string): string {
    return join(this.opts.paths.projectDir(slug), 'setup-procs')
  }

  /** 结束上次 app 退出时还没跑完的脚本；跑完的脚本启动的后台服务不动。 */
  recover(slug: string): Promise<void> {
    return killLeftoversIn(this.markerDir(slug), 'group', this.markers)
  }

  /** 在 dir 中执行项目配置的钩子；未配置返回 undefined。 */
  async run(cfg: ProjectConfig, session: Pick<SessionConfig, 'role'>, dir: string, signal?: AbortSignal): Promise<SetupResult | undefined> {
    const setup: WorktreeSetup | undefined = cfg.worktreeSetup
    if (!setup) return undefined
    const key = `${cfg.slug}/${session.role}`
    if (this.running.has(key)) throw new Error(`${session.role} 的 worktree 初始化正在运行`)
    this.running.add(key)
    try {
      return await this.gate.run(dir, () => this.exec(cfg, session.role, dir, false, signal))
    } finally {
      this.running.delete(key)
    }
  }

  private async prepare(cfg: ProjectConfig, role: string, dir: string, isMainWorkDir: boolean): Promise<void> {
    if (!cfg.subRepos?.length) return
    await this.opts.prepare?.(cfg, role, dir, isMainWorkDir).catch((e: unknown) => console.warn(`[子仓库] ${role} 初始化前没有建好子仓库：${e instanceof Error ? e.message : String(e)}`))
  }

  private async exec(cfg: ProjectConfig, role: string, dir: string, isMainWorkDir: boolean, signal?: AbortSignal): Promise<SetupResult> {
    await this.prepare(cfg, role, dir, isMainWorkDir)
    const setup = cfg.worktreeSetup as WorktreeSetup
    const logFile = join(this.logDir(cfg.slug), logName(`worktree-setup-${role}`, (this.opts.now ?? (() => new Date()))()))
    const env = setupEnv(this.opts.env ?? process.env, this.opts.home ?? homedir(), {
      project: cfg.slug,
      role,
      worktree: dir,
      mainBranch: cfg.mainBranch,
      repo: cfg.repoPath
    })
    // 脚本靠它分辨自己是不是在主工作目录里（会话触发时 FLAGSHIP_ROLE 是会话角色，不能靠角色判断）
    if (isMainWorkDir) env.FLAGSHIP_INTEGRATION = '1'
    else delete env.FLAGSHIP_INTEGRATION
    let marker: string | undefined
    return (this.opts.run ?? runSetupCommand)({
      onSpawn: (pid, token) => {
        marker = markIn(this.markerDir(cfg.slug), { pid, cwd: dir, token })
        this.markers.add(marker)
      },
      command: setup.command,
      timeoutSec: setup.timeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC,
      cwd: dir,
      env,
      logFile,
      ...(signal ? { signal } : {}),
      ...(this.opts.shellArgs ? { shellArgs: this.opts.shellArgs } : {})
    }).finally(() => {
      if (marker === undefined) return
      this.markers.delete(marker)
      clearMarker(marker)
    })
  }

  /** 创建 worktree；仅在新建成功后执行钩子（已存在的不重跑）。钩子失败不抛出，以 setup 结果返回。 */
  async ensure(
    git: EnsureGit,
    cfg: ProjectConfig,
    session: Pick<SessionConfig, 'role' | 'cwd'>,
    resolved: { dir: string; branch?: string; createFrom?: string }
  ): Promise<{ created: boolean; setup?: SetupResult }> {
    const create = (): Promise<'created' | 'reused'> =>
      git.ensureWorktree(cfg.repoPath, resolved.dir, {
        branch: resolved.branch ?? cfg.mainBranch,
        createFrom: resolved.createFrom,
        // agent 自己的 worktree 可能已切到任务分支（C1）；主工作目录必须仍在主工作分支上。
        requireBranch: session.cwd !== 'worktree'
      })
    if (session.cwd === 'integration') {
      if ((await create()) !== 'created') return { created: false }
      const setup = await this.mainWorkDirSetup.run(cfg, resolved.dir, session.role)
      return { created: true, ...(setup ? { setup } : {}) }
    }
    // 目录已经在的不占用：手动重跑初始化期间会话照常启动
    const present = await stat(path.join(resolved.dir, '.git')).then(() => true, () => false)
    const early = present ? await create() : undefined
    if (early === 'reused') return { created: false }
    // 建和初始化占着这个目录，期间不往里面补子仓库
    return this.gate.run(resolved.dir, async () => {
      if ((early ?? (await create())) !== 'created') return { created: false }
      if (!cfg.worktreeSetup) {
        await this.prepare(cfg, session.role, resolved.dir, false)
        return { created: true }
      }
      // 记成正在运行：这时手动重跑和以前一样直接报错
      const key = `${cfg.slug}/${session.role}`
      this.running.add(key)
      const setup = await this.exec(cfg, session.role, resolved.dir, false).finally(() => this.running.delete(key))
      return { created: true, setup }
    })
  }
}

/** 事件文案。 */
export function setupEventText(role: string, r: SetupResult): string {
  return r.ok ? `worktree 初始化完成（${role}），日志：${r.logFile}` : `worktree 初始化失败（${role}）：${r.error}，日志：${r.logFile}`
}
