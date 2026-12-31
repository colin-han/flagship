import type { ProjectConfig } from '../../shared/types'
import type { BoardStore } from '../store/boardStore'
import { validateArchivePlan, type PlanScope, type ResolvedPlan } from '../git/archivePlan'
import type { ArchiveRequestStore } from '../project/archiveRequestStore'
import { formatBytes, type ArchivePreview, type ArchiveResult } from '../../shared/projectArchive'
import {
  archiveDiscussionTitle,
  archiveDiscussionTopic,
  archiveRequestMessage,
  isActiveRequest,
  missingPlanMessage,
  planEstimates,
  type ArchiveConfirmPush,
  type ArchivePlan,
  type ArchivePlanItem,
  type ArchivePlanView,
  type ArchiveRequest,
  type ArchiveStartResult
} from '../../shared/archiveRequest'

/**
 * 归档前沟通（用户 12-18，#22339；docs/requirements/project-archive.md §11）：
 * 有 Architect 的项目点「归档」→ 建归档请求 AR-n 与项目看板上的「归档准备」话题（订阅 Architect 并通知它）
 * → Architect 与用户确认清单、archive_plan_set 提交、话题定论 → 在发起窗口（已关闭则总览窗口）弹确认框并发系统通知
 * → 用户确认才按清单归档；确认框里取消则请求保留，总览 / 侧栏显示「继续归档」。没有 Architect 的项目退回原流程。
 */

/** 归档请求需要的项目能力（项目未运行时由宿主先在后台拉起）。 */
export interface ArchiveProjectHandle {
  name: string
  /** Architect 的会话名；没有 Architect 时缺省 */
  architect?: string
  board: Pick<BoardStore, 'createDiscussion' | 'subscribe' | 'getDiscussion' | 'replyDiscussion'>
  /** 给 Architect 注入一条 app 事件（休眠则唤醒；同一 key 只注入一次） */
  notifyArchitect: (key: string, text: string) => void
  /** 写项目时间线 */
  event: (text: string, ref?: string) => Promise<void>
}

export interface ArchiveRequestDeps {
  store: ArchiveRequestStore
  getProject: (slug: string) => Promise<ProjectConfig | undefined>
  /** 项目在运行（已打开或后台运行）时直接返回；validate=false 时不拉起，未运行返回 undefined */
  projectHandle: (slug: string, opts?: { start?: boolean }) => Promise<ArchiveProjectHandle | undefined>
  /** packed = 清单里要打包的路径：完整打包的子仓库内容不列为风险 */
  preview: (slug: string, packed?: readonly string[], removals?: readonly string[]) => Promise<ArchivePreview>
  planScope: (slug: string) => Promise<PlanScope>
  validate?: (input: { include: readonly ArchivePlanItem[]; cleanup: readonly ArchivePlanItem[] }, scope: PlanScope) => Promise<ResolvedPlan>
  dirBytes: (path: string) => Promise<number>
  /** 按清单归档（停止项目、打包、清理、删 worktree）；用户在忙碌确认框里取消返回 cancelled */
  archive: (windowId: number | undefined, slug: string, plan: ResolvedPlan, discard?: string[]) => Promise<ArchiveResult | { cancelled: true }>
  windowExists: (id: number) => boolean
  /** 发给发起窗口并把它提到前台 */
  sendConfirm: (windowId: number, push: ArchiveConfirmPush) => void
  /** 发起窗口已关闭：打开（或聚焦）总览窗口，由它弹确认框 */
  confirmInOverview: (push: ArchiveConfirmPush) => void
  notify: (opts: { title: string; body: string; onClick: () => void }) => void
  /** 进行中的请求变化：推给全部窗口（总览卡片 / 侧栏显示状态） */
  broadcast: (active: ArchiveRequest[]) => void
  log?: (m: string) => void
}

const hasArchitect = (cfg: ProjectConfig): boolean => cfg.sessions.some((s) => s.role === 'architect')

