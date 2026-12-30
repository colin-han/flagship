import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { execBounded, gitTimeout } from '../proc/boundedExec'
import { mkdir, open, rm } from 'node:fs/promises'
import { existsSync, watch as realWatch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { recordExec } from '../execStats'
import { IDLE_UPDATE, type InstallOutcome, type UpdateState } from '../../shared/ipc'
import type { ProjectConfig } from '../../shared/types'
import { integrationDirMissing } from '../../shared/integrationDir'
import { integrationLocationOf, type IntegrationCfg } from '../git/integrationDir'
import { clearOverlays, decideHotUpdate, effectiveCommit, overlayTmpDir, publishOverlay, resolveOverlay, versionOf } from './hotUpdate'
import { clearPending, clearUpdateFailed, readPending, readUpdateFailed, writePending, writeUpdateFailed } from './launchState'

/** 在 cwd 中运行 git，返回 stdout（可注入，便于测试）。 */
export type GitRunner = (cwd: string, args: string[]) => Promise<string>

export const defaultGit: GitRunner = async (cwd, args) => {
  recordExec(`git:${args[0] ?? ''}`)
  return (await execBounded('git', args, { cwd, timeout: gitTimeout(args) })).stdout
}

/**
 * 构建失败是否由网络问题引起（TK-463）：日志 / 错误文本里出现 DNS 解析失败、连接重置 / 超时 / 被拒、git / ssh 连不上等特征。
 * 这类故障是暂时的，不该让这个提交就此被标成「不再自动重试」。
 */
const NETWORK_FAILURE_RE = new RegExp(
  [
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ESOCKETTIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENETDOWN',
    'EPIPE',
    'socket hang up',
    'network (?:is )?unreachable',
    'Could not resolve host',
    'Temporary failure in name resolution',
    'Connection (?:timed out|reset by peer|refused)',
    'Operation timed out',
    'ssh: connect to host',
    'Could not read from remote repository',
    'unable to access .*(?:resolve|connect)',
    'Client network socket disconnected'
  ].join('|'),
  'i'
)

export const isNetworkFailure = (text: string): boolean => NETWORK_FAILURE_RE.test(text)

/** 网络类构建失败的自动重试间隔（分钟）：第 k 次重试前等待 RETRY_DELAYS_MIN[k-1]；用尽后进入 failed。 */
export const RETRY_DELAYS_MIN: readonly number[] = [1, 5, 15]
const LOG_TAIL_BYTES = 64 * 1024

/** 读日志末尾（失败原因通常在最后）；读不到返回空串。 */
export async function readLogTail(file: string): Promise<string> {
  try {
    const h = await open(file, 'r')
    try {
      const { size } = await h.stat()
      const len = Math.min(size, LOG_TAIL_BYTES)
      const buf = Buffer.alloc(len)
      await h.read(buf, 0, len, size - len)
      return buf.toString('utf8')
    } finally {
      await h.close()
    }
  } catch {
    return ''
  }
}

/** 兜底轮询间隔：主要靠 fs.watch 发布分支的 ref 文件触发检查（TK-81），轮询只防 watch 漏事件。 */
export const DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000
/** ref 文件连续变化的去抖时长 */
const WATCH_DEBOUNCE_MS = 1000

/** 监听目录变化；返回关闭函数。失败时抛出（调用方降级为只轮询）。 */
export type WatchFn = (dir: string, onChange: () => void) => () => void

const defaultWatch: WatchFn = (dir, onChange) => {
  const w = realWatch(dir, { persistent: false }, () => onChange())
  w.on('error', () => undefined)
  return () => w.close()
}

/**
 * 比较 app 构建时的提交与主工作分支当前提交：分支领先时返回领先的提交数，否则（或无法比较）返回 null。
 * 构建提交未知（unknown）时不提示。
 */
export async function checkForUpdate(opts: {
  build: string
  repoPath: string
  branch: string
  git?: GitRunner
}): Promise<{ behind: number; branch: string; head: string } | null> {
  if (opts.build === '' || opts.build === 'unknown') return null
  const git = opts.git ?? defaultGit
  const head = (await git(opts.repoPath, ['rev-parse', '--verify', `${opts.branch}^{commit}`])).trim()
  if (head === opts.build) return null
  const behind = Number.parseInt((await git(opts.repoPath, ['rev-list', '--count', `${opts.build}..${opts.branch}`])).trim(), 10)
  if (!Number.isFinite(behind) || behind <= 0) return null
  return { behind, branch: opts.branch, head }
}

export type SpawnFn = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdout: number }) => ChildProcess

