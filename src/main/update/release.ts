import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { DevelopSyncResult, PushRemoteResult, PushResult, ReleaseLevel, ReleaseOutcome, ReleaseState } from '../../shared/ipc'
import type { ProjectConfig } from '../../shared/types'
import { defaultGit, runLogged, withToolPath, type GitRunner, type SpawnFn } from './selfUpdate'

export const RELEASE_LEVELS: readonly ReleaseLevel[] = ['patch', 'minor', 'major']
const MAX_LISTED = 50

/** 解析 release.sh 日志中的 `FLAGSHIP_DEVELOP_SYNC=` / `FLAGSHIP_DEVELOP_SYNC_REASON=` 行；没有（旧脚本）返回 undefined。 */
export function parseDevelopSync(log: string): DevelopSyncResult | undefined {
  const status = /^FLAGSHIP_DEVELOP_SYNC=(synced|unsynced|skipped)\s*$/m.exec(log)?.[1] as DevelopSyncResult['status'] | undefined
  if (!status) return undefined
  const reason = /^FLAGSHIP_DEVELOP_SYNC_REASON=(.+)$/m.exec(log)?.[1]?.trim()
  return { status, ...(reason ? { reason } : {}) }
}

/** 解析 `FLAGSHIP_PUSH=` / `FLAGSHIP_PUSH_REASON=` 行；没有返回 undefined。 */
export function parsePush(log: string): PushResult | undefined {
  const status = /^FLAGSHIP_PUSH=(pushed|skipped|failed)\s*$/m.exec(log)?.[1] as PushResult['status'] | undefined
  if (!status) return undefined
  const reason = /^FLAGSHIP_PUSH_REASON=(.+)$/m.exec(log)?.[1]?.trim()
  const remotes = parsePushRemotes(/^FLAGSHIP_PUSH_REMOTES=(.*)$/m.exec(log)?.[1])
  return { status, ...(reason ? { reason } : {}), ...(remotes.length > 0 ? { remotes } : {}) }
}

/** 解析 `origin:pushed,github:failed`；格式不对的项忽略。 */
function parsePushRemotes(text: string | undefined): PushRemoteResult[] {
  if (!text) return []
  const out: PushRemoteResult[] = []
  for (const item of text.split(',')) {
    const m = /^(.+):(pushed|failed|skipped)$/.exec(item.trim())
    if (m) out.push({ name: m[1], status: m[2] as PushRemoteResult['status'] })
  }
  return out
}

/** release.sh 日志里的机器可读标记：released = 本地发布已完成的版本号。 */
export function parseReleaseMarkers(log: string): { released?: string; developSync?: DevelopSyncResult; push?: PushResult } {
  const released = /^FLAGSHIP_RELEASED=(\S+)\s*$/m.exec(log)?.[1]
  const developSync = parseDevelopSync(log)
  const push = parsePush(log)
  return { ...(released ? { released } : {}), ...(developSync ? { developSync } : {}), ...(push ? { push } : {}) }
}

/** 发布脚本失败原因摘要：取日志里最后一条 `[release] 错误：…`（分支已存在 / 本机工具链无法链接 / 检查失败等）；没有则返回 undefined。 */
export function parseReleaseFailure(log: string): string | undefined {
  const m = [...log.matchAll(/^\[release\] 错误：(.+)$/gm)].at(-1)
  const text = m?.[1]?.trim()
  return text ? (text.length > 300 ? `${text.slice(0, 300)}…` : text) : undefined
}

async function readReleaseSummary(logFile: string): Promise<string | undefined> {
  try {
    return parseReleaseFailure(await readFile(logFile, 'utf8'))
  } catch {
    return undefined
  }
}

async function readReleaseMarkers(logFile: string): Promise<ReturnType<typeof parseReleaseMarkers>> {
  try {
    return parseReleaseMarkers(await readFile(logFile, 'utf8'))
  } catch {
    return {}
  }
}