export class ArchiveRequestService {
  private ready: Promise<void> | undefined

  constructor(private readonly d: ArchiveRequestDeps) {}

  /** 启动后第一次使用时恢复（上次退出时还在「归档中」的请求）。 */
  private init(): Promise<void> {
    this.ready ??= (async () => {
      const archived = new Set<string>()
      for (const r of await this.d.store.list()) {
        if (r.status !== 'archiving') continue
        if ((await this.d.getProject(r.slug))?.archived) archived.add(r.slug)
      }
      await this.d.store.recover((slug) => archived.has(slug))
    })().catch((e: unknown) => this.log(`恢复归档请求失败：${e instanceof Error ? e.message : String(e)}`))
    return this.ready
  }

  private log(m: string): void {
    ;(this.d.log ?? ((x: string) => console.log(x)))(`[归档请求] ${m}`)
  }

  /** 进行中的请求（界面展示用）。 */
  async listActive(): Promise<ArchiveRequest[]> {
    await this.init()
    return (await this.d.store.list()).filter(isActiveRequest)
  }

  private async changed(): Promise<void> {
    this.d.broadcast((await this.d.store.list()).filter(isActiveRequest))
  }

  private async need(id: string): Promise<ArchiveRequest> {
    await this.init()
    const r = await this.d.store.get(id)
    if (!r) throw new Error(`归档请求 ${id} 不存在`)
    return r
  }

  /**
   * 点「归档」：没有 Architect → direct（界面走原来的预检 + 确认）；已有进行中的请求 → 返回它（更新发起窗口）；
   * 否则建请求与话题，订阅并通知 Architect。预检失败（如空间不足）直接抛错，不建请求。
   */
  async start(windowId: number | undefined, slug: string): Promise<ArchiveStartResult> {
    await this.init()
    const existing = await this.d.store.activeOf(slug)
    if (existing) {
      const request = windowId !== undefined && existing.origin !== windowId ? await this.d.store.update(existing.id, { origin: windowId }) : existing
      return { kind: 'request', request }
    }
    const cfg = await this.d.getProject(slug)
    if (!cfg) throw new Error(`项目 ${slug} 不存在`)
    if (cfg.archived) throw new Error(`项目 ${cfg.name} 已经归档`)
    if (!hasArchitect(cfg)) return { kind: 'direct' }
    const preview = await this.d.preview(slug)
    const h = await this.d.projectHandle(slug, { start: true })
    if (!h) throw new Error(`项目 ${cfg.name} 没能启动，无法和 Architect 沟通归档清单`)
    let req = await this.d.store.create({ slug, ...(windowId !== undefined ? { origin: windowId } : {}) })
    try {
      const disc = await h.board.createDiscussion({ title: archiveDiscussionTitle(cfg.name), body: archiveDiscussionTopic(req, preview), needsUser: true, createdBy: 'flagship', pinned: true })
      req = await this.d.store.update(req.id, { discussionId: disc.id })
      if (h.architect) {
        await h.board.subscribe(disc.id, h.architect)
        h.notifyArchitect(`archive-request:${req.id}`, archiveRequestMessage(req, cfg.name))
      }
      await h.event(`归档请求 ${req.id}：已建话题 ${disc.id}，由 Architect 与用户确认打包 / 清理清单，定论后弹确认框`, disc.id)
    } catch (e) {
      await this.d.store.update(req.id, { status: 'cancelled', cancelReason: `建话题失败：${e instanceof Error ? e.message : String(e)}` }).catch(() => undefined)
      await this.changed()
      throw e
    }
    this.log(`${slug}：新建 ${req.id}（话题 ${req.discussionId ?? ''}）`)
    await this.changed()
    return { kind: 'request', request: req }
  }

