import { join } from 'node:path'
import type { Task } from '../../shared/types'
import { collectDirtyDetail, formatDirtyDetail } from '../git/integrationDirty'
import { ARTIFACT_LOCK, RELEASE_LOCK, type ArtifactGitDeps } from '../artifacts/artifactGit'
import type { LandingGroup, LandingResult } from '../git/reviewLanding'
import type { MessageKind } from './delivery'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/**
 * 合并流程的 app 通知（D-81 q5，TK-422）：
 * - 合并请求 → 注入 reviewer；合并结果 → 注入任务负责人（worker 与 reviewer 不再互相 SendMessage 通知）；
 * - reviewer 暂缓合并（发布锁 / 文档锁 / 主工作目录不干净）→ app 记下原因，条件解除后唤醒并通知 reviewer；
 * - 主工作分支的快进被挡住（TK-514，reviewer 已在自己的 worktree 验证完）→ app 记下待快进的提交，原因解除后自动快进并记录合并结果。
 */

/** checkOutput 在通知里只保留末尾这么多字符（完整内容在任务的打回原因里）。 */
export const CHECK_OUTPUT_TAIL = 600

const quoteTitle = (t: Pick<Task, 'title'>): string => `《${t.title}》`

/** 合并请求：注入 reviewer。 */
export const mergeRequestMessage = (t: Pick<Task, 'id' | 'title' | 'branch'>, ownerLabel: string): string =>
  `${FLAGSHIP_EVENT} 合并请求 ${t.id}${quoteTitle(t)}，分支 ${t.branch ?? '（未知）'}，负责人 ${ownerLabel}`

const tail = (s: string, n: number): string => (s.length > n ? `…${s.slice(s.length - n)}` : s)

/** 合并结果：注入任务负责人（已合并 / 被打回）。 */
export function mergeResultMessage(t: Pick<Task, 'id' | 'title' | 'status' | 'mergeCommit' | 'reviewNote' | 'lastRejection' | 'conflicts'> & Partial<Pick<Task, 'parentId'>>, opinionFrom = 'reviewer 意见'): string {
  if (t.status === 'merged') {
    return `${FLAGSHIP_EVENT} ${t.id}${quoteTitle(t)} ${t.parentId ? `已合入父任务 ${t.parentId} 的分支` : '已合并'}${t.mergeCommit ? `（提交 ${t.mergeCommit.slice(0, 7)}）` : ''}${t.reviewNote ? `。${opinionFrom}（非阻塞）：${t.reviewNote}` : ''}`
  }
  const r = t.lastRejection
  const parts = [`原因 ${r?.reason ?? 'other'}`]
  const conflicts = r?.conflicts ?? t.conflicts ?? []
  if (conflicts.length > 0) parts.push(`冲突文件：${conflicts.join(', ')}`)
  if (r?.note) parts.push(`说明：${r.note}`)
  if (r?.checkOutput) parts.push(`checkOutput 末尾：${tail(r.checkOutput.trim(), CHECK_OUTPUT_TAIL)}`)
  return `${FLAGSHIP_EVENT} ${t.id}${quoteTitle(t)} 合并被打回（${parts.join('；')}）。task_get 看全文，处理后再 merge_request`
}

export const resumeMergeMessage = (ids: readonly string[]): string => `${FLAGSHIP_EVENT} 合并暂缓的原因已解除，可以继续合并：${ids.join('、')}（task_list 确认仍是 review 状态再处理）`

export const dirtyAlertMessage = (ids: readonly string[], minutes: number, detail: string): string =>
  `${FLAGSHIP_EVENT} 主工作目录已连续 ${minutes} 分钟不干净（${detail}），暂缓合并 / 快进的任务：${ids.join('、')}。需要有人清理主工作目录（或通知用户）后才能继续`

/** 验证期间主工作分支前进了（TK-514）：快进被拒，要 reviewer 在合并临时分支上合入最新主工作分支后重新验证。 */
export const STALE_LANDING_HINT = '主工作分支已前进，请在合并临时分支上合入最新主工作分支后重新验证'