/** develop（source）比 main（target）多出的提交数；没有（或分支不存在）返回 0。 */
export async function countUnreleased(opts: { repoPath: string; source: string; target: string; git?: GitRunner }): Promise<number> {
  const git = opts.git ?? defaultGit
  const n = Number.parseInt((await git(opts.repoPath, ['rev-list', '--count', `${opts.target}..${opts.source}`])).trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 待发布内容：优先列出合并提交（即包含的任务），没有合并提交时列出普通提交；最多 50 条。 */
export async function listUnreleased(opts: { repoPath: string; source: string; target: string; git?: GitRunner }): Promise<string[]> {
  const git = opts.git ?? defaultGit
  const range = `${opts.target}..${opts.source}`
  const lines = (out: string): string[] => out.split('\n').map((l) => l.trim()).filter(Boolean)
  const merges = lines(await git(opts.repoPath, ['log', '--oneline', '--merges', `--max-count=${MAX_LISTED}`, range]))
  if (merges.length > 0) return merges
  return lines(await git(opts.repoPath, ['log', '--oneline', `--max-count=${MAX_LISTED}`, range]))
}

export interface ReleaserDeps {
  /** release 的来源分支名取自项目配置的主工作分支（develop），目标是发布分支（main） */
  releaseBranch: string
  /** 按项目解析发布分支（项目配置 releaseBranch 优先）；缺省用 releaseBranch */
  resolveBranch?: (project: ProjectConfig) => string
  getProject: () => Promise<ProjectConfig | undefined>
  logDir: string
  /** 状态变化时通知 */
  onChange: (state: ReleaseState) => void
  /** 发布成功后（写 release 事件等） */
  onReleased?: (info: { version: string; level: ReleaseLevel; ahead: number; releaseBranch: string }) => void
  /** 确认对话框：返回 false 取消 */
  confirm: (info: { level: ReleaseLevel; ahead: number; branch: string; releaseBranch: string }) => Promise<boolean>
  /** 发布前的拦截检查（全量测试发现的问题还没修好）：返回原因则不弹确认框、直接失败；release.sh 自身也会拦 */
  blocker?: () => Promise<string | undefined>
  git?: GitRunner
  spawn?: SpawnFn
  env?: NodeJS.ProcessEnv
  home?: string
  onError?: (message: string) => void
  /** 脚本是否声明了某项支持（测试注入） */
  declares?: (repoPath: string, name: string) => Promise<boolean>
}

const IDLE: ReleaseState = { phase: 'idle' }

/** 发布指定提交（自动发布）的结果：busy = 另一次发布正在进行；nothing = 没有新内容 */
export type CommitReleaseOutcome =
  | { status: 'busy' }
  /** 没有新内容；push = 补推了落后远端的结果（TK-696） */
  | { status: 'nothing'; push?: PushResult }
  | { status: 'done'; version: string; push?: PushResult }
  | { status: 'failed'; error: string; version?: string }

/** 脚本里有独占一行的声明 `<name>=1`（注释里提到不算）。 */
export async function releaseScriptDeclares(repoPath: string, name: string): Promise<boolean> {
  const text = await readFile(join(repoPath, 'scripts', 'release.sh'), 'utf8').catch(() => '')
  return new RegExp(`^${name}=1[ \\t]*$`, 'm').test(text)
}

/** 界面一键发布（D-2）：develop 有不在 main 中的提交时提示，确认后运行 scripts/release.sh。 */
export class Releaser {
  private current: ReleaseState = IDLE
  private flight: Promise<void> | undefined
  private lastError: string | undefined

  constructor(private readonly deps: ReleaserDeps) {}

  get state(): ReleaseState {
    return this.current
  }

  private set(next: ReleaseState): void {
    if (JSON.stringify(next) === JSON.stringify(this.current)) return
    this.current = next
    this.deps.onChange(next)
  }

  /** 单飞；发布进行中 / 刚发布完（等用户确认提示）时不改状态。 */
  refresh(): Promise<void> {
    this.flight ??= this.doRefresh().finally(() => {
      this.flight = undefined
    })
    return this.flight
  }

  private async doRefresh(): Promise<void> {
    // 发布中、失败 / 刚发布完（等用户点「关闭」）都不改状态：否则失败提示会被定时刷新悄悄换成「待发布」（TK-501）
    if (this.current.phase === 'releasing' || this.current.phase === 'failed' || this.current.phase === 'done') return
    try {
      const project = await this.deps.getProject()
      const ahead = project
        ? await countUnreleased({ repoPath: project.repoPath, source: project.mainBranch, target: this.branchOf(project), git: this.deps.git })
        : 0
      this.lastError = undefined
      if (ahead > 0) this.set({ phase: 'available', ahead, branch: project?.mainBranch ?? '', releaseBranch: project ? this.branchOf(project) : this.deps.releaseBranch })
      else if (this.current.phase === 'available') this.set(IDLE)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== this.lastError) {
        this.lastError = msg
        this.deps.onError?.(`检查待发布内容失败：${msg}`)
      }
    }
  }

  /** [查看]：待发布的合并提交列表。 */
  async list(): Promise<string[]> {
    const project = await this.deps.getProject()
    if (!project) return []
    return listUnreleased({ repoPath: project.repoPath, source: project.mainBranch, target: this.branchOf(project), git: this.deps.git })
  }

  /** 确认后运行 scripts/release.sh <级别>；取消不做任何事；进行中拒绝重复触发。 */
  async release(level: ReleaseLevel): Promise<ReleaseOutcome> {
    if (!RELEASE_LEVELS.includes(level)) return { status: 'failed', error: `版本级别必须是 ${RELEASE_LEVELS.join(' / ')}` }
    const cur = this.current
    if (cur.phase === 'releasing') return { status: 'failed', error: '发布正在进行中' }
    if (cur.phase !== 'available' && cur.phase !== 'failed') return { status: 'failed', error: '当前没有待发布的内容' }
    // 先同步占位：之后的 await 期间，重复触发会被"进行中"拒绝。
    this.set({ phase: 'releasing', level })
    const project = await this.deps.getProject()
    if (!project) return this.fail('找不到 app 自身所属的项目')
    const ahead = cur.phase === 'available' ? cur.ahead : 0
    const blocked = await this.deps.blocker?.().catch(() => undefined)
    if (blocked) return this.fail(`${blocked}。修复任务合并后再发布`)
    let confirmed: boolean
    try {
      confirmed = await this.deps.confirm({ level, ahead, branch: project.mainBranch, releaseBranch: this.branchOf(project) })
    } catch (e) {
      this.fail(`发布确认失败：${e instanceof Error ? e.message : String(e)}`)
      throw e
    }
    if (!confirmed) {
      this.set(cur)
      return { status: 'cancelled' }
    }
    return this.run(project, level, ahead, [level])
  }

  /** 只发布主工作分支上的这个提交（版本号加最后一位）：不弹确认框，和手动发布互斥。 */
  async releaseCommit(commit: string): Promise<CommitReleaseOutcome> {
    const prev = this.current
    if (prev.phase === 'releasing') return { status: 'busy' }
    this.set({ phase: 'releasing', level: 'patch' })
    let project: ProjectConfig | undefined
    let ahead: number
    try {
      project = await this.deps.getProject()
      if (!project) throw new Error('找不到要发布的项目')
      ahead = await countUnreleased({ repoPath: project.repoPath, source: commit, target: this.branchOf(project), git: this.deps.git })
    } catch (e) {
      this.set(prev)
      return { status: 'failed', error: e instanceof Error ? e.message : String(e) }
    }
    const skip = await this.skipArgs(project)
    if (ahead === 0) return this.runCatchUp(project, prev, skip)
    // 发布前核对（TK-692）：dry-run 回显的提交必须就是测过的那个，不一致就不发布
    const mismatch = await this.verifyCommit(project, commit, skip)
    if (mismatch !== undefined) {
      this.set(prev)
      return { status: 'failed', error: mismatch }
    }
    const r = await this.run(project, 'patch', ahead, ['patch', '--commit', commit, ...skip])
    if (r.status === 'done') return { status: 'done', version: r.version, ...(r.push ? { push: r.push } : {}) }
    const version = r.status === 'failed' && r.logFile ? await readFile(r.logFile, 'utf8').then((t) => /→ 新版本 (\d+\.\d+\.\d+)/.exec(t)?.[1], () => undefined) : undefined
    return { status: 'failed', error: r.status === 'failed' ? r.error : '发布没有执行', ...(version ? { version } : {}) }
  }

  /** 只把落后远端的 main 与漏推的版本 tag 补上（脚本不支持时什么都不做）。 */
  async catchUp(): Promise<CommitReleaseOutcome> {
    const prev = this.current
    if (prev.phase === 'releasing') return { status: 'busy' }
    this.set({ phase: 'releasing', level: 'patch' })
    let project: ProjectConfig | undefined
    try {
      project = await this.deps.getProject()
    } catch (e) {
      this.set(prev)
      return { status: 'failed', error: e instanceof Error ? e.message : String(e) }
    }
    if (!project) {
      this.set(prev)
      return { status: 'failed', error: '找不到要发布的项目' }
    }
    return this.runCatchUp(project, prev, await this.skipArgs(project))
  }

  /** 脚本声明支持时，自动发布跳过连不上的远端（TK-696）。 */
  private async skipArgs(project: ProjectConfig): Promise<string[]> {
    const declares = this.deps.declares ?? releaseScriptDeclares
    return (await declares(project.repoPath, 'RELEASE_SUPPORTS_SKIP_UNREACHABLE')) ? ['--skip-unreachable'] : []
  }

  private async runCatchUp(project: ProjectConfig, prev: ReleaseState, skip: readonly string[]): Promise<CommitReleaseOutcome> {
    if (skip.length === 0) {
      this.set(prev)
      return { status: 'nothing' }
    }
    const r = await runLogged({
      repoPath: project.repoPath,
      script: 'scripts/release.sh',
      args: ['--catch-up', ...skip],
      logDir: this.deps.logDir,
      logPrefix: 'release-catch-up',
      label: '发布脚本（补推远端）',
      env: withToolPath(this.deps.env ?? process.env, this.deps.home ?? homedir()),
      spawn: this.deps.spawn
    })
    this.set(prev)
    const { push } = await readReleaseMarkers(r.logFile)
    // 推送失败时脚本以非零退出，结果在标记里
    if (r.status === 'failed' && !push) return { status: 'failed', error: r.error }
    return { status: 'nothing', ...(push ? { push } : {}) }
  }

  /** 用 --dry-run 问脚本它要发布哪个提交：必须就是 commit（测过的那个）。一致返回 undefined，否则返回原因。 */
  private async verifyCommit(project: ProjectConfig, commit: string, skip: readonly string[]): Promise<string | undefined> {
    const r = await runLogged({
      repoPath: project.repoPath,
      script: 'scripts/release.sh',
      args: ['patch', '--commit', commit, '--dry-run', ...skip],
      logDir: this.deps.logDir,
      logPrefix: 'release-check',
      label: '发布脚本（核对提交）',
      env: withToolPath(this.deps.env ?? process.env, this.deps.home ?? homedir()),
      spawn: this.deps.spawn
    })
    if (r.status === 'failed') return `核对要发布的提交没通过（${r.error}），未发布`
    const echoed = /^FLAGSHIP_DRY_RUN_COMMIT=([0-9a-f]{7,40})$/m.exec(await readFile(r.logFile, 'utf8').catch(() => ''))?.[1]
    if (echoed === undefined) return '发布脚本没有回显要发布的提交，未发布'
    const same = commit.length === 40 ? echoed === commit : commit.startsWith(echoed) || echoed.startsWith(commit)
    return same ? undefined : `发布脚本要发布的提交 ${echoed.slice(0, 7)} 与测过的 ${commit.slice(0, 7)} 不一致，未发布`
  }

  private async run(project: ProjectConfig, level: ReleaseLevel, ahead: number, args: string[]): Promise<ReleaseOutcome> {
    const r = await runLogged({
      repoPath: project.repoPath,
      script: 'scripts/release.sh',
      args,
      logDir: this.deps.logDir,
      logPrefix: 'release',
      label: '发布脚本',
      env: withToolPath(this.deps.env ?? process.env, this.deps.home ?? homedir()),
      spawn: this.deps.spawn,
      onStart: (logFile) => this.set({ phase: 'releasing', level, logFile })
    })
    const markers = await readReleaseMarkers(r.logFile)
    // 脚本以非零退出，但日志里有 FLAGSHIP_RELEASED：本地发布已完成，只是推送失败——按"已发布"处理（不影响自动更新）。
    if (r.status === 'failed' && markers.released === undefined) {
      const summary = await readReleaseSummary(r.logFile)
      const error = summary ? `${r.error}：${summary}` : r.error
      this.set({ phase: 'failed', error, logFile: r.logFile })
      return { ...r, error }
    }
    const read = await this.readVersion(project.repoPath, this.branchOf(project))
    const version = read === 'unknown' && markers.released ? markers.released : read
    const extra = { ...(markers.developSync ? { developSync: markers.developSync } : {}), ...(markers.push ? { push: markers.push } : {}) }
    this.set({ phase: 'done', version, logFile: r.logFile, ...extra })
    this.deps.onReleased?.({ version, level, ahead, releaseBranch: this.branchOf(project) })
    return { status: 'done', logFile: r.logFile, version, ...extra }
  }

  /** 前置检查失败也进入 failed（标题栏持续显示，直到用户关闭或重试），不再只靠返回值静默报错。 */
  private fail(error: string): ReleaseOutcome {
    this.set({ phase: 'failed', error })
    return { status: 'failed', error }
  }

  private branchOf(project: ProjectConfig): string {
    return this.deps.resolveBranch?.(project) ?? this.deps.releaseBranch
  }

  /** 发布成功后读取发布分支上的版本号（失败不影响结果）。 */
  private async readVersion(repoPath: string, releaseBranch: string): Promise<string> {
    try {
      const text = await (this.deps.git ?? defaultGit)(repoPath, ['show', `${releaseBranch}:package.json`])
      const v: unknown = (JSON.parse(text) as { version?: unknown }).version
      return typeof v === 'string' ? v : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  /** 关闭 done / failed 提示，并重新检查。 */
  async dismiss(): Promise<void> {
    if (this.current.phase === 'done' || this.current.phase === 'failed') {
      this.set(IDLE)
      await this.refresh()
    }
  }
}