  /**
   * Architect 提交清单（archive_plan_set）：校验白名单，存进请求；话题已定论则立即进入「待确认」并弹框。
   * 返回给 Architect 的说明文字。
   */
  async submitPlan(slug: string, id: string, input: { include: readonly ArchivePlanItem[]; cleanup: readonly ArchivePlanItem[] }, actor: string): Promise<string> {
    const req = await this.need(id)
    if (req.slug !== slug) throw new Error(`归档请求 ${id} 不属于本项目`)
    if (req.status !== 'discussing' && req.status !== 'confirming') throw new Error(`归档请求 ${id} 当前是 ${req.status}，不能再提交清单`)
    const resolved = await (this.d.validate ?? validateArchivePlan)(input, await this.d.planScope(slug))
    const plan: ArchivePlan = {
      include: resolved.include.map((i) => ({ path: i.path, reason: i.reason })),
      cleanup: resolved.cleanup.map((i) => ({ path: i.path, reason: i.reason })),
      submittedAt: new Date().toISOString(),
      submittedBy: actor
    }
    const next = await this.d.store.update(id, { plan, lastError: undefined })
    const summary = `打包 ${plan.include.length} 项、清理 ${plan.cleanup.length} 项`
    const h = await this.d.projectHandle(slug)
    await h?.event(`归档请求 ${id}：${actor} 提交了清单（${summary}）`, req.discussionId)
    const settled = req.discussionId && h ? (await h.board.getDiscussion(req.discussionId).catch(() => undefined))?.status === 'settled' : false
    if (next.status === 'confirming' || settled) {
      await this.toConfirming(next)
      return `已保存归档请求 ${id} 的清单（${summary}）；话题已定论，已弹出确认框，等用户确认后开始归档`
    }
    await this.changed()
    return `已保存归档请求 ${id} 的清单（${summary}）。把话题 ${req.discussionId ?? ''} 定论（settled）后 app 会弹出确认框`
  }

  /** 话题定论：有清单 → 待确认并弹框；没有清单 → 不弹框，提醒 Architect 补交。 */
  async onDiscussionSettled(slug: string, discussionId: string): Promise<void> {
    await this.init()
    const req = await this.d.store.activeOf(slug)
    if (!req || req.discussionId !== discussionId || req.status !== 'discussing') return
    if (req.plan) {
      await this.toConfirming(req)
      return
    }
    const h = await this.d.projectHandle(slug)
    h?.notifyArchitect(`archive-plan-missing:${req.id}:${Date.now()}`, missingPlanMessage(req))
    await h?.event(`归档请求 ${req.id}：话题 ${discussionId} 已定论但还没有提交清单，已提醒 Architect 补交`, discussionId)
    this.log(`${slug}：${req.id} 的话题已定论但没有清单，不弹框`)
  }

  /** 话题被别人关闭（不是 app 取消时关的）：视为不归档了，取消请求。 */
  async onDiscussionClosed(slug: string, discussionId: string, actor: string, reason: string): Promise<void> {
    await this.init()
    if (actor === 'flagship') return
    const req = await this.d.store.activeOf(slug)
    if (!req || req.discussionId !== discussionId || req.status === 'archiving') return
    await this.d.store.update(req.id, { status: 'cancelled', cancelReason: `话题 ${discussionId} 被 ${actor} 关闭：${reason}` })
    this.log(`${slug}：${req.id} 因话题被关闭而取消`)
    await this.changed()
  }

  private async toConfirming(req: ArchiveRequest): Promise<ArchiveRequest> {
    const next = req.status === 'confirming' ? req : await this.d.store.update(req.id, { status: 'confirming' })
    await this.changed()
    this.popConfirm(next)
    const cfg = await this.d.getProject(next.slug)
    this.d.notify({
      title: `归档待确认：${cfg?.name ?? next.slug}`,
      body: `清单已定论（打包 ${next.plan?.include.length ?? 0} 项、清理 ${next.plan?.cleanup.length ?? 0} 项），确认后开始归档`,
      onClick: () => this.popConfirm(next)
    })
    this.log(`${next.slug}：${next.id} 进入待确认，弹出确认框`)
    return next
  }