export function staleLandingText(main: string, files: readonly string[]): string {
  const shown = files.slice(0, 20)
  const list = files.length > 0 ? `；主工作分支新增改动 ${files.length} 个文件：${shown.join(', ')}${files.length > shown.length ? ' 等' : ''}（重新验证按这些改动分档，只多了文档就只跑文档档）` : ''
  return `${STALE_LANDING_HINT}（当前 ${main.slice(0, 7)}：git merge --no-edit ${main.slice(0, 7)}，重跑检查后用新的 HEAD 再调 merge_result）${list}`
}

export const staleLandingMessage = (taskId: string, text: string): string => `${FLAGSHIP_EVENT} ${taskId} 暂缓的快进没有完成：${text}`

export type DeferReason = 'release_lock' | 'artifact_lock' | 'dirty' | 'resource' | 'checks'

export const DEFER_REASON_LABEL: Record<DeferReason, string> = {
  release_lock: '发布同步中（flagship-release.lock）',
  artifact_lock: '文档写入中（flagship-artifact.lock）',
  dirty: '主工作目录不干净',
  resource: '本机计算资源被独占',
  checks: '合并检查还没配置好'
}

/** 主工作目录不干净超过这个时长，通知 Architect。 */
export const DIRTY_ALERT_MS = 30 * 60_000
/** 暂缓条件的检查间隔。 */
export const DEFER_CHECK_MS = 15_000

/** reviewer 验证通过、等待 app 快进主工作分支的合并（TK-514）。 */
export interface PendingLanding {
  /** 合并临时分支验证通过后的 HEAD */
  commit: string
  /** merge_result 的 note（审查意见） */
  note?: string
  /** 调用 merge_result 的会话（记录合并结果的 actor） */
  actor: string
  /** 一起合入的子仓库（app 合并多仓库项目的任务） */
  group?: LandingGroup
  /** 快进哪个分支；不填 = 主工作分支（子任务合入父任务的分支） */
  target?: string
  /** 快进后怎么记录（commit = 快进后的提交）；不填 = 任务转为已合并 */
  record?: (commit: string) => Promise<void>
  /** 把主工作分支同步进父任务分支：和任务状态无关，只看 valid */
  sync?: boolean
  /** 重试快进前确认验证仍然有效（app 自动合并）；返回 false 时放弃这次快进 */
  valid?: () => Promise<boolean>
  /** 暂缓结束时回调（app 自动合并）：没有快进成的由它处理，不再通知 reviewer */
  onSettled?: (r: 'landed' | 'dropped') => void
}

interface Deferral {
  reason: DeferReason
  detail?: string
  since: number
  land?: PendingLanding
}

export interface MergeDeferDeps {
  git: ArtifactGitDeps['git']
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 主工作目录（根仓库）与主工作分支 */
  repo: () => { path: string; mainBranch: string }
  /** 文件是否存在（测试注入模拟锁文件） */
  exists: (path: string) => Promise<boolean>
  /** 任务当前状态；不存在返回 undefined。已离开 review 的暂缓记录会被丢弃 */
  taskStatus: (id: string) => Promise<Task['status'] | undefined>
  notifyReviewer: (key: string, text: string) => void
  notifyArchitect: (key: string, text: string) => void
  /** 本机计算资源不处于共享状态时的说明（如「资源被独占至 08:00」）；共享返回 undefined（TK-492） */
  resourceBusy?: () => string | undefined
  /** 新项目的合并检查还没配置好时的说明（TK-723）；可以合并返回 undefined */
  checksPending?: () => Promise<string | undefined>
  /** 把主工作分支快进到 commit（TK-514，reviewLanding.landReviewedCommit）；缺省时不支持快进暂缓 */
  land?: (commit: string, target?: string, group?: LandingGroup) => Promise<LandingResult>
  /** reviewer 登记的合并：快进前核对子仓库是否都已合入（每次尝试都核对，包括暂缓后的重试）；不能快进时返回原因 */
  gate?: (taskId: string) => Promise<string | undefined>
  /** 暂缓的快进完成后记录合并结果（任务转 merged、通知负责人） */
  onLanded?: (taskId: string, landing: PendingLanding, commit: string) => Promise<void>
  log?: (m: string) => void
}