const defaultSpawn: SpawnFn = (cmd, args, opts) =>
  // detached：安装脚本最后会替换（并可能退出）app，子进程不能随之被杀。
  realSpawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', opts.stdout, opts.stdout] })

/** 从 Finder 启动的 app 只有最小 PATH，安装 / 发布脚本需要 volta / git / node 等：补全常见路径。 */
export function withToolPath(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const extra = [join(home, '.volta', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  const current = (base.PATH ?? '').split(':').filter(Boolean)
  return { ...base, PATH: [...current, ...extra.filter((p) => !current.includes(p))].join(':') }
}

export function installEnv(base: NodeJS.ProcessEnv, home: string, verified = false): NodeJS.ProcessEnv {
  const path = withToolPath(base, home).PATH
  // 当前 app 正在运行：让脚本不要先把它退出，安装完成后由 app 自己重启；
  // 安装前先在构建目录跑 lint / typecheck / test，任一失败就不安装；
  // 该提交已由 release.sh 验证过（TK-228）则不重复检查。
  return { ...base, PATH: path, FLAGSHIP_INSTALL_SKIP_QUIT: '1', ...(verified ? {} : { FLAGSHIP_INSTALL_RUN_CHECKS: '1' }) }
}

/**
 * app 自身项目里更新脚本所在的目录 = 主工作目录（检出主工作分支的目录，本机看板 TK-48）：
 * `scripts/install-local.sh`、`scripts/hot-update.sh`、`scripts/update-watchdog.sh` 都是主工作分支上的文件，从主工作目录读、以它为 cwd 运行。
 * 脚本用自身位置定位仓库根，再在临时 worktree 里构建目标提交，所以在仓库的任何一个 worktree 里跑结果都一样；
 * 而仓库目录 repoPath 检出的可能是别的分支（脚本可以是别的版本、甚至不存在），所以不读它的工作区。
 * 主工作目录还没创建时报错，不回退仓库目录。只走 git 对象的检查（新版本判定、验证标记）不受影响，仍在仓库目录执行。
 */
export async function updateScriptDir(project: IntegrationCfg, git: GitRunner): Promise<string> {
  const loc = await integrationLocationOf(project, (cwd, args) => git(cwd, [...args]))
  if (!loc.exists) throw new Error(integrationDirMissing({ dir: loc.dir, branch: loc.branch }))
  return loc.dir
}

/** 发布脚本验证标记所在目录：`<git common dir>/flagship-verified`；取不到返回 undefined。 */
async function verifiedDir(repoPath: string, git: GitRunner): Promise<string | undefined> {
  try {
    const out = (await git(repoPath, ['rev-parse', '--git-common-dir'])).trim()
    return out ? join(resolve(repoPath, out), 'flagship-verified') : undefined
  } catch {
    return undefined
  }
}

/** 该提交是否已被 release.sh 验证过（全部检查通过后写的标记，TK-228）。 */
export async function isReleaseVerified(repoPath: string, sha: string, git: GitRunner = defaultGit): Promise<boolean> {
  const dir = await verifiedDir(repoPath, git)
  return dir !== undefined && /^[0-9a-f]{7,64}$/.test(sha) && existsSync(join(dir, sha))
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** 日志文件名：`<前缀>-YYYYMMDD-HHmmss.log`。 */
export function logName(prefix: string, now: Date): string {
  return `${prefix}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.log`
}

export const installLogName = (now: Date): string => logName('install', now)

export type LoggedResult = { status: 'done'; logFile: string } | { status: 'failed'; logFile: string; error: string }

/** 在 repoPath 运行 `bash <script> <args>`，输出写入 logDir 下 `<前缀>-<时间>.log`；不抛出，失败以结果返回。 */
export async function runLogged(opts: {
  repoPath: string
  script: string
  args: string[]
  logDir: string
  logPrefix: string
  /** 失败时的错误文案前缀，如"安装脚本" */
  label: string
  env: NodeJS.ProcessEnv
  now?: Date
  spawn?: SpawnFn
  onStart?: (logFile: string) => void
}): Promise<LoggedResult> {
  await mkdir(opts.logDir, { recursive: true })
  const logFile = join(opts.logDir, logName(opts.logPrefix, opts.now ?? new Date()))
  const handle = await open(logFile, 'a')
  opts.onStart?.(logFile)
  try {
    const child = (opts.spawn ?? defaultSpawn)('bash', [opts.script, ...opts.args], { cwd: opts.repoPath, env: opts.env, stdout: handle.fd })
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (c) => resolve(c))
    })
    return code === 0 ? { status: 'done', logFile } : { status: 'failed', logFile, error: `${opts.label}退出码 ${String(code)}` }
  } catch (e) {
    return { status: 'failed', logFile, error: e instanceof Error ? e.message : String(e) }
  } finally {
    await handle.close()
  }
}

