import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { slugify } from '@flagship/board-core'
import type { Discussion } from '../../shared/types'
import type { MergeChecks } from '../../shared/mergeChecks'
import { tierOf } from '../../shared/mergeChecks'
import { checksBlockMerge, FILES_PLACEHOLDER, filesPlaceholderQuoted, fillFiles, QUICK_LINE_LIMIT, QUICK_MAX_FILES, quickSizeOf, sameChanges, testsToRun } from '../../shared/review/quickChange'
import type { ReviewCheckRun, ReviewChecks, ReviewVersion } from '../../shared/review/types'
import type { GitResult } from '../artifacts/artifactGit'
import { dropReviewBranch, worktreeBranches, type LandingResult } from '../git/reviewLanding'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { BoardStore } from '../store/boardStore'
import type { QuickCheckRunner } from './quickCheckRunner'
import type { ReviewService } from './reviewService'
import type { ReviewSnapshot } from './reviewSnapshot'
import { shortSha } from './reviewText'

/**
 * 小改动直改（docs/requirements/quick-change.md §2 / §4–6）：Architect 在独立分支上改完，app 统计规模、运行检查、开审查讨论；
 * 用户点「合入」后，app 把主工作分支快进到用户看过的那个提交。
 *
 * - 合入只有用户点按钮这一个入口，agent 没有对应工具。
 * - 检查在检出改动分支的目录里跑；开始前和结束后都核对提交与工作区，保证检查的就是要合入的内容。
 * - `quick-changes.json` 记录没结束的直改、正在跑的检查，合入意向记在审查讨论里：app 重启后接着做。
 *   快进之后、记录结果之前退出的，重启时看到提交已在主工作分支里就只补记录，不会重复合入。
 */

export const QUICK_BRANCH_PREFIX = 'quick/'
/** 合入被挡住（正在发布等）时的重试间隔。 */
export const QUICK_RETRY_MS = 15_000
/** 通知里每条失败命令的输出保留多少字符。 */
const NOTICE_OUTPUT = 1500

interface Job {
  head: string
  title: string
  body: string
  note: string
  testCommand?: string
  inputSeq?: number
}

interface Item {
  branch: string
  title: string
  actor: string
  /** 撤销哪个审查 */
  undoOf?: string
  /** 正在跑的检查 */
  job?: Job
}

/** 已合入、之后还没有任务通过完整检查的直改。 */
export interface LandedQuick {
  id: string
  title: string
  commit: string
}

interface State {
  items: Record<string, Item>
  landed: LandedQuick[]
}

export interface QuickChangeDeps {
  /** 项目数据目录 */
  dir: string
  board: BoardStore
  reviews: ReviewService
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  repo: () => { path: string; mainBranch: string }
  snapshot: (targetBranch: string, branch: string) => Promise<ReviewSnapshot>
  mergeChecks: () => MergeChecks | undefined
  run: QuickCheckRunner
  /** 把主工作分支快进到这个提交（reviewLanding.landReviewedCommit） */
  land: (commit: string) => Promise<LandingResult>
  /** 本机计算资源被独占时的说明；可以用返回 undefined */
  busy: () => string | undefined
  notifyArchitect: (key: string, text: string) => void
  /** 建好任务后让调度检查一次 */
  onTaskCreated: () => void
  appActor: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  log: (m: string) => void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const OPEN = new Set(['needs-user', 'answered', 'discussing'])

export class QuickChangeService {
  private active = false
  private timer: unknown
  private abort = new AbortController()
  private readonly jobs = new Map<string, Promise<void>>()
  /** 开审查、合入、转任务串行执行：同一个直改不会同时被两处处理 */
  private chain: Promise<unknown> = Promise.resolve()
  private seq = 0

  constructor(private readonly d: QuickChangeDeps) {
    d.reviews.setActions({
      merge: ({ id, version }) => this.merge(id, version),
      convert: ({ id }) => this.convertByUser(id),
      abandon: ({ id }) => this.abandon(id),
      undo: ({ id, version }) => this.undo(id, version)
    })
  }