/**
 * 记录 reviewer 暂缓的合并，条件解除后通知它继续（TK-422）。只在内存里：app 重启后 reviewer 被唤醒时会从 task_list 重新处理 review 任务。
 * 条件：发布锁 / 文档锁文件消失；主工作目录恢复干净（无未提交改动、在主工作分支、没有 MERGE_HEAD）。
 */
export class MergeDeferTracker {
  private readonly entries = new Map<string, Deferral>()
  private timer: unknown
  private running = false
  private dirtyAlerted = false
  /** 快进串行执行（merge_result 与定时重试不会同时快进同一个提交） */
  private landing: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: MergeDeferDeps) {}

  private landSerial(taskId: string, landing: PendingLanding): Promise<LandingResult> {
    const { commit, target, group } = landing
    const land = this.deps.land
    if (!land) return Promise.resolve({ kind: 'invalid', message: '当前环境不支持由 app 快进主工作分支' })
    const next = this.landing.then(async (): Promise<LandingResult> => {
      // app 自己合并的（有 onSettled）由它保证各仓库一起合入
      const missing = landing.onSettled === undefined ? await this.deps.gate?.(taskId) : undefined
      return missing === undefined ? land(commit, target, group) : { kind: 'invalid', message: missing }
    })
    this.landing = next.catch(() => undefined)
    return next
  }

  /**
   * merge_result 带 commit（TK-514）：立即尝试快进；被锁 / 主工作目录挡住时记为暂缓，原因解除后自动重试并记录合并结果。
   * 返回本次尝试的结果（landed / stale / invalid 由调用方处理；blocked 已记下暂缓）。
   */
  async landOrDefer(taskId: string, landing: PendingLanding): Promise<LandingResult> {
    const r = await this.landSerial(taskId, landing)
    if (r.kind === 'blocked') {
      const prev = this.entries.get(taskId)
      this.entries.set(taskId, { reason: r.block, detail: r.detail, since: prev?.reason === r.block ? prev.since : this.deps.now(), land: landing })
      this.arm()
    } else this.entries.delete(taskId)
    return r
  }

  /** reviewer 暂缓任务（merge_defer）；同一任务重复暂缓只更新原因，保留最初时间。 */
  defer(taskId: string, reason: DeferReason, detail?: string): void {
    const prev = this.entries.get(taskId)
    // 已在等快进的（TK-514）保留待快进的提交：快进只动主工作目录的引用，到时照样自动完成
    if (prev?.land) return
    this.entries.set(taskId, { reason, ...(detail ? { detail } : {}), since: prev?.reason === reason ? prev.since : this.deps.now() })
    this.arm()
  }

  /** 放弃等待快进（合并被取消 / 作废）。 */
  drop(taskId: string): void {
    this.entries.delete(taskId)
  }

  /** 正在等快进的任务（验证已通过）。 */
  get landings(): readonly string[] {
    return [...this.entries].filter(([, d]) => d.land).map(([id]) => id)
  }

  get pending(): readonly string[] {
    return [...this.entries.keys()]
  }

  start(): void {
    this.running = true
    this.arm()
  }

  stop(): void {
    this.running = false
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    this.timer = undefined
  }

  private arm(): void {
    if (!this.running || this.timer !== undefined || this.entries.size === 0) return
    this.timer = this.deps.setTimer(() => {
      this.timer = undefined
      void this.tick()
        .catch((e: unknown) => this.deps.log?.(`[合并暂缓] 检查失败：${e instanceof Error ? e.message : String(e)}`))
        .finally(() => this.arm())
    }, DEFER_CHECK_MS)
  }

  /** 检查一轮（测试直接调用）：解除的条件合并成一条通知；不干净超时通知 Architect（只一次）。 */
  async tick(): Promise<void> {
    const { path, mainBranch } = this.deps.repo()
    for (const id of [...this.entries.keys()]) {
      const land = this.entries.get(id)?.land
      if (land?.sync || (await this.deps.taskStatus(id)) === 'review') continue
      this.entries.delete(id)
      land?.onSettled?.('dropped')
    }
    if (this.entries.size === 0) {
      this.dirtyAlerted = false
      return
    }
    const commonDir = (await this.deps.git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
    const cleared: string[] = []
    const dirtyIds: string[] = []
    let dirtySince = Number.POSITIVE_INFINITY
    let dirtyDetail = ''
    let dirtyChecked: string | undefined | null = null
    for (const [id, d] of [...this.entries]) {
      let blocked: boolean
      if (d.land) {
        blocked = await this.retryLanding(id, d, d.land)
        if (blocked && d.reason === 'dirty') {
          dirtyIds.push(id)
          dirtySince = Math.min(dirtySince, d.since)
          dirtyDetail = d.detail ?? ''
        }
        // 快进的结果已自行处理（记录合并 / 通知 reviewer），不走「原因已解除」通知
        continue
      }
      if (d.reason === 'resource') blocked = this.deps.resourceBusy?.() !== undefined
      else if (d.reason === 'checks') blocked = (await this.deps.checksPending?.()) !== undefined
      else if (d.reason === 'release_lock') blocked = await this.deps.exists(join(commonDir, RELEASE_LOCK))
      else if (d.reason === 'artifact_lock') blocked = await this.deps.exists(join(commonDir, ARTIFACT_LOCK))
      else {
        if (dirtyChecked === null) dirtyChecked = await this.dirtyReason(path, mainBranch)
        blocked = dirtyChecked !== undefined
        if (blocked) {
          dirtyIds.push(id)
          dirtySince = Math.min(dirtySince, d.since)
          dirtyDetail = dirtyChecked as string
        }
      }
      if (!blocked) cleared.push(id)
    }
    if (cleared.length > 0) {
      for (const id of cleared) this.entries.delete(id)
      this.deps.notifyReviewer(`merge-resume:${cleared.join(',')}:${this.deps.now()}`, resumeMergeMessage(cleared))
    }
    if (dirtyIds.length === 0) this.dirtyAlerted = false
    else if (!this.dirtyAlerted && this.deps.now() - dirtySince >= DIRTY_ALERT_MS) {
      this.dirtyAlerted = true
      this.deps.notifyArchitect(`merge-dirty:${dirtyIds.join(',')}`, dirtyAlertMessage(dirtyIds, Math.floor((this.deps.now() - dirtySince) / 60_000), dirtyDetail))
    }
  }

  /** 重试一个暂缓的快进；仍被挡住返回 true（更新原因）。完成 / 失败时移除记录并记录合并结果或通知 reviewer。 */
  private async retryLanding(id: string, d: Deferral, landing: PendingLanding): Promise<boolean> {
    if (landing.valid && !(await landing.valid())) {
      this.entries.delete(id)
      landing.onSettled?.('dropped')
      return false
    }
    if (!this.entries.has(id)) return false // 等待期间被放弃
    const r = await this.landSerial(id, landing)
    if (r.kind === 'blocked') {
      if (!this.entries.has(id)) return false
      if (r.block !== d.reason) this.entries.set(id, { ...d, reason: r.block, detail: r.detail, since: this.deps.now() })
      else this.entries.set(id, { ...d, detail: r.detail })
      return true
    }
    this.entries.delete(id)
    if (r.kind === 'landed') {
      try {
        if (landing.record) await landing.record(r.commit)
        else await this.deps.onLanded?.(id, landing, r.commit)
      } catch (e) {
        // app 自动合并会自己补记录；reviewer 的合并照旧抛出，由 tick 记日志
        if (!landing.onSettled) throw e
        this.deps.log?.(`[合并暂缓] ${id} 记录合并结果失败：${e instanceof Error ? e.message : String(e)}`)
      }
      this.deps.log?.(`[合并暂缓] ${id} 已快进${landing.target ?? '主工作分支'}到 ${r.commit.slice(0, 7)}`)
      landing.onSettled?.('landed')
    } else if (landing.onSettled) landing.onSettled('dropped')
    else {
      const text = r.kind === 'stale' ? staleLandingText(r.main, r.files) : r.message
      this.deps.notifyReviewer(`merge-land:${id}:${this.deps.now()}`, staleLandingMessage(id, text))
    }
    return false
  }

  /** 主工作目录不干净的原因；干净返回 undefined。 */
  private async dirtyReason(repo: string, mainBranch: string): Promise<string | undefined> {
    const mergeHead = (await this.deps.git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])).stdout.trim()
    if (mergeHead && (await this.deps.exists(mergeHead))) return '正在合并（MERGE_HEAD）'
    const branch = (await this.deps.git(repo, ['branch', '--show-current'])).stdout.trim()
    if (branch !== mainBranch) return `当前不在主工作分支 ${mainBranch}（是 ${branch || '游离 HEAD'}）`
    const status = (await this.deps.git(repo, ['status', '--porcelain'])).stdout.trim()
    if (!status) return undefined
    // 明细（TK-487）：最多列 20 项，不再只说「有未提交改动」；明细收集失败时退回项数
    try {
      const d = await collectDirtyDetail(this.deps.git, repo, mainBranch, this.deps.exists)
      return `有未提交改动（${d.total} 项）：\n${formatDirtyDetail(d)}`
    } catch {
      return `有未提交改动（${status.split('\n').length} 项）`
    }
  }
}