/** 在 repoPath（应是主工作目录，见 updateScriptDir）运行 `bash scripts/install-local.sh <分支>`，输出写入 logDir 下的日志文件。 */
export async function runInstall(opts: {
  repoPath: string
  branch: string
  logDir: string
  now?: Date
  spawn?: SpawnFn
  env?: NodeJS.ProcessEnv
  home?: string
  /** 当前运行的 .app 路径：安装到它所在目录、同名替换，保证"安装位置 = 重启位置" */
  appBundlePath?: string
  /** 日志文件创建后、脚本开始运行前回调（界面据此显示日志路径） */
  onStart?: (logFile: string) => void
  /** 该提交已由发布脚本验证：不再重复跑 lint / typecheck / test */
  verified?: boolean
}): Promise<Exclude<InstallOutcome, { status: 'cancelled' }>> {
  const env = installEnv(opts.env ?? process.env, opts.home ?? homedir(), opts.verified === true)
  if (opts.appBundlePath) {
    env.INSTALL_DIR = dirname(opts.appBundlePath)
    env.INSTALL_APP_NAME = basename(opts.appBundlePath)
  }
  return runLogged({
    repoPath: opts.repoPath,
    script: 'scripts/install-local.sh',
    args: [opts.branch],
    logDir: opts.logDir,
    logPrefix: 'install',
    label: '安装脚本',
    env,
    now: opts.now,
    spawn: opts.spawn,
    onStart: opts.onStart
  })
}

/** 守护脚本参数：等待新版本写出 launch-ok，超时则杀掉新 app、恢复备份并写 update-failed.json。 */
export interface WatchdogArgs {
  script: string
  dataDir: string
  commit: string
  /** 已安装的 Flagship.app */
  appPath: string
  /** 安装前备份的上一版 */
  prevPath: string
  timeoutSec: number
}

export type SpawnWatchdog = (args: WatchdogArgs) => void

const defaultSpawnWatchdog: SpawnWatchdog = (a) => {
  // detached + unref：app 退出后守护进程继续运行。
  const child = realSpawn('bash', [a.script, a.dataDir, a.commit, a.appPath, a.prevPath, String(a.timeoutSec)], {
    detached: true,
    stdio: 'ignore'
  })
  child.unref()
}

export const WATCHDOG_TIMEOUT_SEC = 90

/** 热更新脚本（scripts/hot-update.sh）在仓库目录运行，输出写入 hot-update-<时间>.log。 */
export const HOT_SCRIPT = 'scripts/hot-update.sh'

export interface SelfUpdaterDeps {
  /** 是否启用（未打包的 dev 模式为 false） */
  enabled: boolean
  /** true：发布分支前进时自动构建、安装并重启；false：只提示，用户点击后安装 */
  autoUpdate: boolean
  /** 构建时注入的提交 */
  build: string
  /** 跟踪的发布分支（回退值：settings.releaseBranch，默认 main） */
  branch: string
  /** 按项目解析发布分支（项目配置 releaseBranch 优先）；缺省用 branch */
  resolveBranch?: (project: ProjectConfig) => string
  getProject: () => Promise<ProjectConfig | undefined>
  /** 更新脚本所在的目录（缺省：app 自身项目的主工作目录，见 updateScriptDir；测试注入） */
  scriptDir?: (project: ProjectConfig) => Promise<string>
  dataDir: string
  logDir: string
  /** 状态变化时通知 */
  onChange: (state: UpdateState) => void
  /** 自动构建失败时通知（系统通知） */
  onBuildFailed?: (state: Extract<UpdateState, { phase: 'failed' }>) => void
  /** 手动安装前让用户确认；返回 false 表示取消 */
  confirm: (state: Extract<UpdateState, { phase: 'available' | 'failed' }>) => Promise<boolean>
  /** 所有窗口的输入框都没有未提交内容、也没有进行中的提交时才允许自动重启 */
  canRestart: () => boolean
  /** 重启 app */
  relaunch: () => void
  /** 是否启用热更新（设置 hotUpdate，默认开启）；缺省视为关闭 */
  hotEnabled?: () => boolean
  /** 热更新生效：所有窗口加载（新的）renderer */
  reloadWindows?: () => void
  /** 当前运行的 Flagship.app 路径（用于回滚守护）；未知则不启动守护 */
  appBundlePath?: string
  intervalMs?: number
  /** 监听发布分支 ref 的实现（测试注入）；缺省 fs.watch */
  watch?: WatchFn
  now?: () => number
  /** 定时器（测试注入）：返回取消函数；缺省 setTimeout */
  schedule?: (fn: () => void, ms: number) => () => void
  /** 读安装日志末尾，用于判断失败是否由网络引起（测试注入）；缺省读文件末尾 64KB */
  readLogTail?: (file: string) => Promise<string>
  git?: GitRunner
  spawn?: SpawnFn
  spawnWatchdog?: SpawnWatchdog
  onError?: (message: string) => void
}