  /** 在发起窗口弹确认框；那个窗口已经关了就在总览窗口弹。 */
  private popConfirm(req: ArchiveRequest): void {
    const push: ArchiveConfirmPush = { slug: req.slug, requestId: req.id }
    if (req.origin !== undefined && this.d.windowExists(req.origin)) this.d.sendConfirm(req.origin, push)
    else this.d.confirmInOverview({ ...push, overview: true })
  }

  /** 确认框的数据：预检 + 清单各项大小 + 按清单估算的压缩包大小与释放空间。 */
  async planView(id: string): Promise<ArchivePlanView> {
    const req = await this.need(id)
    if (!req.plan) throw new Error(`归档请求 ${id} 还没有提交清单`)
    const preview = await this.d.preview(req.slug, req.plan.include.map((i) => i.path), req.plan.cleanup.map((i) => i.path))
    const sized = (items: readonly ArchivePlanItem[]): Promise<ArchivePlanView['include']> => Promise.all(items.map(async (i) => ({ ...i, bytes: await this.d.dirBytes(i.path) })))
    const include = await sized(req.plan.include)
    const cleanup = await sized(req.plan.cleanup)
    return { request: req, preview, include, cleanup, ...planEstimates(preview, include, cleanup) }
  }

  /** 用户在确认框里确认：重新校验清单后按清单归档。失败 / 在忙碌确认框里取消都回到「待确认」，可以再试。 */
  async confirm(windowId: number | undefined, id: string, discard?: string[]): Promise<ArchiveResult | { cancelled: true }> {
    const req = await this.need(id)
    if (req.status !== 'confirming' || !req.plan) throw new Error(`归档请求 ${id} 不在待确认状态`)
    // 清单提交后文件可能变了：执行前按同一白名单再校验一次
    const resolved = await (this.d.validate ?? validateArchivePlan)(req.plan, await this.d.planScope(req.slug))
    await this.d.store.update(id, { status: 'archiving', lastError: undefined, ...(windowId !== undefined ? { origin: windowId } : {}) })
    await this.changed()
    try {
      const r = await this.d.archive(windowId, req.slug, resolved, discard)
      if ('cancelled' in r) {
        await this.d.store.update(id, { status: 'confirming' })
        return r
      }
      await this.d.store.update(id, { status: 'done' })
      this.log(`${req.slug}：${id} 已按清单归档，释放约 ${formatBytes(r.freedBytes)}`)
      return r
    } catch (e) {
      await this.d.store.update(id, { status: 'confirming', lastError: e instanceof Error ? e.message : String(e) }).catch(() => undefined)
      throw e
    } finally {
      await this.changed()
    }
  }

  /** 取消请求（任何时候都可以，归档进行中除外）：话题用 closed 关闭并写明原因。 */
  async cancel(id: string, reason = '用户取消了归档'): Promise<void> {
    const req = await this.need(id)
    if (!isActiveRequest(req)) return
    if (req.status === 'archiving') throw new Error(`归档请求 ${id} 正在归档，不能取消`)
    await this.d.store.update(id, { status: 'cancelled', cancelReason: reason })
    const h = await this.d.projectHandle(req.slug)
    if (h && req.discussionId) {
      await h.board.replyDiscussion(req.discussionId, 'flagship', `归档请求 ${id} 已取消：${reason}`, 'closed').catch((e: unknown) => this.log(`关闭话题 ${req.discussionId ?? ''} 失败：${e instanceof Error ? e.message : String(e)}`))
      await h.event(`归档请求 ${id} 已取消：${reason}`, req.discussionId)
    }
    this.log(`${req.slug}：${id} 已取消（${reason}）`)
    await this.changed()
  }
}
