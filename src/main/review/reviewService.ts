import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { USER_AUTHOR } from '@flagship/board-core'
import type { Discussion } from '../../shared/types'
import { placeAnchor } from '../../shared/review/anchors'
import { countChanges, splitLines } from '../../shared/review/lineDiff'
import { filesSincePrevious } from '../../shared/review/reviewDiff'
import type { ReviewAction, ReviewAnchor, ReviewApproval, ReviewChecks, ReviewData, ReviewDraft, ReviewDrafts, ReviewFile, ReviewFileInfo, ReviewMode, ReviewOutcome, ReviewPlacement, ReviewThread, ReviewVersion, ReviewView } from '../../shared/review/types'
import { REVIEW_ACTIONS } from '../../shared/review/types'
import type { BoardStore } from '../store/boardStore'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { ReviewSnapshot } from './reviewSnapshot'
import { checksText, repliesText, reviewSummaryText, shortSha, submittedText, versionText, type SubmittedItem } from './reviewText'

/**
 * 「审查」话题（docs/requirements/quick-change.md §3）：改动的各个版本、检查结果、按行意见与草稿。
 *
 * 存放在话题的数据目录 `discussions/D-n/review/`：
 * - `review.json`：分支、版本清单、意见；
 * - `v<n>.json`：该版本全部改动文件的内容——不依赖改动分支还在不在；
 * - `drafts.json`：用户没提交的意见。
 * 状态沿用话题的状态：等用户 needs-user / 修改中 answered、discussing / 已合入 settled / 已放弃 closed。
 *
 * 直改（quickChangeService.ts）经由 create / addVersion / setChecks / setState / setApproval / finish 使用它，并用 setActions 接上合入等按钮。
 */

/** 动作的实现：version 是用户点按钮时看的那一版，只能处理这一版。返回给用户看的结果说明。 */
export type ReviewActionHandler = (input: { id: string; version: ReviewVersion; targetBranch: string; branch: string }) => Promise<string>

export interface ReviewServiceDeps {
  /** 项目数据目录 */
  dir: string
  board: BoardStore
  /** 项目设置里的主工作分支（合入到哪里） */
  targetBranch: () => string
  /** 读取改动分支相对目标分支的改动 */
  snapshot: (targetBranch: string, branch: string) => Promise<ReviewSnapshot>
  now: () => number
  /** app 自己写讨论记录时的名字 */
  appActor: string
  /** 数据变了，通知界面刷新 */
  onChange: () => void
}

const CHECK_OUTPUT_LIMIT = 100_000
const DRAFT_LIMIT = 200
const OPEN: ReadonlySet<Discussion['status']> = new Set<Discussion['status']>(['needs-user', 'answered', 'discussing'])

const infoOf = ({ path, oldPath, change, group, kind, added, removed }: ReviewFile): ReviewFileInfo => ({ path, ...(oldPath !== undefined ? { oldPath } : {}), change, group, kind, added, removed })

/** 检查输出只留末尾：失败原因通常在最后。 */
const trimChecks = (c: ReviewChecks): ReviewChecks => {
  const cut = (runs: ReviewChecks['direct']): ReviewChecks['direct'] => runs?.map((r) => ({ ...r, output: r.output.length > CHECK_OUTPUT_LIMIT ? `（前面的输出已省略）\n${r.output.slice(-CHECK_OUTPUT_LIMIT)}` : r.output }))
  return { ...(c.direct ? { direct: cut(c.direct) } : {}), ...(c.tests ? { tests: cut(c.tests) } : {}) }
}

/** 去掉一个可选字段。 */
function omit<T extends object, K extends keyof T>(o: T, k: K): Omit<T, K> {
  const { [k]: _dropped, ...rest } = o
  void _dropped
  return rest
}

export class ReviewService {
  private actions: Partial<Record<ReviewAction, ReviewActionHandler>> = {}

  /** 合入意向被撤回时调用：等正在进行的自动合入停下、恢复分支 */
  onWithdraw: (id: string) => Promise<void> = async () => undefined

  constructor(private readonly d: ReviewServiceDeps) {}

  /** 接上「合入 / 转为任务 / 放弃」；没接上的动作界面不会显示成可点。 */
  setActions(actions: Partial<Record<ReviewAction, ReviewActionHandler>>): void {
    this.actions = actions
  }