  // ---------- 状态 ----------

  private get file(): string {
    return join(this.d.dir, 'quick-changes.json')
  }

  private async read(): Promise<State> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8')) as State
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { items: {}, landed: [] }
      throw e
    }
  }

  private update(fn: (s: State) => void): Promise<void> {
    return withLock(`${this.file}.lock`, async () => {
      const s = await this.read()
      fn(s)
      await writeFileAtomic(this.file, JSON.stringify(s, null, 2))
    })
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  private async itemOf(id: string): Promise<Item> {
    const item = (await this.read()).items[id]
    if (!item) throw new Error(`没有进行中的直改 ${id}：先用 quick_change_start 发起`)
    return item
  }

  private discussion(id: string): Promise<Discussion | undefined> {
    return this.d.board.getDiscussion(id).catch(() => undefined)
  }

  private notify(id: string, text: string): void {
    this.d.notifyArchitect(`quick:${id}:${this.d.now()}:${++this.seq}`, `[flagship-event] 直改 ${id}：${text}`)
  }

  // ---------- git ----------

  private async out(cwd: string, args: readonly string[]): Promise<string> {
    const r = await this.d.git(cwd, args)
    if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim() || r.stdout.trim()}`)
    return r.stdout.trim()
  }

  private async tip(branch: string): Promise<string | undefined> {
    const r = await this.d.git(this.d.repo().path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }

  private async isMerged(commit: string): Promise<boolean> {
    const { path, mainBranch } = this.d.repo()
    return (await this.d.git(path, ['merge-base', '--is-ancestor', commit, `refs/heads/${mainBranch}`])).code === 0
  }

  private async dirOf(branch: string): Promise<string | undefined> {
    return (await worktreeBranches({ git: this.d.git, exists: async () => false, now: this.d.now }, this.d.repo().path)).find((w) => w.branch === branch)?.dir
  }

  /** 改动分支不再需要了：检出它的目录停到 at 上（有未提交改动就不动它），再删掉分支。失败不影响结果。 */
  private async dropBranch(branch: string, at: string): Promise<void> {
    try {
      await dropReviewBranch({ git: this.d.git, exists: async () => false, now: this.d.now }, this.d.repo().path, branch, at, await this.dirOf(branch))
    } catch (e) {
      this.d.log(`[直改] 清理分支 ${branch} 失败：${errText(e)}`)
    }
  }

  // ---------- 发起与提交（Architect） ----------

  /** 预留讨论编号，从主工作分支切出独立分支。 */
  async start(input: { title: string; actor: string; undoOf?: string }): Promise<{ id: string; branch: string }> {
    const title = input.title.trim()
    if (title === '') throw new Error('标题不能为空')
    if (input.undoOf !== undefined && (await this.d.reviews.data(input.undoOf)).outcome?.kind !== 'merged') throw new Error(`${input.undoOf} 没有合入，不需要撤销`)
    const { path, mainBranch } = this.d.repo()
    const base = await this.tip(mainBranch)
    if (base === undefined) throw new Error(`主工作分支 ${mainBranch} 不存在`)
    const id = await this.d.board.reserveDiscussionId()
    const slug = slugify(title).replace(/^-+|-+$/g, '')
    const branch = `${QUICK_BRANCH_PREFIX}${id}${slug !== 'item' && /[a-z]/.test(slug) ? `-${slug}` : ''}`
    await this.out(path, ['branch', '--no-track', branch, base])
    await this.update((s) => void (s.items[id] = { branch, title, actor: input.actor, ...(input.undoOf !== undefined ? { undoOf: input.undoOf } : {}) }))
    return { id, branch }
  }

  /** 没结束的直改（重启后接着做用）。 */
  async list(): Promise<string[]> {
    const { items } = await this.read()
    return Promise.all(
      Object.entries(items).map(async ([id, it]) => {
        const disc = await this.discussion(id)
        const state = it.job ? '正在检查' : !disc ? '还没有提交审查' : disc.status === 'closed' ? '审查已关闭' : disc.status === 'needs-user' ? '等用户审查' : '修改中'
        return `- ${id} ${it.title}（分支 ${it.branch}）：${state}`
      })
    )
  }

  /** 提交审查（或新的一版）：先核对，超限就转为任务，否则在后台跑检查，结果通知 Architect。返回给它看的说明。 */
  async submit(id: string, input: { body?: string; note?: string; testCommand?: string; inputSeq?: number }): Promise<string> {
    const item = await this.itemOf(id)
    if (item.job || this.jobs.has(id)) throw new Error(`${id} 正在检查，等结果通知后再提交`)
    const disc = await this.discussion(id)
    if (disc && !OPEN.has(disc.status)) throw new Error(`${id} 的审查已经结束`)
    const note = input.note?.trim() ?? ''
    const body = input.body?.trim() ?? ''
    if (!disc && body === '') throw new Error('第一次提交要写 body：改了什么、为什么改')
    if (disc && note === '') throw new Error('新的一版要写 note：这一版改了什么')
    const testCommand = input.testCommand?.trim()
    if (testCommand && filesPlaceholderQuoted(testCommand)) throw new Error(`${FILES_PLACEHOLDER} 不能写在引号里（文件名已经转义过）`)
    if (testCommand && /[\r\n\0]/.test(testCommand)) throw new Error('testCommand 必须是单行')

    await this.cleanDirOf(item.branch)
    const snap = await this.d.snapshot(this.d.repo().mainBranch, item.branch)
    if (snap.files.length === 0) throw new Error(`分支 ${item.branch} 相对主工作分支没有改动`)
    if (disc) {
      const last = (await this.d.reviews.data(id)).versions.at(-1) as ReviewVersion
      if (last.head === snap.head && last.base === snap.base) throw new Error(`分支 ${item.branch} 没有新的提交，还是第 ${last.n} 版`)
    }
    await this.assertCommitMessages(id, snap)
    const job: Job = { head: snap.head, title: item.title, body, note: note === '' ? '首次提交审查' : note, ...(testCommand ? { testCommand } : {}), ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}) }

    const size = quickSizeOf(snap.files)
    if (size.over !== undefined) {
      const over = size.over
      const task = await this.serial(() => this.convert(id, { head: snap.head, body, why: `超过直改上限：${over}` }))
      return `超过直改上限（${over}），已转为任务 ${task}，改动保留在任务分支上，由 app 派给 worker 接着做。请用 task_get 核对正文、级别和优先级，不合适就 task_update，并告诉用户`
    }
    const tests = testsToRun(snap.files)
    if (tests.length > 0 && !this.d.mergeChecks()?.quick?.testCommand && !testCommand) {
      throw new Error(`改了单元测试（${tests.join('、')}），项目没有设置单元测试命令：请传 testCommand，由 app 执行，可以用 ${FILES_PLACEHOLDER} 表示这些文件`)
    }
    const busy = this.d.busy()
    if (busy && this.commandsOf(snap, job).length > 0) throw new Error(`暂时不能运行检查：${busy}。稍后再提交`)
    await this.update((s) => void ((s.items[id] as Item).job = job))
    this.launch(id)
    return `已提交（功能代码 ${size.lines} 行、${size.files} 个文件）。app 正在运行检查，期间不要改动这个工作区；${disc ? '通过后追加新的一版' : '通过后开审查讨论'}，结果会通知你，先结束本轮`
  }

  /** 改动分支检出在哪个目录：检查要在那里跑，且不能有没提交的内容（否则检查的不是要合入的东西）。 */
  private async cleanDirOf(branch: string): Promise<string> {
    const dir = await this.dirOf(branch)
    if (dir === undefined) throw new Error(`分支 ${branch} 没有检出：先在你的 worktree 里 git switch ${branch}`)
    const status = await this.out(dir, ['status', '--porcelain'])
    if (status !== '') throw new Error(`${dir} 还有没提交的内容，提交或清理后再试：\n${status.split('\n').slice(0, 10).join('\n')}`)
    return dir
  }

  /** 直改没有任务号，提交说明里要写讨论编号。 */
  private async assertCommitMessages(id: string, snap: ReviewSnapshot): Promise<void> {
    const log = await this.out(this.d.repo().path, ['log', '--no-merges', '--format=%h%x00%B%x01', `${snap.base}..${snap.head}`])
    const missing = log.split('\x01').map((c) => c.trim().split('\0')).filter(([sha, msg]) => sha && !new RegExp(`\\b${id}\\b`).test(msg ?? ''))
    if (missing.length > 0) throw new Error(`提交说明里要写上 ${id}（直改用它代替任务号）：${missing.map(([sha]) => sha).join('、')}，用 git commit --amend 补上`)
  }

  // ---------- 检查 ----------

  private commandsOf(snap: ReviewSnapshot, job: Job): Array<{ kind: 'direct' | 'tests'; command: string; files: string[] }> {
    const quick = this.d.mergeChecks()?.quick
    const present = snap.files.filter((f) => f.change !== 'deleted').map((f) => f.path)
    const tests = testsToRun(snap.files)
    const testCommand = quick?.testCommand ?? job.testCommand
    return [
      ...(quick?.commands ?? []).map((command) => ({ kind: 'direct' as const, command, files: present })),
      ...(tests.length > 0 && testCommand !== undefined ? [{ kind: 'tests' as const, command: testCommand, files: tests }] : [])
    ]
  }

  private launch(id: string): void {
    const { signal } = this.abort
    const p = this.runJob(id, signal)
      .catch(async (e: unknown) => {
        // 正在关闭：保留 job，下次启动重新检查
        if (signal.aborted) return
        await this.clearJob(id)
        this.d.log(`[直改] ${id} 检查出错：${errText(e)}`)
        this.notify(id, `没有提交成功：${errText(e)}`)
      })
      .finally(() => this.jobs.delete(id))
    this.jobs.set(id, p)
  }

  private clearJob(id: string): Promise<void> {
    return this.update((s) => void delete s.items[id]?.job)
  }

  private async runJob(id: string, signal: AbortSignal): Promise<void> {
    const item = await this.itemOf(id)
    const job = item.job as Job
    const dir = await this.cleanDirOf(item.branch)
    const snap = await this.d.snapshot(this.d.repo().mainBranch, item.branch)
    if (snap.head !== job.head) throw new Error(`分支 ${item.branch} 在检查前又有了新提交，请重新提交`)
    const checks: ReviewChecks = {}
    for (const c of this.commandsOf(snap, job)) {
      const skip = c.command.includes(FILES_PLACEHOLDER) && c.files.length === 0
      const r = skip ? { status: 'passed' as const, output: '（改动的文件都已删除，没有可以传给这条命令的文件，没有执行）' } : await this.d.run({ command: fillFiles(c.command, c.files), cwd: dir, signal })
      if (signal.aborted) return
      ;(checks[c.kind] ??= []).push({ command: skip ? c.command : fillFiles(c.command, c.files), ...r })
      if (r.status === 'failed') break
    }
    const failed = [...(checks.direct ?? []), ...(checks.tests ?? [])].filter((r) => r.status === 'failed')
    if ((await this.tip(item.branch)) !== job.head || (await this.out(dir, ['rev-parse', 'HEAD'])) !== job.head) throw new Error('检查期间分支变了，检查结果不算数，请重新提交')
    const changed = await this.out(dir, ['status', '--porcelain', '--untracked-files=no'])
    if (failed.length === 0 && changed !== '') throw new Error(`检查期间有文件被改动，检查的内容和提交不一致，请处理后重新提交：\n${changed.split('\n').slice(0, 10).join('\n')}`)
    await this.serial(() => (failed.length > 0 ? this.onFailed(id, failed) : this.onPassed(id, item, job, snap, checks)))
  }

  private async onFailed(id: string, failed: readonly ReviewCheckRun[]): Promise<void> {
    await this.clearJob(id)
    const names = failed.map((r) => `\`${r.command}\``).join('、')
    const disc = await this.discussion(id)
    if (disc && OPEN.has(disc.status)) await this.d.board.replyDiscussion(id, this.d.appActor, `新提交的改动没有通过检查，没有生成新版本：${names}`)
    this.notify(id, `检查没有通过，${disc ? '没有生成新的一版' : '没有开审查讨论'}。修好后重新 quick_change_submit；修不好就告诉用户，改为建任务。\n${failed.map((r) => `$ ${r.command}\n${r.output.trim().slice(-NOTICE_OUTPUT)}`).join('\n\n')}`)
  }

  private async onPassed(id: string, item: Item, job: Job, snap: ReviewSnapshot, checks: ReviewChecks): Promise<void> {
    const disc = await this.discussion(id)
    if (!disc) {
      await this.d.reviews.create({ id, title: job.title, body: item.undoOf ? `${job.body}\n\n撤销 ${item.undoOf}。` : job.body, branch: item.branch, actor: item.actor, note: job.note, checks, snapshot: snap, ...(job.inputSeq !== undefined ? { inputSeq: job.inputSeq } : {}) })
      if (item.undoOf) await this.d.reviews.setUndo(item.undoOf, { at: new Date(this.d.now()).toISOString(), discussion: id })
      await this.clearJob(id)
      this.notify(id, `审查讨论已开，等用户点「合入」或提意见；用户在回复里说“可以”不算同意合入`)
      return
    }
    if (!OPEN.has(disc.status)) {
      await this.clearJob(id)
      this.notify(id, '审查在检查期间已经结束，新的改动没有提交')
      return
    }
    const data = await this.d.reviews.data(id)
    const approval = data.approval
    const same = approval?.state === 'updating' && sameChanges(await this.d.reviews.filesOf(id, approval.version), snap.files)
    if (same) {
      await this.d.reviews.addVersion(id, { actor: item.actor, note: `${job.note}（改动与第 ${approval.version} 版相同，不用再看）`, checks, snapshot: snap, approved: true })
      await this.clearJob(id)
      await this.land(id)
      return
    }
    const note = approval?.state === 'updating' ? `${job.note}\n\n合入最新的 \`${data.targetBranch}\` 后，改动和你同意的第 ${approval.version} 版不一样了，没有合入，请再看一遍。` : job.note
    const v = await this.d.reviews.addVersion(id, { actor: item.actor, note, checks, snapshot: snap })
    await this.clearJob(id)
    this.notify(id, `第 ${v.n} 版已提交，等用户审查${approval?.state === 'updating' ? '（改动和用户之前同意的不一样，要用户重新点「合入」）' : ''}`)
  }

  // ---------- 合入（只由用户点按钮触发） ----------

  private merge(id: string, version: ReviewVersion): Promise<string> {
    return this.serial(async () => {
      const data = await this.d.reviews.data(id)
      if (data.versions.at(-1)?.n !== version.n) throw new Error('刚刚有了新的一版，请看过再合入')
      if (data.outcome?.kind === 'converted') throw new Error(`已经转为任务 ${data.outcome.taskId}，由任务合入`)
      const { mainBranch } = this.d.repo()
      if (data.targetBranch !== mainBranch) throw new Error(`项目的主工作分支已改为 ${mainBranch}，和这个审查要合入的 ${data.targetBranch} 不同，不能合入`)
      const blocked = checksBlockMerge(version.checks, version.files)
      if (blocked) throw new Error(`${blocked}，不能合入`)
      await this.d.reviews.setApproval(id, { version: version.n, at: new Date(this.d.now()).toISOString(), state: 'landing' })
      return this.land(id)
    })
  }

  /** 没有合入：作废合入意向，在讨论里写明原因，让 Architect 处理。 */
  private async reject(id: string, why: string, todo: string): Promise<string> {
    await this.d.reviews.setApproval(id, undefined)
    await this.d.board.replyDiscussion(id, this.d.appActor, `没有合入：${why}`, 'discussing')
    this.notify(id, `用户点了「合入」，但没有合入：${why}。${todo}`)
    return `没有合入：${why}`
  }

  /** 按存下来的合入意向快进主工作分支；可以重复调用。在 serial 里执行。 */
  private async land(id: string): Promise<string> {
    const data = await this.d.reviews.data(id)
    const approval = data.approval
    if (!approval || approval.state === 'updating') return ''
    const disc = await this.discussion(id)
    if (!disc || !OPEN.has(disc.status)) {
      await this.d.reviews.setApproval(id, undefined)
      return ''
    }
    const v = data.versions.find((x) => x.n === approval.version) as ReviewVersion
    if (await this.isMerged(v.head)) return this.complete(id, data.branch, v)
    if (data.targetBranch !== this.d.repo().mainBranch) return this.reject(id, `项目的主工作分支已改为 ${this.d.repo().mainBranch}`, '请告诉用户，需要的话在新的主工作分支上重做')
    const head = await this.tip(data.branch)
    if (head !== v.head) return this.reject(id, `分支 \`${data.branch}\` 的内容在你看过第 ${v.n} 版之后又变了，要先看过新的一版`, '用 quick_change_submit 提交新的一版给用户看')
    const r = await this.d.land(v.head)
    if (r.kind === 'landed') return this.complete(id, data.branch, v)
    if (r.kind === 'invalid') return this.reject(id, r.message, '请检查分支')
    if (r.kind === 'stale') {
      const why = `\`${data.targetBranch}\` 有了新的提交，Architect 正在合入最新内容并重新检查；改动没变就自动合入，变了会请你再看`
      await this.d.reviews.setApproval(id, { ...approval, state: 'updating', reason: why })
      await this.d.board.replyDiscussion(id, this.d.appActor, `暂时没有合入：${why}`, 'discussing')
      this.notify(id, `用户同意合入第 ${v.n} 版，但 ${data.targetBranch} 已经前进。请在 ${data.branch} 上 git merge ${data.targetBranch}（有冲突就解决），再 quick_change_submit(id="${id}", note=…)。改动没变由 app 自动合入，变了会请用户再看`)
      return why
    }
    // 被挡住：排队，解除后自动合入；同一个原因只在讨论里写一次
    const why = r.block === 'release_lock' ? '正在发布' : r.block === 'artifact_lock' ? 'app 正在写入文档' : `集成目录不干净：${r.detail}`
    if (approval.reason !== why) {
      await this.d.reviews.setApproval(id, { ...approval, state: 'waiting', reason: why })
      await this.d.board.replyDiscussion(id, this.d.appActor, `暂时没有合入：${why}。解除后自动合入`, 'discussing')
      if (r.block === 'dirty') this.notify(id, `用户同意合入，但集成目录不干净，需要有人清理，清理后 app 自动合入：${r.detail}`)
    }
    this.arm()
    return `${why}，解除后自动合入`
  }

  private async complete(id: string, branch: string, v: ReviewVersion): Promise<string> {
    const { title } = await this.d.board.getDiscussion(id)
    await this.update((s) => void (s.landed = [...s.landed.filter((x) => x.id !== id), { id, title, commit: v.head }]))
    // 先删分支再写结果：用户看到「已合入」时分支已清理；中途退出时还没有结果，重启会重做这一步
    await this.dropBranch(branch, `refs/heads/${this.d.repo().mainBranch}`)
    await this.d.reviews.finish(id, { kind: 'merged', version: v.n, commit: v.head })
    await this.forget(id)
    this.notify(id, `用户点了「合入」，第 ${v.n} 版已合入（提交 ${shortSha(v.head)}）`)
    return `第 ${v.n} 版已合入`
  }

  private forget(id: string): Promise<void> {
    return this.update((s) => void delete s.items[id])
  }

  // ---------- 其他动作 ----------

  private async convertByUser(id: string): Promise<string> {
    if (this.jobs.has(id)) throw new Error('新的一版正在检查，等结果出来再转为任务')
    return this.serial(async () => {
      const data = await this.d.reviews.data(id)
      const last = data.versions.at(-1) as ReviewVersion
      const task = await this.convert(id, { head: (await this.tip(data.branch)) ?? last.head, body: '', why: '用户点了「转为任务」' })
      this.notify(id, `用户把它转为任务 ${task}，改动已在任务分支上，app 会派给 worker。请用 task_get 核对正文、级别和优先级，不合适就 task_update；工作区里没提交的改动不会带过去`)
      return `已转为任务 ${task}`
    })
  }

  /** 建任务，任务分支从已有的改动切出；审查讨论已开的关闭它。在 serial 里执行。返回任务号。 */
  private async convert(id: string, input: { head: string; body: string; why: string }): Promise<string> {
    const item = (await this.read()).items[id]
    const disc = await this.discussion(id)
    const review = disc ? await this.d.reviews.data(id) : undefined
    const branch = item?.branch ?? (review?.branch as string)
    const topic = input.body === '' && disc ? await this.d.board.currentTopic(id) : undefined
    const about = topic && topic.format !== 'html' ? topic.content.trim() : input.body
    const comments = (review?.threads ?? []).filter((t) => !t.resolved).map((t) => `  - ${t.anchor.path} 第 ${t.anchor.start} 行：${t.entries.filter((e) => e.body !== '').map((e) => e.body.replace(/\s*\n\s*/g, ' ')).join('；')}`)
    const task = await this.d.board.createTask({
      title: item?.title ?? disc?.title ?? id,
      body: [
        `## 背景\n\n原来是小改动直改 ${id}，${input.why}。\n\n${about}`,
        `## 要做什么\n\n- 改动已提交在任务分支上，在它的基础上接着做，不要重新切分支。${comments.length > 0 ? `\n- 处理审查里还没解决的意见：\n${comments.join('\n')}` : ''}`,
        '## 验收条件\n\n- [ ] 「背景」里说明的改动已完成，审查意见已处理\n- [ ] 项目的合并前检查全部通过'
      ].join('\n\n'),
      priority: 'P0',
      level: 3,
      createdBy: this.d.appActor,
      ...(disc ? { discussions: [id] } : {}),
      branchFor: async (taskId) => {
        const name = `task/${taskId}-${slugify(item?.title ?? id)}`
        await this.out(this.d.repo().path, ['branch', '--no-track', name, input.head])
        return name
      }
    })
    if (disc) {
      await this.d.board.replyDiscussion(id, this.d.appActor, `没有合入，转为任务 ${task.id}：${input.why}`)
      await this.d.reviews.finish(id, { kind: 'converted', taskId: task.id })
    }
    await this.forget(id)
    await this.dropBranch(branch, input.head)
    this.d.onTaskCreated()
    return task.id
  }

  private abandon(id: string): Promise<string> {
    return this.serial(async () => {
      await this.d.reviews.finish(id, { kind: 'abandoned', reason: '用户点了「放弃」' })
      this.notify(id, '用户放弃了这个改动，不要再提交；分支还留着')
      return '已放弃'
    })
  }

  /** 撤销已合入的改动：由 Architect 生成反向改动（会经过仓库的提交钩子，也能处理冲突），再走一次审查。 */
  private undo(id: string, v: ReviewVersion): Promise<string> {
    return this.serial(async () => {
      const commits = await this.out(this.d.repo().path, ['rev-list', '--no-merges', `${v.base}..${v.head}`])
      await this.d.reviews.setUndo(id, { at: new Date(this.d.now()).toISOString() })
      await this.d.board.replyDiscussion(id, this.d.appActor, '用户要求撤销：Architect 会做一个反向改动，另开一个审查，你点「合入」后才生效')
      this.notify(
        id,
        `用户要求撤销它。请 quick_change_start(title="撤销：…", undoOf="${id}") 切分支，依次 git revert ${commits.split('\n').map(shortSha).join(' ')}（有冲突就解决，提交说明写上新的编号），再 quick_change_submit。做不了就告诉用户原因`
      )
      return '已通知 Architect 做反向改动，做好后会另开一个审查'
    })
  }

  // ---------- 任务打回时的线索 ----------

  /** 任务合并了：它跑过的完整检查覆盖了之前合入的直改，从清单里去掉。只跑了某个分档（如只改文档）的不算完整检查。 */
  async onTaskMerged(mergeCommit: string): Promise<void> {
    const { landed } = await this.read()
    if (landed.length === 0) return
    const { path } = this.d.repo()
    const files = (await this.out(path, ['diff', '--name-only', '-z', `${mergeCommit}^1`, mergeCommit])).split('\0').filter((f) => f !== '')
    if (tierOf(this.d.mergeChecks(), files)) return
    const covered = new Set<string>()
    for (const q of landed) if ((await this.d.git(path, ['merge-base', '--is-ancestor', q.commit, mergeCommit])).code === 0) covered.add(q.id)
    await this.update((s) => void (s.landed = s.landed.filter((q) => !covered.has(q.id))))
  }

  /** 上次完整检查通过之后合入的直改；没有返回 undefined。 */
  async uncheckedNotice(): Promise<string | undefined> {
    const { landed } = await this.read()
    if (landed.length === 0) return undefined
    return `上次完整检查通过之后合入的直改，先看是不是它们引起的：${landed.map((q) => `${q.id}《${q.title}》（${shortSha(q.commit)}）`).join('、')}`
  }

  // ---------- 生命周期 ----------

  /** 项目激活：重新跑被中断的检查，继续没完成的合入。 */
  async activate(): Promise<void> {
    if (this.active) return
    this.active = true
    this.abort = new AbortController()
    await Promise.all(this.jobs.values()) // 上次停止时被中止、还在收尾的检查
    const { items } = await this.read()
    for (const [id, it] of Object.entries(items)) {
      const recorded = await this.serial(() => this.finishRecorded(id)).catch((e: unknown) => (this.d.log(`[直改] ${id} 补记结果失败：${errText(e)}`), true))
      if (!recorded && it.job) this.launch(id)
    }
    await this.tick()
  }

  /** 上次退出时结果已写下、讨论还没定论 / 关闭：补完。返回这个直改是否已经结束。 */
  private async finishRecorded(id: string): Promise<boolean> {
    const data = await this.d.reviews.data(id).catch(() => undefined)
    const o = data?.outcome
    if (!data || !o || o.kind === 'abandoned') return false
    const open = OPEN.has((await this.d.board.getDiscussion(id)).status)
    if (o.kind === 'merged') {
      if (open) await this.complete(id, data.branch, data.versions.find((v) => v.n === o.version) as ReviewVersion)
    } else if (open) await this.d.reviews.finish(id, o)
    await this.forget(id)
    return true
  }

  stop(): void {
    this.active = false
    this.abort.abort()
    if (this.timer !== undefined) this.d.clearTimer(this.timer)
    this.timer = undefined
  }

  private arm(): void {
    if (!this.active || this.timer !== undefined) return
    this.timer = this.d.setTimer(() => {
      this.timer = undefined
      void this.tick()
    }, QUICK_RETRY_MS)
  }

  /** 重试所有同意了、还没合入的直改。 */
  async tick(): Promise<void> {
    for (const id of Object.keys((await this.read()).items)) {
      try {
        const approval = (await this.d.reviews.data(id).catch(() => undefined))?.approval
        if (approval && approval.state !== 'updating') await this.serial(() => this.land(id))
      } catch (e) {
        this.d.log(`[直改] ${id} 重试合入失败：${errText(e)}`)
        this.arm()
      }
    }
  }

  /** 等正在跑的检查结束（测试用）。 */
  async settled(): Promise<void> {
    await Promise.all(this.jobs.values())
    await this.chain
  }
}

/** 直改的上限说明，工具描述与提示词共用。 */
export const QUICK_LIMIT_TEXT = `功能代码增删合计少于 ${QUICK_LINE_LIMIT} 行、不超过 ${QUICK_MAX_FILES} 个文件（单元测试和锁文件不计）`
