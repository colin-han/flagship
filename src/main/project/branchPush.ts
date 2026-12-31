import { join } from 'node:path'
import { pushedText, pushProblemText, type BranchPushResult, type BranchPushView, type RepoPush } from '../../shared/branchPush'
import type { ProjectConfig } from '../../shared/types'
import { RELEASE_LOCK } from '../artifacts/artifactGit'
import { checkRepoBranch, gitReason, type RepoBranchDeps, type RepoBranchPlan } from '../git/repoBranch'
import { subRepoSource, type SubRepoPlaces } from '../git/subRepoMerge'
import { writeFileAtomic } from '../store/atomicFile'
import { asObject, readDataFile } from '../store/dataFile'
import type { NewEvent } from '../store/eventLog'

const STATE_FILE = 'branch-push.json'
const RELEASE_POLL_MS = 5_000
const HOW_TO_RETRY = '处理好后，下次合入时会一起补推，也可以在「项目设置 → 合并检查 → 合入后推送工作分支」里点「重试」。'

interface State {
  /** 有合入还没推完；app 中途退出后据此接着推 */
  pending?: true
  last?: BranchPushResult
  /** 上次告诉用户的失败说明，相同的不重复打扰 */
  told?: string
}

export interface BranchPushDeps extends RepoBranchDeps {
  /** 项目数据目录 */
  dir: string
  cfg: () => Pick<ProjectConfig, 'pushAfterMerge' | 'repoPath' | 'mainBranch' | 'remote' | 'subRepos'>
  places: () => Promise<SubRepoPlaces>
  exists: (path: string) => Promise<boolean>
  appendEvent: (e: NewEvent) => Promise<unknown>
  appActor: string
  onChange: () => void
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  log: (m: string) => void
}

/** 一个仓库：要推的带 push，其余是最终结果 */
interface Checked {
  repo: RepoPush
  push?: { dir: string; remote: string; commit: string }
}

/** push 的出错输出里说明原因的部分；地址里的账号、密钥去掉 */
export function pushReason(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim())
  const said = lines.filter((l) => l.startsWith('remote:')).map((l) => l.slice(7).trim()).filter(Boolean).slice(0, 3)
  const rejected = lines.map((l) => /^! \[.*\].*\((.+)\)$/.exec(l)?.[1]).find((x) => x !== undefined)
  if (rejected !== undefined || said.length > 0) return [rejected, ...said].filter(Boolean).join('；').replace(/\/\/[^/@\s]+@/g, '//')
  return gitReason(lines.filter((l) => !l.startsWith('To ')).join('\n')) || '没有给出原因'
}

/**
 * 合入后把主仓库和子仓库的工作分支推到远端（docs/requirements/multi-repo.md §3.8）。
 * 先全部查一遍，有一个不能直接前进就都不推；从不强制推送，只推工作分支。在后台做，不挡住合并。
 */
export class BranchPush {
  private state: State = {}
  private started = false
  private starting: Promise<void> | undefined
  private writing: Promise<void> = Promise.resolve()
  private saving: Promise<void> = Promise.resolve()
  private flight: Promise<void> | undefined
  private again = false
  private pushing = false
  private waiting: string | undefined
  private timer: unknown

  constructor(private readonly d: BranchPushDeps) {}

  private get enabled(): boolean {
    return this.d.cfg().pushAfterMerge === true
  }

  view(): BranchPushView {
    const { last } = this.state
    if (!this.enabled) return { enabled: false, running: false }
    return { enabled: true, running: this.pushing, ...(this.waiting !== undefined ? { waiting: this.waiting } : {}), ...(last ? { last } : {}) }
  }

  /** 打开项目：上次没推完的接着推。 */
  start(): Promise<void> {
    this.starting ??= (async () => {
      await this.flight
      this.state = ((await readDataFile(join(this.d.dir, STATE_FILE), asObject)) ?? {}) as State
      this.started = true
      if (this.state.pending) this.kick()
    })()
    return this.starting
  }