type Failed = Extract<UpdateState, { phase: 'failed' }>

/**
 * app 自身的更新：跟踪发布分支，前进时自动（或经确认）构建安装，倒计时重启，并在重启前启动回滚守护。
 * 状态机：idle → building → installed（等输入框都提交完）→ relaunch；构建失败 → failed（同一提交不重试）；
 * 网络类构建失败 → retrying（1 / 5 / 15 分钟退避自动重试，最多 3 次，不写 failedCommit，TK-463），用尽后进入 failed；
 * 启动失败被守护回滚后，下次启动 → rolledBack（该提交不再自动安装）。
 */
export class SelfUpdater {
  /** 最近一次检查用的发布分支 */
  private lastBranch: string | undefined
  private current: UpdateState = IDLE_UPDATE
  private timer: ReturnType<typeof setInterval> | undefined
  private restarting = false
  private closeMonitors: Array<() => void> = []
  private watchTimer: ReturnType<typeof setTimeout> | undefined
  private flight: Promise<void> | undefined
  private busy = false
  /** 构建失败或启动失败的提交：不再自动安装，直到发布分支前进 */
  private failedCommit: string | undefined
  private lastError: string | undefined
  /** 网络类构建失败的重试进度（TK-463）：按提交计数，提交变了就重新开始 */
  private retry: { head: string; count: number; retryAt: number; cancel: () => void } | undefined

  constructor(private readonly deps: SelfUpdaterDeps) {}

  get state(): UpdateState {
    return this.current
  }

