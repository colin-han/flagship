import { execFile, spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { mkdir, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { InstallOutcome, UpdateStatus } from '../../shared/ipc'
import type { ProjectConfig } from '../../shared/types'

const execFileAsync = promisify(execFile)

/** 在 cwd 中运行 git，返回 stdout（可注入，便于测试）。 */
export type GitRunner = (cwd: string, args: string[]) => Promise<string>

export const defaultGit: GitRunner = async (cwd, args) => (await execFileAsync('git', args, { cwd })).stdout

export const DEFAULT_CHECK_INTERVAL_MS = 2 * 60 * 1000

/**
 * 比较 app 构建时的提交与主工作分支当前提交：分支领先时返回领先的提交数，否则（或无法比较）返回 null。
 * 构建提交未知（unknown）时不提示。
 */
export async function checkForUpdate(opts: {
  build: string
  repoPath: string
  branch: string
  git?: GitRunner
}): Promise<UpdateStatus | null> {
  if (opts.build === '' || opts.build === 'unknown') return null
  const git = opts.git ?? defaultGit
  const head = (await git(opts.repoPath, ['rev-parse', '--verify', `${opts.branch}^{commit}`])).trim()
  if (head === opts.build) return null
  const behind = Number.parseInt((await git(opts.repoPath, ['rev-list', '--count', `${opts.build}..${opts.branch}`])).trim(), 10)
  if (!Number.isFinite(behind) || behind <= 0) return null
  return { behind, branch: opts.branch }
}

export type SpawnFn = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdout: number }) => ChildProcess

const defaultSpawn: SpawnFn = (cmd, args, opts) =>
  // detached：安装脚本最后会替换（并可能退出）app，子进程不能随之被杀。
  realSpawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', opts.stdout, opts.stdout] })

/** 从 Finder 启动的 app 只有最小 PATH，安装脚本需要 volta / git / node 等。 */
export function installEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const extra = [join(home, '.volta', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  const current = (base.PATH ?? '').split(':').filter(Boolean)
  const path = [...current, ...extra.filter((p) => !current.includes(p))].join(':')
  // 当前 app 正在运行：让脚本不要先把它退出，安装完成后由界面提示重启。
  return { ...base, PATH: path, FLAGSHIP_INSTALL_SKIP_QUIT: '1' }
}

const pad = (n: number): string => String(n).padStart(2, '0')

export function installLogName(now: Date): string {
  return `install-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.log`
}

/** 在仓库目录运行 `bash scripts/install-local.sh <分支>`，输出写入 logDir 下的日志文件。 */
export async function runInstall(opts: {
  repoPath: string
  branch: string
  logDir: string
  now?: Date
  spawn?: SpawnFn
  env?: NodeJS.ProcessEnv
  home?: string
}): Promise<Exclude<InstallOutcome, { status: 'cancelled' }>> {
  await mkdir(opts.logDir, { recursive: true })
  const logFile = join(opts.logDir, installLogName(opts.now ?? new Date()))
  const handle = await open(logFile, 'a')
  try {
    const child = (opts.spawn ?? defaultSpawn)('bash', ['scripts/install-local.sh', opts.branch], {
      cwd: opts.repoPath,
      env: installEnv(opts.env ?? process.env, opts.home ?? homedir()),
      stdout: handle.fd
    })
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (c) => resolve(c))
    })
    return code === 0 ? { status: 'done', logFile } : { status: 'failed', logFile, error: `安装脚本退出码 ${String(code)}` }
  } catch (e) {
    return { status: 'failed', logFile, error: e instanceof Error ? e.message : String(e) }
  } finally {
    await handle.close()
  }
}

export interface SelfUpdaterDeps {
  /** 是否启用（未打包的 dev 模式为 false） */
  enabled: boolean
  /** 构建时注入的提交 */
  build: string
  getProject: () => Promise<ProjectConfig | undefined>
  logDir: string
  /** 状态变化（含变为 null）时通知 */
  onChange: (status: UpdateStatus | null) => void
  /** 需用户确认后才安装；返回 false 表示取消 */
  confirm: (status: UpdateStatus) => Promise<boolean>
  intervalMs?: number
  git?: GitRunner
  spawn?: SpawnFn
  onError?: (message: string) => void
}

/** app 自身的更新检查与一键安装（A1）。 */
export class SelfUpdater {
  private current: UpdateStatus | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  private flight: Promise<void> | undefined
  private installing = false
  private lastError: string | undefined

  constructor(private readonly deps: SelfUpdaterDeps) {}

  get status(): UpdateStatus | null {
    return this.current
  }

  start(): void {
    if (!this.deps.enabled || this.timer) return
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), this.deps.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** 单飞：并发调用共享同一次检查。 */
  refresh(): Promise<void> {
    if (!this.deps.enabled) return Promise.resolve()
    this.flight ??= this.doRefresh().finally(() => {
      this.flight = undefined
    })
    return this.flight
  }

  private async doRefresh(): Promise<void> {
    try {
      const project = await this.deps.getProject()
      const next = project
        ? await checkForUpdate({ build: this.deps.build, repoPath: project.repoPath, branch: project.mainBranch, git: this.deps.git })
        : null
      this.lastError = undefined
      this.set(next)
    } catch (e) {
      // 同一个错误只报告一次，避免每 2 分钟刷屏；状态保持上一次的结果。
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== this.lastError) {
        this.lastError = msg
        this.deps.onError?.(`检查新版本失败：${msg}`)
      }
    }
  }

  private set(next: UpdateStatus | null): void {
    if (next?.behind === this.current?.behind && next?.branch === this.current?.branch) return
    this.current = next
    this.deps.onChange(next)
  }

  /** 弹窗确认后安装；取消不执行任何操作；安装进行中拒绝重复触发。 */
  async install(): Promise<InstallOutcome> {
    const status = this.current
    if (!status) return { status: 'failed', error: '当前没有可安装的新版本' }
    if (this.installing) return { status: 'failed', error: '安装正在进行中' }
    this.installing = true
    try {
      if (!(await this.deps.confirm(status))) return { status: 'cancelled' }
      const project = await this.deps.getProject()
      if (!project) return { status: 'failed', error: '找不到 app 自身所属的项目' }
      return await runInstall({ repoPath: project.repoPath, branch: project.mainBranch, logDir: this.deps.logDir, spawn: this.deps.spawn })
    } finally {
      this.installing = false
    }
  }
}