  /** 停止项目：不再开始新的推送；没推完的下次打开接着推。 */
  stop(): void {
    this.started = false
    this.starting = undefined
    this.waiting = undefined
    if (this.timer !== undefined) this.d.clearTimer(this.timer)
    this.timer = undefined
  }

  /** 有任务合入了主工作分支。设置关闭时什么都不做。 */
  async request(): Promise<void> {
    if (!this.enabled) return
    await this.starting
    if (!this.started) return
    this.again = true
    if (!this.state.pending) {
      this.state.pending = true
      await this.save()
    }
    this.kick()
  }

  /** 用户点了「重试」。 */
  async retry(): Promise<void> {
    if (!this.enabled) throw new Error('「合入后推送工作分支」没有打开')
    await this.request()
  }

  /** 排队写，写的是轮到时的最新状态：否则先发起的后写完，会盖掉刚记下的 pending。 */
  private save(): Promise<void> {
    const next = this.saving.then(() => writeFileAtomic(join(this.d.dir, STATE_FILE), `${JSON.stringify(this.state)}\n`))
    this.saving = next.catch(() => undefined)
    return next
  }

  private kick(): void {
    if (this.flight || !this.started) return
    if (this.timer !== undefined) this.d.clearTimer(this.timer)
    this.timer = undefined
    this.flight = this.pump()
      .catch((e: unknown) => this.d.log(`[推送] 出错：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        this.flight = undefined
        this.pushing = false
        this.d.onChange()
        if (this.again && this.waiting === undefined) this.kick()
      })
  }

  private async pump(): Promise<void> {
    do {
      this.again = false
      if (!this.enabled) {
        this.state = {}
        return this.save()
      }
      if (await this.waitRelease()) return
      this.pushing = true
      this.d.onChange()
      const repos = await this.attempt().catch((e: unknown): RepoPush[] => [{ state: 'failed', detail: `查不了：${e instanceof Error ? e.message : String(e)}` }])
      // 停下时保留 pending：下次打开项目重新查一遍，已经推上去的不会重复推
      if (repos === undefined || !this.started) return
      this.writing = this.finish({ at: this.d.now(), branch: this.d.cfg().mainBranch, repos })
      await this.writing
    } while (this.again)
  }

  /** 发布脚本正在运行：等它结束。 */
  private async waitRelease(): Promise<boolean> {
    const r = await this.d.git(this.d.cfg().repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const locked = r.code === 0 && (await this.d.exists(join(r.stdout.trim(), RELEASE_LOCK)))
    this.waiting = locked && this.started ? '等发布脚本结束' : undefined
    if (this.waiting !== undefined) this.timer = this.d.setTimer(() => this.kick(), RELEASE_POLL_MS)
    return locked
  }

  /** 查一遍、再推；设置刚关掉、项目停止或发布刚开始时返回 undefined。 */
  private async attempt(): Promise<RepoPush[] | undefined> {
    const checked = await this.check()
    if (checked.some((c) => c.repo.state === 'failed')) return checked.map(({ repo, push }) => (push ? { ...repo, state: 'held' } : repo))
    const out: RepoPush[] = []
    // 先子仓库、后主仓库，和合入的顺序一样；有一个推不上去，其余照推，逐个说明
    for (const { repo, push } of [...checked.slice(1), ...checked.slice(0, 1)]) {
      if (!push) {
        out.push(repo)
        continue
      }
      if (!this.started || !this.enabled || (await this.waitRelease())) return undefined
      // 推检查过的那个提交，不推分支名：期间又合入的留给下一次
      const r = await this.d.net(push.dir, ['push', '--no-follow-tags', '--no-recurse-submodules', push.remote, `${push.commit}:refs/heads/${this.d.cfg().mainBranch}`])
      out.push(r.code === 0 ? { ...repo, state: 'pushed' } : { ...repo, state: 'failed', detail: `推不上去：${pushReason(r.stderr)}` })
    }
    return [...out.slice(-1), ...out.slice(0, -1)]
  }

  /** 主仓库在前。 */
  private async check(): Promise<Checked[]> {
    const { repoPath, remote, subRepos = [] } = this.d.cfg()
    const places = subRepos.length > 0 ? await this.d.places() : undefined
    const subs = subRepos.map(async (r): Promise<Checked> => {
      const repo = { path: r.path }
      if (r.branch !== undefined) return { repo: { ...repo, state: 'skipped', detail: `以前填的工作分支 ${r.branch} 还等你决定怎么处理` } }
      const dir = places && (await subRepoSource(this.d.git, places.base, places.sessions, r.path))
      return dir === undefined ? { repo: { ...repo, state: 'failed', detail: '仓库目录和主工作目录里都没有它' } } : this.checkOne(repo, dir, r.remote, true)
    })
    return Promise.all([this.checkOne({}, repoPath, remote, false), ...subs])
  }

  private async checkOne(repo: Pick<RepoPush, 'path'>, dir: string, remote: string | undefined, sub: boolean): Promise<Checked> {
    const { mainBranch } = this.d.cfg()
    const local = await this.d.git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${mainBranch}`])
    // 目录读不了时交给下面的检查说明原因
    if (local.code !== 0 && (await this.d.git(dir, ['rev-parse', '--git-dir'])).code === 0) return { repo: { ...repo, state: 'current', detail: `还没有工作分支 ${mainBranch}` } }
    const p = await checkRepoBranch(this.d, dir, mainBranch, { sub, ...(remote !== undefined ? { remote } : {}) })
    if (p.state === 'use-local' && p.remotes.length === 0) return { repo: { ...repo, state: 'skipped', detail: '没有远端' } }
    if (p.state === 'use-local' && p.remote !== undefined && p.local !== undefined && p.ahead !== 0) return { repo: { ...repo, state: 'current' }, push: { dir, remote: p.remote, commit: p.local } }
    if (p.state === 'use-local') return { repo: { ...repo, state: 'current', detail: '远端已是最新' } }
    return { repo: { ...repo, state: 'failed', detail: this.whyNot(p, remote ?? 'origin') } }
  }