  // ---------- 文件 ----------

  private dirOf(id: string): string {
    if (!/^D-\d+$/.test(id)) throw new Error(`话题编号不合法：${id}`)
    return join(this.d.dir, 'discussions', id, 'review')
  }

  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return withLock(join(this.dirOf(id), 'review.lock'), fn)
  }

  private async read(id: string): Promise<ReviewData> {
    try {
      return JSON.parse(await readFile(join(this.dirOf(id), 'review.json'), 'utf8')) as ReviewData
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${id} 不是审查话题，或它的改动数据不在了`, { cause: e })
      throw e
    }
  }

  private write(id: string, data: ReviewData): Promise<void> {
    return writeFileAtomic(join(this.dirOf(id), 'review.json'), JSON.stringify(data))
  }

  private async readFiles(id: string, n: number): Promise<ReviewFile[]> {
    return JSON.parse(await readFile(join(this.dirOf(id), `v${n}.json`), 'utf8')) as ReviewFile[]
  }

  private async readDrafts(id: string): Promise<ReviewDrafts> {
    try {
      return JSON.parse(await readFile(join(this.dirOf(id), 'drafts.json'), 'utf8')) as ReviewDrafts
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { overall: '', items: [] }
      throw e
    }
  }

  private writeDrafts(id: string, drafts: ReviewDrafts): Promise<void> {
    return writeFileAtomic(join(this.dirOf(id), 'drafts.json'), JSON.stringify(drafts))
  }

  /** 审查还没结束才能继续；返回话题。 */
  private async assertOpen(id: string): Promise<Discussion> {
    const disc = await this.d.board.getDiscussion(id)
    if (!disc.review) throw new Error(`${id} 不是审查话题`)
    if (!OPEN.has(disc.status)) throw new Error(`${id} 的审查已经结束，不能再修改`)
    return disc
  }

  // ---------- 直改用的接口 ----------

  /** 创建审查：读取改动、建话题（等用户）。body 写改了什么、为什么改。 */
  async create(input: { title: string; body: string; branch: string; actor: string; note?: string; checks?: ReviewChecks; inputSeq?: number; /** 预留的话题编号（BoardStore.reserveDiscussionId） */ id?: string; /** 已经读好的改动（检查过的就是它）；缺省现读 */ snapshot?: ReviewSnapshot }): Promise<Discussion> {
    const targetBranch = this.d.targetBranch()
    const snap = input.snapshot ?? await this.d.snapshot(targetBranch, input.branch)
    if (snap.files.length === 0) throw new Error(`分支 ${input.branch} 相对 ${targetBranch} 没有改动`)
    const version = this.versionOf(1, snap, input.actor, input.note ?? '首次提交审查', input.checks)
    const disc = await this.d.board.createDiscussion({
      title: input.title,
      body: input.body,
      needsUser: true,
      createdBy: input.actor,
      review: true,
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}),
      prepare: async (id) => {
        await mkdir(this.dirOf(id), { recursive: true })
        await writeFileAtomic(join(this.dirOf(id), 'v1.json'), JSON.stringify(snap.files))
        await this.write(id, { targetBranch, branch: input.branch, versions: [version], threads: [] })
      }
    })
    this.d.onChange()
    return disc
  }

  /**
   * 追加一版：重新读取改动分支，状态回到等用户。内容和分叉点都没变时报错。
   * approved：改动和用户同意合入的那一版一样，不再问用户，合入意向转到这一版。
   */
  async addVersion(id: string, input: { actor: string; note: string; checks?: ReviewChecks; snapshot?: ReviewSnapshot; approved?: boolean }): Promise<ReviewVersion> {
    if (input.note.trim() === '') throw new Error('追加版本必须写明这一版改了什么')
    const version = await this.locked(id, async () => {
      await this.assertOpen(id)
      const data = await this.read(id)
      const last = data.versions[data.versions.length - 1] as ReviewVersion
      const snap = input.snapshot ?? (await this.d.snapshot(data.targetBranch, data.branch))
      if (snap.head === last.head && snap.base === last.base) throw new Error(`分支 ${data.branch} 没有新的提交，还是第 ${last.n} 版`)
      if (snap.files.length === 0) throw new Error(`分支 ${data.branch} 相对 ${data.targetBranch} 已经没有改动`)
      const v = this.versionOf(last.n + 1, snap, input.actor, input.note.trim(), input.checks)
      await writeFileAtomic(join(this.dirOf(id), `v${v.n}.json`), JSON.stringify(snap.files))
      const { approval } = data
      const rest = omit(omit(data, 'approval'), 'outcome')
      if (input.approved && !approval) throw new Error(`${id} 的合入意向已经取消（用户又提了意见）`)
      await this.write(id, { ...rest, versions: [...data.versions, v], ...(input.approved && approval ? { approval: { ...approval, version: v.n, state: 'landing' as const } } : {}) })
      return v
    })
    await this.d.board.replyDiscussion(id, input.actor, versionText(version), input.approved ? undefined : 'needs-user')
    this.d.onChange()
    return version
  }

  private versionOf(n: number, snap: ReviewSnapshot, author: string, note: string, checks: ReviewChecks = {}): ReviewVersion {
    return { n, base: snap.base, head: snap.head, at: new Date(this.d.now()).toISOString(), author, note, files: snap.files.map(infoOf), checks: trimChecks(checks) }
  }

  /** 更新某一版的检查结果（运行中 / 通过 / 失败都可以写）。 */
  async setChecks(id: string, n: number, checks: ReviewChecks): Promise<void> {
    await this.locked(id, async () => {
      const data = await this.read(id)
      if (!data.versions.some((v) => v.n === n)) throw new Error(`${id} 没有第 ${n} 版`)
      await this.write(id, { ...data, versions: data.versions.map((v) => (v.n === n ? { ...v, checks: trimChecks(checks) } : v)) })
    })
    this.d.onChange()
  }

  /** 修改中 ↔ 等用户；结束审查用 finish。 */
  async setState(id: string, state: 'revising' | 'waiting', actor: string): Promise<void> {
    const disc = await this.assertOpen(id)
    const waiting = disc.status === 'needs-user'
    if (waiting !== (state === 'waiting')) await this.d.board.setDiscussionStatus(id, actor, state === 'waiting' ? 'needs-user' : 'discussing')
  }

  /** 审查的原始数据（直改用）。 */
  data(id: string): Promise<ReviewData> {
    return this.read(id)
  }

  /** 某一版的改动文件全文（直改比较两版用）。 */
  filesOf(id: string, n: number): Promise<ReviewFile[]> {
    return this.readFiles(id, n)
  }

  /** 记下 / 更新 / 清除用户的合入意向；undefined = 清除。 */
  async setApproval(id: string, approval: ReviewApproval | undefined): Promise<void> {
    await this.locked(id, async () => {
      const rest = omit(await this.read(id), 'approval')
      await this.write(id, { ...rest, ...(approval ? { approval } : {}) })
    })
    this.d.onChange()
  }

  /** 更新合入意向的进度；用户已经撤回（或又同意了另一次）就不写，返回 false。 */
  async updateApproval(id: string, approval: ReviewApproval): Promise<boolean> {
    const ok = await this.locked(id, async () => {
      const data = await this.read(id)
      if (data.approval?.at !== approval.at) return false
      await this.write(id, { ...data, approval })
      return true
    })
    if (ok) this.d.onChange()
    return ok
  }

  /** 用户又有话说、放弃或转为任务：之前点的「合入」作废。 */
  async withdraw(id: string): Promise<void> {
    if ((await this.read(id)).approval) await this.setApproval(id, undefined)
    await this.onWithdraw(id)
  }

  /** 记下用户要求撤销（discussion 为反向改动的审查话题）；undefined = 清除。 */
  async setUndo(id: string, undo: ReviewData['undo']): Promise<void> {
    await this.locked(id, async () => {
      const rest = omit(await this.read(id), 'undo')
      await this.write(id, { ...rest, ...(undo ? { undo } : {}) })
    })
    this.d.onChange()
  }

  /** 已合入的可以撤销；已经在撤销的不能重复，除非那次撤销被放弃了。 */
  private async canUndo(data: ReviewData): Promise<boolean> {
    if (data.outcome?.kind !== 'merged') return false
    if (!data.undo) return true
    if (data.undo.discussion === undefined) return false
    const again = await this.d.board.getDiscussion(data.undo.discussion).catch(() => undefined)
    return again?.status === 'closed' && (await this.read(again.id).catch(() => undefined))?.outcome?.kind !== 'converted'
  }

  /**
   * 结束审查。合入：把最终版本、分支、提交号和检查结果写进正文的结论段并定论；放弃 / 转为任务：关闭话题并写明原因。
   * 只记录结果，不动 git；commit 是合入后目标分支上的提交。
   */
  async finish(id: string, outcome: { kind: 'merged'; version: number; commit: string } | { kind: 'converted'; taskId: string } | { kind: 'abandoned'; reason: string }): Promise<void> {
    const actor = this.d.appActor
    const { data, disc } = await this.locked(id, async () => {
      const open = await this.assertOpen(id)
      const cur = await this.read(id)
      if (outcome.kind === 'merged' && !cur.versions.some((v) => v.n === outcome.version)) throw new Error(`${id} 没有第 ${outcome.version} 版`)
      const saved: ReviewOutcome =
        outcome.kind === 'merged' ? { kind: 'merged', version: outcome.version, branch: cur.targetBranch, commit: outcome.commit } : outcome.kind === 'converted' ? { kind: 'converted', taskId: outcome.taskId } : { kind: 'abandoned' }
      await this.write(id, { ...omit(cur, 'approval'), outcome: saved })
      return { data: cur, disc: open }
    })
    if (outcome.kind === 'merged') {
      const v = data.versions.find((x) => x.n === outcome.version) as ReviewVersion
      const topic = await this.d.board.currentTopic(disc.id)
      const body = topic.format === 'md' ? topic.content.replace(/\n*^## 结论[ \t]*$[\s\S]*/m, '').trimEnd() : ''
      const facts = [`- 合入版本：第 ${v.n} 版`, `- 合入分支：\`${data.targetBranch}\``, `- 提交：${shortSha(outcome.commit)}`, `- ${checksText(v.checks, v.files)}`].join('\n')
      await this.d.board.updateTopic(id, actor, { format: 'md', content: `${body}\n\n## 结论\n\n${facts}` }, `第 ${v.n} 版已合入，写入结论`)
      await this.d.board.replyDiscussion(id, actor, `第 ${v.n} 版已合入 \`${data.targetBranch}\`（提交 ${shortSha(outcome.commit)}）`, 'settled', { reviewFinish: true })
    } else {
      await this.d.board.replyDiscussion(id, actor, outcome.kind === 'converted' ? `已转为任务 ${outcome.taskId}，改动留在分支 \`${data.branch}\` 上` : `已放弃，不合入：${outcome.reason}`, 'closed', { reviewFinish: true })
    }
    this.d.onChange()
  }

  // ---------- 用户 ----------

  /** 界面要显示的内容；version 缺省 = 最新版，mode = prev 时只看相对上一版的改动。 */
  async view(id: string, version?: number, mode: ReviewMode = 'base'): Promise<ReviewView> {
    const data = await this.read(id)
    const latest = data.versions[data.versions.length - 1] as ReviewVersion
    const n = version ?? latest.n
    if (!data.versions.some((v) => v.n === n)) throw new Error(`${id} 没有第 ${n} 版`)
    const files = this.filesByVersion(id)
    const cur = await files(n)
    const prevMode = mode === 'prev' && n > 1
    const place = async (a: ReviewAnchor): Promise<ReviewPlacement> => placeAnchor(a, await files(a.version), cur)
    const drafts = await this.readDrafts(id)
    return {
      id,
      targetBranch: data.targetBranch,
      branch: data.branch,
      versions: data.versions,
      ...(data.outcome ? { outcome: data.outcome } : {}),
      ...(data.approval ? { approval: data.approval } : {}),
      ...(data.undo ? { undo: data.undo } : {}),
      version: n,
      mode: prevMode ? 'prev' : 'base',
      files: prevMode ? filesSincePrevious(await files(n - 1), cur, countChanges) : cur,
      // 看旧版时不显示之后的版本上才写的意见
      threads: await Promise.all(data.threads.filter((t) => t.anchor.version <= n).map(async (t) => ({ ...t, place: await place(t.anchor) }))),
      drafts: await Promise.all(drafts.items.filter((x) => !x.anchor || x.anchor.version <= n).map(async (x) => (x.anchor ? { ...x, place: await place(x.anchor) } : x))),
      overallDraft: drafts.overall,
      actions: await this.availableActions(id, data)
    }
  }

  /** 现在能点的动作：接上了的，且审查处在对应的阶段。 */
  private async availableActions(id: string, data: ReviewData): Promise<ReviewAction[]> {
    const open = OPEN.has((await this.d.board.getDiscussion(id)).status)
    const undo = !open && (await this.canUndo(data))
    return REVIEW_ACTIONS.filter((a) => this.actions[a] !== undefined && (a === 'undo' ? undo : open))
  }

  /** 按版本读取改动文件，同一次调用里每版只读一次。 */
  private filesByVersion(id: string): (n: number) => Promise<ReviewFile[]> {
    const cache = new Map<number, Promise<ReviewFile[]>>()
    return (n) => {
      const hit = cache.get(n) ?? this.readFiles(id, n)
      cache.set(n, hit)
      return hit
    }
  }

  /** 存一条草稿（按 id 覆盖）；新意见的代码以存下来的版本内容为准，不信界面传来的。 */
  async saveDraft(id: string, draft: { id: string; body: string; threadId?: string; anchor?: Omit<ReviewAnchor, 'code'> }): Promise<void> {
    await this.locked(id, async () => {
      await this.assertOpen(id)
      const data = await this.read(id)
      let anchor: ReviewAnchor | undefined
      if (draft.threadId !== undefined) {
        if (!data.threads.some((t) => t.id === draft.threadId)) throw new Error(`没有意见 ${draft.threadId}`)
      } else {
        const a = draft.anchor
        if (!a) throw new Error('意见缺少位置')
        if (!data.versions.some((v) => v.n === a.version)) throw new Error(`${id} 没有第 ${a.version} 版`)
        const file = (await this.readFiles(id, a.version)).find((f) => f.path === a.path)
        const lines = splitLines(a.side === 'old' ? file?.oldText : file?.newText).lines
        if (a.start < 1 || a.end < a.start || a.end > lines.length) throw new Error(`${a.path} 没有第 ${a.start}–${a.end} 行`)
        anchor = { version: a.version, path: a.path, side: a.side, start: a.start, end: a.end, code: lines.slice(a.start - 1, a.end) }
      }
      const drafts = await this.readDrafts(id)
      const next: ReviewDraft = { id: draft.id, body: draft.body, ...(anchor ? { anchor } : { threadId: draft.threadId as string }) }
      const i = drafts.items.findIndex((x) => x.id === draft.id)
      if (i < 0 && drafts.items.length >= DRAFT_LIMIT) throw new Error(`未提交的意见已有 ${DRAFT_LIMIT} 条，请先提交`)
      await this.writeDrafts(id, { ...drafts, items: i < 0 ? [...drafts.items, next] : drafts.items.map((x, k) => (k === i ? next : x)) })
    })
  }

  async deleteDraft(id: string, draftId: string): Promise<void> {
    await this.locked(id, async () => {
      const drafts = await this.readDrafts(id)
      await this.writeDrafts(id, { ...drafts, items: drafts.items.filter((x) => x.id !== draftId) })
    })
  }

  async saveOverallDraft(id: string, text: string): Promise<void> {
    await this.locked(id, async () => this.writeDrafts(id, { ...(await this.readDrafts(id)), overall: text }))
  }

  /**
   * 把全部草稿和整体意见一次提交：记进意见与讨论记录，状态变为修改中，清空草稿。
   * 返回更新后的话题与提交的全文（由调用方发给 Architect）。写讨论记录失败时意见与草稿都恢复原样。
   */
  async submit(id: string, overall: string): Promise<{ discussion: Discussion; text: string; seq: number }> {
    const r = await this.locked(id, async () => {
      await this.assertOpen(id)
      const data = await this.read(id)
      const drafts = await this.readDrafts(id)
      const at = new Date(this.d.now()).toISOString()
      const threads = data.threads.map((t) => ({ ...t, entries: [...t.entries] }))
      const items: SubmittedItem[] = []
      for (const draft of drafts.items) {
        const known = threads.find((t) => t.id === draft.threadId)
        if (known) {
          // 没有文字也没有重新打开的回复等于什么都没说
          if (draft.body.trim() === '' && !known.resolved) continue
          items.push({ thread: known, draft, reopened: known.resolved })
          known.entries.push({ author: USER_AUTHOR, at, body: draft.body.trim(), ...(known.resolved ? { action: 'reopen' as const } : {}) })
          known.resolved = false
        } else if (draft.anchor && draft.body.trim() !== '') {
          const thread: ReviewThread = { id: `C-${threads.length + 1}`, anchor: draft.anchor, resolved: false, entries: [{ author: USER_AUTHOR, at, body: draft.body.trim() }] }
          threads.push(thread)
          items.push({ thread, draft, reopened: false })
        }
      }
      if (items.length === 0 && overall.trim() === '') throw new Error('没有要提交的意见')
      const text = submittedText(items, overall, data.versions[data.versions.length - 1] as ReviewVersion)
      // 又提了意见 = 还不想合入：之前点的「合入」作废
      await this.write(id, { ...omit(data, 'approval'), threads })
      try {
        let seq = 0
        const discussion = await this.d.board.replyDiscussion(id, USER_AUTHOR, text, undefined, { answerIfNeedsUser: true, onSaved: (n) => (seq = n) })
        await this.writeDrafts(id, { overall: '', items: [] })
        return { discussion, text, seq }
      } catch (e) {
        await this.write(id, data)
        throw e
      }
    })
    await this.onWithdraw(id)
    this.d.onChange()
    return r
  }

  /** 用户点「合入 / 转为任务 / 放弃」：version 必须是最新版——看到什么就处理什么。 */
  async runAction(id: string, action: ReviewAction, version: number): Promise<string> {
    const handler = this.actions[action]
    if (!handler) throw new Error('这个操作还没有接上')
    const data = await this.read(id)
    if (action !== 'undo') await this.assertOpen(id)
    else if (!(await this.canUndo(data))) throw new Error(`${id} 现在不能撤销`)
    const latest = data.versions[data.versions.length - 1] as ReviewVersion
    if (version !== latest.n) throw new Error(`已经有第 ${latest.n} 版，请看过最新版再操作`)
    return handler({ id, version: latest, targetBranch: data.targetBranch, branch: data.branch })
  }

  // ---------- Architect ----------

  /** 逐条回复意见并标记是否解决；任何一条不合法则全部不写。 */
  async replyThreads(id: string, actor: string, replies: ReadonlyArray<{ comment: string; body: string; resolved?: boolean }>): Promise<ReviewThread[]> {
    const threads = await this.locked(id, async () => {
      await this.assertOpen(id)
      const data = await this.read(id)
      const at = new Date(this.d.now()).toISOString()
      const next = data.threads.map((t) => ({ ...t, entries: [...t.entries] }))
      for (const r of replies) {
        const t = next.find((x) => x.id === r.comment)
        if (!t) throw new Error(`${id} 没有意见 ${r.comment}`)
        if (r.body.trim() === '' && !r.resolved) throw new Error(`${r.comment}：回复不能为空`)
        t.entries.push({ author: actor, at, body: r.body.trim(), ...(r.resolved ? { action: 'resolve' as const } : {}) })
        if (r.resolved !== undefined) t.resolved = r.resolved
      }
      await this.write(id, { ...data, threads: next })
      return next
    })
    await this.d.board.replyDiscussion(id, actor, repliesText(replies.map((r) => ({ id: r.comment, body: r.body, resolved: r.resolved === true }))))
    this.d.onChange()
    return threads
  }

  /** discussion_get 用的文字：版本、文件、检查结果、每条意见及它在最新版里的位置。 */
  async summary(id: string): Promise<string> {
    const v = await this.view(id)
    return reviewSummaryText({
      ...v,
      threads: v.threads.map((t) => ({ ...t, where: t.place.outdated ? '最新版里那几行已经变了' : t.place.start === t.place.end ? `最新版在第 ${t.place.start} 行` : `最新版在第 ${t.place.start}–${t.place.end} 行` }))
    })
  }
}
