import { join } from 'node:path'
import type { Task } from '../../shared/types'
import { collectDirtyDetail, formatDirtyDetail } from '../git/integrationDirty'
import { ARTIFACT_LOCK, RELEASE_LOCK, type ArtifactGitDeps } from '../artifacts/artifactGit'

/**
 * 合并流程的 app 通知（D-81 q5，TK-422）：
 * - 合并请求 → 注入 reviewer；合并结果 → 注入任务负责人（worker 与 reviewer 不再互相 SendMessage 通知）；
 * - reviewer 暂缓合并（发布锁 / 文档锁 / 集成目录不干净）→ app 记下原因，条件解除后唤醒并通知 reviewer。
 */

/** checkOutput 在通知里只保留末尾这么多字符（完整内容在任务的打回原因里）。 */
export const CHECK_OUTPUT_TAIL = 600

const quoteTitle = (t: Pick<Task, 'title'>): string => `《${t.title}》`

/** 合并请求：注入 reviewer。 */
export const mergeRequestMessage = (t: Pick<Task, 'id' | 'title' | 'branch'>, ownerLabel: string): string =>
  `[flagship-event] 合并请求 ${t.id}${quoteTitle(t)}，分支 ${t.branch ?? '（未知）'}，负责人 ${ownerLabel}`

const tail = (s: string, n: number): string => (s.length > n ? `…${s.slice(s.length - n)}` : s)

/** 合并结果：注入任务负责人（已合并 / 被打回）。 */
export function mergeResultMessage(t: Pick<Task, 'id' | 'title' | 'status' | 'mergeCommit' | 'reviewNote' | 'lastRejection' | 'conflicts'>): string {
  if (t.status === 'merged') {
    return `[flagship-event] ${t.id}${quoteTitle(t)} 已合并${t.mergeCommit ? `（提交 ${t.mergeCommit.slice(0, 7)}）` : ''}${t.reviewNote ? `。reviewer 意见（非阻塞）：${t.reviewNote}` : ''}`
  }
  const r = t.lastRejection
  const parts = [`原因 ${r?.reason ?? 'other'}`]
  const conflicts = r?.conflicts ?? t.conflicts ?? []
  if (conflicts.length > 0) parts.push(`冲突文件：${conflicts.join(', ')}`)
  if (r?.note) parts.push(`说明：${r.note}`)
  if (r?.checkOutput) parts.push(`checkOutput 末尾：${tail(r.checkOutput.trim(), CHECK_OUTPUT_TAIL)}`)
  return `[flagship-event] ${t.id}${quoteTitle(t)} 合并被打回（${parts.join('；')}）。task_get 看全文，处理后再 merge_request`
}

export const resumeMergeMessage = (ids: readonly string[]): string => `[flagship-event] 合并暂缓的原因已解除，可以继续合并：${ids.join('、')}（task_list 确认仍是 review 状态再处理）`

export const dirtyAlertMessage = (ids: readonly string[], minutes: number, detail: string): string =>
  `[flagship-event] 集成目录已连续 ${minutes} 分钟不干净（${detail}），reviewer 暂缓合并的任务：${ids.join('、')}。需要有人清理集成目录（或通知用户）后 reviewer 才能继续`

export type DeferReason = 'release_lock' | 'artifact_lock' | 'dirty' | 'resource'

export const DEFER_REASON_LABEL: Record<DeferReason, string> = {
  release_lock: '发布同步中（flagship-release.lock）',
  artifact_lock: '文档写入中（flagship-artifact.lock）',
  dirty: '集成目录不干净',
  resource: '本机计算资源被独占'
}

/** 集成目录不干净超过这个时长，通知 architect。 */
export const DIRTY_ALERT_MS = 30 * 60_000
/** 暂缓条件的检查间隔。 */
export const DEFER_CHECK_MS = 15_000

interface Deferral {
  reason: DeferReason
  detail?: string
  since: number
}