  private whyNot(p: RepoBranchPlan, remote: string): string {
    switch (p.state) {
      case 'update':
      case 'update-blocked':
      case 'diverged':
        return `远端 ${remote} 的 ${p.branch} 有本地没有的 ${p.behind ?? ''} 个提交，请先同步`
      case 'unreachable':
        return `连不上远端 ${remote}：${p.reason ?? '没有给出原因'}`
      case 'choose-remote':
        return `没有名为 ${remote} 的远端（现有：${p.remotes.join('、')}）`
      default:
        return p.reason ?? '查不了远端'
    }
  }

  private async finish(last: BranchPushResult): Promise<void> {
    const { appActor: actor } = this.d
    const problem = pushProblemText(last)
    const repeated = problem !== undefined && problem === this.state.told
    this.state = { last, ...(this.again ? { pending: true as const } : {}), ...(problem !== undefined ? { told: problem } : {}) }
    await this.save()
    this.d.onChange()
    const done = pushedText(last)
    if (problem === undefined) {
      if (done !== undefined) await this.d.appendEvent({ actor, kind: 'notice', level: 'info', text: done })
    } else if (repeated) await this.d.appendEvent({ actor, kind: 'notice', level: 'warn', text: `${problem}\n\n${HOW_TO_RETRY}` })
    else await this.d.appendEvent({ actor, kind: 'message_to_user', text: `${problem}\n\n${HOW_TO_RETRY}` })
  }

  /** 停下之后等正在写的结果落盘；正在执行的 git 命令不等，它结束后不再写任何东西。 */
  settled(): Promise<void> {
    return this.writing.catch(() => undefined)
  }
}