  /** 有效版本的提交：热更新生效后是 overlay 的提交，否则是 app 构建提交（与发布分支比较、判定热更新都以它为准）。 */
  private currentCommit(): string {
    return effectiveCommit(this.deps.dataDir, this.deps.build)
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** 启动：处理上次更新留下的文件，然后开始定期检查。 */
  async start(): Promise<void> {
    if (!this.deps.enabled || this.timer) return
    this.timer = setInterval(() => void this.refresh(), this.deps.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS)
    await this.init()
    void this.refresh()
    await this.setupWatch()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    for (const close of this.closeMonitors) close()
    this.closeMonitors = []
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.watchTimer = undefined
    this.clearRetry()
  }

  /**
   * 监听发布分支的 ref：`.git`（packed-refs 的改写）与 `.git/refs/heads[/<前缀>]`（松散 ref 的更新）。
   * 变化后去抖 1 秒触发一次检查；监听失败（不是普通仓库、目录不存在等）只记日志，依靠兜底轮询。
   */
  private async setupWatch(): Promise<void> {
    try {
      const project = await this.deps.getProject()
      if (!project) return
      const gitDir = join(project.repoPath, '.git')
      if (!existsSync(join(gitDir, 'refs', 'heads'))) return // worktree / 裸仓库等：不监听
      const branch = this.deps.resolveBranch?.(project) ?? this.deps.branch
      const dirs = new Set([gitDir, join(gitDir, 'refs', 'heads', dirname(branch) === '.' ? '' : dirname(branch))])
      const watch = this.deps.watch ?? defaultWatch
      for (const dir of dirs) {
        if (!existsSync(dir)) continue
        this.closeMonitors.push(
          watch(dir, () => {
            if (this.watchTimer) clearTimeout(this.watchTimer)
            this.watchTimer = setTimeout(() => void this.refresh(), WATCH_DEBOUNCE_MS)
          })
        )
      }
    } catch (e) {
      this.deps.onError?.(`监听发布分支失败，仅靠定时检查：${errText(e)}`)
    }
  }

  /** 读取上次更新留下的 update-pending / update-failed。 */
  async init(): Promise<void> {
    try {
      // overlay 基于别的 app 构建（完整安装后首次启动）：作废并清除
      if (!resolveOverlay(this.deps.dataDir, this.deps.build)) await clearOverlays(this.deps.dataDir)
      const pending = await readPending(this.deps.dataDir)
      // 无论是切换成功（commit 与当前构建一致），还是已被回滚到旧版，这个标记都已完成使命。
      if (pending) await clearPending(this.deps.dataDir)
      const failed = await readUpdateFailed(this.deps.dataDir)
      if (failed && failed.commit !== this.deps.build) {
        this.failedCommit = failed.commit
        if (!failed.acknowledged) this.set({ phase: 'rolledBack', commit: failed.commit, reason: failed.reason })
      } else if (failed) {
        await clearUpdateFailed(this.deps.dataDir) // 当前运行的就是那个提交：说明后来修好了
      }
    } catch (e) {
      this.deps.onError?.(`读取更新状态文件失败：${errText(e)}`)
    }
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
    // 构建 / 已安装等待重启期间不打断。
    // 用户取消了本次自动重启（installed 且 autoRestart 已清除）：继续检查是否有更新的提交（TK-444）
    const cancelled = this.current.phase === 'installed' && this.cancelledHead === this.current.head
    if (this.busy || this.current.phase === 'building' || (this.current.phase === 'installed' && !cancelled)) return
    try {
      const project = await this.deps.getProject()
      const found = project
        ? await checkForUpdate({ build: this.currentCommit(), repoPath: project.repoPath, branch: (this.lastBranch = this.deps.resolveBranch?.(project) ?? this.deps.branch), git: this.deps.git })
        : null
      this.lastError = undefined
      if (cancelled && (!found || found.head === this.cancelledHead)) return // 已取消的就是最新版本：保持「待手动重启」
      if (!found) {
        // 追平了：清掉提示（回滚提示保留，等用户确认）。
        if (this.current.phase === 'available' || this.current.phase === 'failed' || this.current.phase === 'retrying') {
          this.clearRetry()
          this.set(IDLE_UPDATE)
        }
        return
      }
      // 退避等待中：同一提交不提前重试（定时检查 / ref 监听都会走到这里）；提交变了则放弃重试、按新提交处理
      if (this.retry) {
        if (this.retry.head === found.head && this.now() < this.retry.retryAt) return
        if (this.retry.head !== found.head) {
          this.clearRetry()
          if (this.current.phase === 'retrying') this.set(IDLE_UPDATE)
        }
      }
      // 发布分支前进到了新提交：之前失败的记录作废，允许再试。
      if (this.failedCommit !== undefined && this.failedCommit !== found.head) {
        this.failedCommit = undefined
        await clearUpdateFailed(this.deps.dataDir).catch(() => undefined)
        if (this.current.phase === 'rolledBack' || this.current.phase === 'failed') this.set(IDLE_UPDATE)
      }
      if (this.failedCommit === found.head) return // 已知有问题的提交：不重试
      if (this.deps.autoUpdate) await this.build(found.head, found.branch, true)
      else this.set({ phase: 'available', behind: found.behind, branch: found.branch, head: found.head })
    } catch (e) {
      // 同一个错误只报告一次，避免定时检查刷屏；状态保持上一次的结果。
      const msg = errText(e)
      if (msg !== this.lastError) {
        this.lastError = msg
        this.deps.onError?.(`检查新版本失败：${msg}`)
      }
    }
  }

  private set(next: UpdateState): void {
    if (JSON.stringify(next) === JSON.stringify(this.current)) return
    this.current = next
    this.deps.onChange(next)
  }

  /** 在主工作目录（更新脚本所在的地方）构建并安装 head；auto 时成功后等输入框都提交完自动重启，手动时等用户重启。 */
  private installedAt: number | undefined
  /** 用户取消自动重启的那个提交（TK-444） */
  private cancelledHead: string | undefined

  private async build(head: string, branch: string, auto: boolean): Promise<InstallOutcome> {
    const project = await this.deps.getProject()
    if (!project) {
      const failed: Failed = { phase: 'failed', head, error: '找不到 app 自身所属的项目' }
      this.set(failed)
      return { status: 'failed', error: failed.error }
    }
    // 更新脚本从主工作目录读（本机看板 TK-48）：主工作目录还没创建时不构建，直接说明原因（不回退仓库目录）
    let scriptDir: string
    try {
      scriptDir = await (this.deps.scriptDir ?? ((p: ProjectConfig) => updateScriptDir(p, this.deps.git ?? defaultGit)))(project)
    } catch (e) {
      const failed: Failed = { phase: 'failed', head, error: `无法运行更新脚本：${errText(e)}` }
      this.set(failed)
      if (auto) this.deps.onBuildFailed?.(failed)
      return { status: 'failed', error: failed.error }
    }
    this.busy = true
    try {
      // 只改前端的发布走热更新：只构建 renderer、各窗口刷新；判定失败 / 热更新失败都退回完整安装并记下原因。
      let fullReason: string | undefined
      if (this.deps.hotEnabled?.()) {
        const hot = await this.tryHot(scriptDir, head, branch, auto)
        if (hot.status === 'done') return hot.outcome
        fullReason = hot.reason
      }
      const verified = await isReleaseVerified(scriptDir, head, this.deps.git)
      const flags = { ...(fullReason ? { fullReason } : {}), ...(verified ? { verified: true as const } : {}) }
      this.set({ phase: 'building', branch, head, ...flags })
      if (fullReason) this.deps.onError?.(`走完整安装（${fullReason}）：${head.slice(0, 7)}`)
      if (verified) this.deps.onError?.(`${head.slice(0, 7)} 已由发布脚本验证，跳过重复检查`)
      const t0 = this.now()
      const r = await runInstall({
        verified,
        repoPath: scriptDir,
        branch,
        logDir: this.deps.logDir,
        spawn: this.deps.spawn,
        appBundlePath: this.deps.appBundlePath,
        onStart: (logFile) => this.set({ phase: 'building', branch, head, logFile, ...flags })
      })
      this.deps.onError?.(`完整安装${r.status === 'done' ? '完成' : '失败'}：${head.slice(0, 7)}，构建安装耗时 ${Math.round((this.now() - t0) / 1000)} 秒（各阶段耗时见 ${r.logFile}）`)
      if (r.status === 'done') {
        this.clearRetry()
        await clearOverlays(this.deps.dataDir).catch((e: unknown) => this.deps.onError?.(`清除热更新 overlay 失败：${errText(e)}`))
        this.installedAt = this.now()
        this.set({ phase: 'installed', head, logFile: r.logFile, ...(auto ? { autoRestart: true } : {}) })
        if (auto) void this.recheck()
        return r
      }
      // 网络类失败：不写 failedCommit，按退避自动重试（TK-463）；次数用尽才进入 failed
      const networkFailed = auto && isNetworkFailure(`${r.error}\n${r.logFile ? await (this.deps.readLogTail ?? readLogTail)(r.logFile) : ''}`)
      const done = this.retry?.head === head ? this.retry.count : 0
      if (networkFailed && done < RETRY_DELAYS_MIN.length) {
        this.scheduleRetry(head, branch, done, r.error, r.logFile)
        return r
      }
      this.clearRetry()
      this.failedCommit = head
      const error = networkFailed ? `${r.error}（网络失败，已自动重试 ${done} 次）` : r.error
      const failed: Failed = { phase: 'failed', head, error, logFile: r.logFile }
      this.set(failed)
      if (auto) this.deps.onBuildFailed?.(failed)
      return r
    } finally {
      this.busy = false
    }
  }

  private clearRetry(): void {
    this.retry?.cancel()
    this.retry = undefined
  }

  /** 网络失败后排下一次自动重试：横幅 / 日志写明「N 分钟后自动重试（第 k/3 次）」。 */
  private scheduleRetry(head: string, branch: string, done: number, error: string, logFile?: string): void {
    this.retry?.cancel()
    const attempt = done + 1
    const delayMin = RETRY_DELAYS_MIN[done] as number
    const retryAt = this.now() + delayMin * 60_000
    const cancel = (this.deps.schedule ?? defaultSchedule)(() => {
      if (this.retry?.head !== head) return
      this.retry = { ...this.retry, retryAt: 0 } // 到点：放行下一次检查
      void this.refresh()
    }, delayMin * 60_000)
    this.retry = { head, count: attempt, retryAt, cancel }
    this.deps.onError?.(`构建因网络失败（${error}），${delayMin} 分钟后自动重试（第 ${attempt}/${RETRY_DELAYS_MIN.length} 次）：${head.slice(0, 7)}${logFile ? `，日志 ${logFile}` : ''}`)
    this.set({ phase: 'retrying', branch, head, error, ...(logFile ? { logFile } : {}), attempt, max: RETRY_DELAYS_MIN.length, delayMin, retryAt })
  }

  /**
   * 尝试热更新：判定（diff 只含 src/renderer/**，package.json 只改版本号）→ 运行 hot-update.sh（检查 + 构建 renderer）
   * → 把产物发布为 overlay → 进入 installed（hot）等待生效。不能或失败时返回原因，由调用方退回完整安装。
   */
  private async tryHot(scriptDir: string, head: string, branch: string, auto: boolean): Promise<{ status: 'done'; outcome: InstallOutcome } | { status: 'full'; reason: string }> {
    const current = this.currentCommit()
    const git = this.deps.git ?? defaultGit
    let version: string
    try {
      const files = (await git(scriptDir, ['diff', '--no-renames', '--name-only', `${current}..${head}`])).split('\n').map((l) => l.trim()).filter(Boolean)
      const show = async (ref: string): Promise<string> => git(scriptDir, ['show', `${ref}:package.json`])
      const newPkg = await show(head)
      const oldPkg = files.includes('package.json') ? await show(current) : undefined
      const d = decideHotUpdate({ files, newPackageJson: newPkg, ...(oldPkg !== undefined ? { oldPackageJson: oldPkg } : {}) })
      if (!d.hot) return { status: 'full', reason: d.reason }
      version = d.version
      if (version === 'unknown') version = versionOf(newPkg) ?? 'unknown'
    } catch (e) {
      return { status: 'full', reason: `热更新判定失败：${errText(e)}` }
    }
    const verified = await isReleaseVerified(scriptDir, head, this.deps.git)
    this.set({ phase: 'building', branch, head, hot: true, ...(verified ? { verified: true as const } : {}) })
    if (verified) this.deps.onError?.(`${head.slice(0, 7)} 已由发布脚本验证，热更新跳过重复检查`)
    const tmp = overlayTmpDir(this.deps.dataDir, head)
    const t0 = this.now()
    try {
      await rm(tmp, { recursive: true, force: true })
      const r = await runLogged({
        repoPath: scriptDir,
        script: HOT_SCRIPT,
        args: [head, tmp],
        logDir: this.deps.logDir,
        logPrefix: 'hot-update',
        label: '热更新脚本',
        env: { ...withToolPath(process.env, homedir()), ...(verified ? { FLAGSHIP_HOT_SKIP_CHECKS: '1' } : {}) },
        spawn: this.deps.spawn,
        onStart: (logFile) => this.set({ phase: 'building', branch, head, logFile, hot: true, ...(verified ? { verified: true as const } : {}) })
      })
      this.deps.onError?.(`热更新构建${r.status === 'done' ? '完成' : '失败'}：${head.slice(0, 7)}，耗时 ${Math.round((this.now() - t0) / 1000)} 秒`)
      if (r.status !== 'done') return { status: 'full', reason: `热更新失败：${r.error}（日志 ${r.logFile}）` }
      await publishOverlay(this.deps.dataDir, tmp, { base: this.deps.build, commit: head, version, at: new Date(this.now()).toISOString() })
      this.installedAt = this.now()
      this.set({ phase: 'installed', head, logFile: r.logFile, hot: { version }, ...(auto ? { autoRestart: true } : {}) })
      if (auto) void this.recheck()
      return { status: 'done', outcome: { status: 'done', logFile: r.logFile } }
    } catch (e) {
      return { status: 'full', reason: `热更新失败：${errText(e)}` }
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /**
   * 重新判定能否自动重启（窗口的输入状态变化、或刚安装完时调用）：
   * 已安装且需要自动重启，并且所有窗口的输入框都已提交完，就重启。
   */
  async recheck(): Promise<void> {
    const cur = this.current
    if (cur.phase !== 'installed' || !cur.autoRestart || this.restarting) return
    if (!this.deps.canRestart()) return
    await this.restartNow()
  }

  /**
   * 用户取消本次自动重启 / 刷新（TK-444）：新版本仍是「已就绪，待手动重启」（横幅保留立即重启 / 立即刷新），
   * 不再自动倒计时；之后检测到更新的提交时按正常流程重新提示。没有待自动重启的更新时返回 false。
   */
  cancelAutoRestart(): boolean {
    const cur = this.current
    if (cur.phase !== 'installed' || !cur.autoRestart || this.restarting) return false
    this.cancelledHead = cur.head
    this.deps.onError?.(`用户取消了本次自动${cur.hot ? '刷新' : '重启'}：${cur.head.slice(0, 7)} 保持已就绪，等待手动${cur.hot ? '刷新' : '重启'}`)
    const { autoRestart: _drop, ...rest } = cur
    void _drop
    this.set(rest)
    return true
  }

  /** 立即重启；有待切换的新版本时先写 update-pending 并启动回滚守护。 */
  async restartNow(): Promise<void> {
    if (this.restarting) return
    this.restarting = true
    const cur = this.current
    if (cur.phase === 'installed' && this.installedAt !== undefined) {
      this.deps.onError?.(`安装完成到重启生效等待 ${Math.round((this.now() - this.installedAt) / 1000)} 秒（重启闸门）：${cur.head.slice(0, 7)}`)
    }
    if (cur.phase === 'installed' && cur.hot) {
      // 热更新生效：各窗口加载 overlay 里的新界面，app 与 claude 会话都不重启
      this.restarting = false
      this.deps.reloadWindows?.()
      this.set({ phase: 'hotUpdated', head: cur.head, version: cur.hot.version })
      return
    }
    if (cur.phase === 'installed') await this.prepareSwitch(cur.head)
    this.deps.relaunch()
  }

  private async prepareSwitch(commit: string): Promise<void> {
    try {
      await writePending(this.deps.dataDir, { commit, at: new Date(this.now()).toISOString() })
      const project = await this.deps.getProject()
      const appPath = this.deps.appBundlePath
      if (!project || !appPath) return
      // 守护脚本也是主工作分支上的文件：从主工作目录读（本机看板 TK-48）
      const scriptDir = await (this.deps.scriptDir ?? ((p: ProjectConfig) => updateScriptDir(p, this.deps.git ?? defaultGit)))(project).catch((e: unknown) => {
        this.deps.onError?.(`找不到回滚守护脚本所在的目录：${errText(e)}；本次重启没有自动回滚保护`)
        return undefined
      })
      if (scriptDir === undefined) return
      const script = join(scriptDir, 'scripts', 'update-watchdog.sh')
      if (!existsSync(script)) {
        this.deps.onError?.(`未找到回滚守护脚本 ${script}，本次重启没有自动回滚保护`)
        return
      }
      ;(this.deps.spawnWatchdog ?? defaultSpawnWatchdog)({
        script,
        dataDir: this.deps.dataDir,
        commit,
        appPath,
        prevPath: join(dirname(appPath), `.${basename(appPath)}.prev`),
        timeoutSec: WATCHDOG_TIMEOUT_SEC
      })
    } catch (e) {
      // 守护启动失败不应阻止重启（新版本已经安装好了），但要让用户知道没有回滚保护。
      this.deps.onError?.(`启动回滚守护失败，本次重启没有自动回滚保护：${errText(e)}`)
    }
  }

  /** 关闭 failed / rolledBack 提示（回滚的提交仍不会被自动安装）。 */
  async dismissNotice(): Promise<void> {
    const cur = this.current
    if (cur.phase === 'rolledBack') {
      await writeUpdateFailed(this.deps.dataDir, { commit: cur.commit, reason: cur.reason, acknowledged: true }).catch((e: unknown) =>
        this.deps.onError?.(`保存更新状态失败：${errText(e)}`)
      )
      this.set(IDLE_UPDATE)
    } else if (cur.phase === 'failed' || cur.phase === 'hotUpdated') {
      this.set(IDLE_UPDATE)
    }
  }

  /** 手动安装（autoUpdate=false，或构建失败后重试）：弹窗确认后构建安装；取消不执行任何操作。 */
  async install(): Promise<InstallOutcome> {
    const cur = this.current
    if (this.busy || cur.phase === 'building') return { status: 'failed', error: '安装正在进行中' }
    if (cur.phase !== 'available' && cur.phase !== 'failed' && cur.phase !== 'retrying') return { status: 'failed', error: '当前没有可安装的新版本' }
    // 网络失败等待重试中：用户点「立即重试」，不再弹确认，放弃本次退避
    if (cur.phase === 'retrying') {
      this.clearRetry()
      return this.build(cur.head, cur.branch, true)
    }
    this.busy = true
    try {
      if (!(await this.deps.confirm(cur))) return { status: 'cancelled' }
    } finally {
      this.busy = false
    }
    // 重试失败的提交：解除"不再重试"。
    if (cur.phase === 'failed') this.failedCommit = undefined
    const branch = cur.phase === 'available' ? cur.branch : (this.lastBranch ?? this.deps.branch)
    return this.build(cur.head, branch, false)
  }
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms)
  t.unref()
  return () => clearTimeout(t)
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