export interface MergeDeferDeps {
  git: ArtifactGitDeps['git']
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 集成目录（根仓库）与主工作分支 */
  repo: () => { path: string; mainBranch: string }
  /** 文件是否存在（测试注入模拟锁文件） */
  exists: (path: string) => Promise<boolean>
  /** 任务当前状态；不存在返回 undefined。已离开 review 的暂缓记录会被丢弃 */
  taskStatus: (id: string) => Promise<Task['status'] | undefined>
  notifyReviewer: (key: string, text: string) => void
  notifyArchitect: (key: string, text: string) => void
  /** 本机计算资源不处于共享状态时的说明（如「资源被独占至 08:00」）；共享返回 undefined（TK-492） */
  resourceBusy?: () => string | undefined
  log?: (m: string) => void
}

/**
 * 记录 reviewer 暂缓的合并，条件解除后通知它继续（TK-422）。只在内存里：app 重启后 reviewer 被唤醒时会从 task_list 重新处理 review 任务。
 * 条件：发布锁 / 文档锁文件消失；集成目录恢复干净（无未提交改动、在主工作分支、没有 MERGE_HEAD）。
 */
export class MergeDeferTracker {
  private readonly entries = new Map<string, Deferral>()
  private timer: unknown
  private running = false
  private dirtyAlerted = false

  constructor(private readonly deps: MergeDeferDeps) {}

  /** reviewer 暂缓任务（merge_defer）；同一任务重复暂缓只更新原因，保留最初时间。 */
  defer(taskId: string, reason: DeferReason, detail?: string): void {
    const prev = this.entries.get(taskId)
    this.entries.set(taskId, { reason, ...(detail ? { detail } : {}), since: prev?.reason === reason ? prev.since : this.deps.now() })
    this.arm()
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

  /** 检查一轮（测试直接调用）：解除的条件合并成一条通知；不干净超时通知 architect（只一次）。 */
  async tick(): Promise<void> {
    const { path, mainBranch } = this.deps.repo()
    for (const id of [...this.entries.keys()]) {
      if ((await this.deps.taskStatus(id)) !== 'review') this.entries.delete(id)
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
    for (const [id, d] of this.entries) {
      let blocked: boolean
      if (d.reason === 'resource') blocked = this.deps.resourceBusy?.() !== undefined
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

  /** 集成目录不干净的原因；干净返回 undefined。 */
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
  getTask: (id: string) => Promise<Task>
  /** 会话名 → 对外标签 W-n（显示名） */
  label: (sessionName: string) => string
  reviewerName: () => string | undefined
  /** 唤醒（休眠时）并注入；同 key 排队中不重复 */
  deliver: (sessionName: string, key: string, text: string) => void
  /** 资源锁（TK-492）：拿不到本机计算资源的共享锁时的原因（如「资源被独占至 08:00」）；能拿到返回 undefined */
  resourceBusy?: () => string | undefined
  /** 拿不到共享锁：走现有的「合并暂缓」，资源回到共享后通知 reviewer 继续 */
  deferForResource?: (taskId: string, reason: string) => Promise<void>
}

/**
 * 合并请求 → reviewer（同一任务排队中不重复）；合并结果 → 任务负责人（architect 自己执行的任务负责人就是 architect）。
 * seq 是触发它的事件序号，让每次合并结果各发一条（被打回后重新请求再被打回也要通知）。
 */
export async function notifyMergeEvent(deps: MergeNotifyDeps, kind: 'merge_requested' | 'merge_result', taskId: string, seq: number): Promise<void> {
  const t = await deps.getTask(taskId)
  if (kind === 'merge_requested') {
    const reviewer = deps.reviewerName()
    const busy = deps.resourceBusy?.()
    if (busy && deps.deferForResource) {
      await deps.deferForResource(taskId, busy)
      return
    }
    if (reviewer) deps.deliver(reviewer, `merge-request:${taskId}`, mergeRequestMessage(t, t.assignee ? deps.label(t.assignee) : '（无）'))
    return
  }
  const owner = t.assignee ?? t.lastAssignee
  if (owner) deps.deliver(owner, `merge-result:${taskId}:${seq}`, mergeResultMessage(t))
}