export interface MergeNotifyDeps {
  /** 上次完整检查通过之后合入的直改（D-122）：任务因检查失败被打回时附上 */
  quickNotice?: () => Promise<string | undefined>
  getTask: (id: string) => Promise<Task>
  /** 会话名 → 对外标签 W-n（显示名） */
  label: (sessionName: string) => string
  reviewerName: () => string | undefined
  /** 由 app 自动合并（TK-557） */
  byApp?: boolean
  /** 唤醒（休眠时）并注入；同 key 排队中不重复 */
  deliver: (sessionName: string, key: string, text: string, kind: MessageKind) => void
  /** 资源锁（TK-492）：拿不到本机计算资源的共享锁时的原因（如「资源被独占至 08:00」）；能拿到返回 undefined */
  resourceBusy?: () => string | undefined
  /** 合并检查还没配置好（TK-723）：先不通知 reviewer，配置好后再通知 */
  checksPending?: () => Promise<string | undefined>
  deferForChecks?: (taskId: string, reason: string) => Promise<void>
  /** 拿不到共享锁：走现有的「合并暂缓」，资源回到共享后通知 reviewer 继续 */
  deferForResource?: (taskId: string, reason: string) => Promise<void>
}

/**
 * 合并请求 → reviewer（同一任务排队中不重复）；合并结果 → 任务负责人（Architect 自己执行的任务负责人就是 Architect）。
 * seq 是触发它的事件序号，让每次合并结果各发一条（被打回后重新请求再被打回也要通知）。
 */
export async function notifyMergeEvent(deps: MergeNotifyDeps, kind: 'merge_requested' | 'merge_result', taskId: string, seq: number): Promise<void> {
  const t = await deps.getTask(taskId)
  if (kind === 'merge_requested') {
    const reviewer = deps.reviewerName()
    const pending = await deps.checksPending?.()
    if (pending !== undefined && deps.deferForChecks) {
      await deps.deferForChecks(taskId, pending)
      return
    }
    const busy = deps.resourceBusy?.()
    if (busy && deps.deferForResource) {
      await deps.deferForResource(taskId, busy)
      return
    }
    if (reviewer) deps.deliver(reviewer, `merge-request:${taskId}`, mergeRequestMessage(t, t.assignee ? deps.label(t.assignee) : '（无）'), 'notice')
    return
  }
  const owner = t.assignee ?? t.lastAssignee
  if (!owner) return
  const quick = t.status === 'rejected' && t.lastRejection?.reason === 'checks_failed' ? await deps.quickNotice?.() : undefined
  deps.deliver(owner, `merge-result:${taskId}:${seq}`, `${mergeResultMessage(t, deps.byApp ? '审查意见' : undefined)}${quick ? `。${quick}` : ''}`, 'notice')
}
