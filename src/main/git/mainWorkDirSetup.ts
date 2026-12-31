import { realpathSync } from 'node:fs'
import { readFile, unlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import type { MainWorkDirSetupView } from '../../shared/mainWorkDirSetup'
import type { ProjectConfig } from '../../shared/types'
import { ARTIFACT_LOCK, RELEASE_LOCK, realArtifactGitDeps, SETUP_LOCK_MARK, tryAcquire, type GitResult } from '../artifacts/artifactGit'
import type { AppPaths } from '../paths'
import { writeFileAtomic } from '../store/atomicFile'
import { dirExists } from './mainWorkDir'
import type { SetupResult } from './worktreeSetup'

/**
 * 主工作目录的 worktree 初始化（TK-607）：所有执行都经过这里。
 * - 结果记在项目数据目录（记目录和命令），打开项目时只对没有记录的目录补跑一次；
 * - 执行期间持有 artifact 锁，app 的快进合并与文档写入、发布脚本的同步都会让路；
 * - 同一目录同时只跑一个，重复调用拿到同一个结果。
 */

/** 固定文件名，记录主工作目录的初始化结果。 */
// 固定标识（名词表第 10 节）：指主工作目录的初始化记录
const RECORD_FILE = 'integration-setup.json'
/** 失败时随状态给出的日志末尾：够看清原因即可 */
const LOG_TAIL_LINES = 15
const LOG_TAIL_BYTES = 16 * 1024

const logTail = async (file: string): Promise<string | undefined> => {
  const text = await readFile(file, 'utf8').catch(() => '')
  const tail = text.slice(-LOG_TAIL_BYTES).trimEnd().split('\n').slice(-LOG_TAIL_LINES).join('\n')
  return tail === '' ? undefined : tail
}

/** 续期间隔：远小于锁的遗留超时 */
const HEARTBEAT_MS = 60_000
const LOCK_POLL_MS = 2000
/** 等发布锁 / 文档锁的上限 */
const LOCK_WAIT_LIMIT_MS = 30 * 60_000

interface SetupRecord {
  dir: string
  command: string
  ok: boolean
  error?: string
  logFile: string
  at: string
}

export interface MainWorkDirSetupOptions {
  paths: AppPaths
  /** 执行项目配置的初始化命令 */
  exec: (cfg: ProjectConfig, role: string, dir: string, signal: AbortSignal) => Promise<SetupResult>
  git?: (cwd: string, args: readonly string[]) => Promise<GitResult>
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
}

interface Running {
  result: Promise<SetupResult>
  abort: AbortController
}

/** 目录的比较口径：真实路径（刚建出的默认位置与 worktree 列表给出的路径要认作同一个） */
const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

export class MainWorkDirSetup {
  private readonly running = new Map<string, Running>()

  constructor(private readonly opts: MainWorkDirSetupOptions) {}

  isRunning(dir: string): boolean {
    return this.running.has(real(dir))
  }

  /** app 退出：结束正在执行的命令；被中止的执行不写记录，下次打开项目重新执行。 */
  abortAll(): void {
    for (const r of this.running.values()) r.abort.abort()
  }

  /** 打开项目时的补跑：配置了命令、目录已存在且不是仓库目录、这个目录还没执行过。 */
  async catchUp(cfg: ProjectConfig, dir: string): Promise<SetupResult | undefined> {
    if (!cfg.worktreeSetup || !(await dirExists(dir)) || this.isRepoDir(cfg, dir)) return undefined
    if (!this.isRunning(dir) && (await this.record(cfg.slug))?.dir === real(dir)) return undefined
    return this.run(cfg, dir)
  }

  /** 执行一次（新建目录后、手动重跑）；未配置命令返回 undefined。失败不抛出。 */
  async run(cfg: ProjectConfig, dir: string, role = 'integration'): Promise<SetupResult | undefined> {
    const command = cfg.worktreeSetup?.command
    if (command === undefined) return undefined
    const key = real(dir)
    const current = this.running.get(key)
    if (current) return current.result
    const abort = new AbortController()
    const result = this.locked(cfg, key, role, command, abort.signal).finally(() => this.running.delete(key))
    this.running.set(key, { result, abort })
    return result
  }

  async view(cfg: ProjectConfig, dir: string): Promise<MainWorkDirSetupView> {
    const command = cfg.worktreeSetup?.command
    const base = { dir, exists: await dirExists(dir), isRepoDir: this.isRepoDir(cfg, dir), ...(command !== undefined ? { command } : {}) }
    if (this.isRunning(dir)) return { ...base, state: 'running' }
    const r = await this.record(cfg.slug)
    if (r?.dir !== real(dir)) return { ...base, state: 'none' }
    const tail = r.ok ? undefined : await logTail(r.logFile)
    return { ...base, state: r.ok ? 'success' : 'failed', logFile: r.logFile, at: r.at, ...(r.error !== undefined ? { error: r.error } : {}), ...(tail !== undefined ? { logTail: tail } : {}) }
  }

  /** 在这个目录里查东西时需要向读结果的人说明的状况；没有返回 undefined。 */
  async note(cfg: ProjectConfig, dir: string): Promise<string | undefined> {
    if (!cfg.worktreeSetup) return undefined
    if (this.isRunning(dir)) return '查的时候主工作目录还没初始化完，嵌套子仓库等内容可能读不到'
    const r = await this.record(cfg.slug)
    return r?.dir === real(dir) && !r.ok ? '主工作目录的 worktree 初始化失败，子仓库可能不全' : undefined
  }

  private isRepoDir(cfg: ProjectConfig, dir: string): boolean {
    return real(dir) === real(cfg.repoPath)
  }

  private recordFile(slug: string): string {
    return join(this.opts.paths.projectDir(slug), RECORD_FILE)
  }

  private async record(slug: string): Promise<SetupRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.recordFile(slug), 'utf8')) as SetupRecord
    } catch {
      return undefined
    }
  }

  private async locked(cfg: ProjectConfig, dir: string, role: string, command: string, signal: AbortSignal): Promise<SetupResult> {
    let lock: string | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let result: SetupResult
    try {
      lock = await this.acquire(dir, signal)
      if (lock !== undefined) {
        const held = lock
        heartbeat = setInterval(() => void utimes(held, new Date(), new Date()).catch(() => undefined), HEARTBEAT_MS)
        heartbeat.unref?.()
      }
      result = await this.opts.exec(cfg, role, dir, signal)
    } catch (e) {
      result = { ok: false, logFile: '', error: e instanceof Error ? e.message : String(e), timedOut: false }
    } finally {
      clearInterval(heartbeat)
      if (lock !== undefined) await unlink(lock).catch(() => undefined)
    }
    if (!signal.aborted) {
      const record: SetupRecord = { dir, command, ok: result.ok, logFile: result.logFile, at: (this.opts.now ?? (() => new Date()))().toISOString(), ...(result.ok ? {} : { error: result.error }) }
      await writeFileAtomic(this.recordFile(cfg.slug), JSON.stringify(record, null, 2)).catch((e: unknown) => console.error('[主工作目录初始化] 写执行记录失败：', e instanceof Error ? e.message : String(e)))
    }
    return result
  }

  /** 等发布锁和其他写入让开后取得 artifact 锁；读不到 git 公共目录（不是仓库）时不加锁。 */
  private async acquire(dir: string, signal: AbortSignal): Promise<string | undefined> {
    const git = this.opts.git ?? realArtifactGitDeps().git
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const r = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (r.code !== 0) return undefined
    const common = r.stdout.trim()
    const lock = join(common, ARTIFACT_LOCK)
    const released = async (): Promise<boolean> => !(await readFile(join(common, RELEASE_LOCK)).then(() => true, () => false))
    for (let waited = 0; waited <= LOCK_WAIT_LIMIT_MS; waited += LOCK_POLL_MS) {
      if (signal.aborted) throw new Error('已中止')
      if ((await released()) && (await tryAcquire(lock, Date.now(), SETUP_LOCK_MARK))) {
        // 先取锁再复查发布锁（与 release.sh「先写发布锁再等 artifact 锁」配对）
        if (await released()) return lock
        await unlink(lock).catch(() => undefined)
      }
      await sleep(LOCK_POLL_MS)
    }
    throw new Error('等待发布锁 / 文档锁超时，没有执行初始化')
  }
}
