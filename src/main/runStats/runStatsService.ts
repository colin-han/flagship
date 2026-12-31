/**
 * 运行状态页的数据（TK-558）：读各项目的事件流、运行记录和审查意见，算出 {@link RunStats}。
 * 事件流与运行记录按项目缓存、增量读取；不调用模型。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseAnswer, parseDiscussionBody, isUserAuthor } from '@flagship/board-core'
import type { ProjectConfig } from '../../shared/types'
import type { RunStats, RunStatsQuery, StatMessage, WorkerUsage } from '../../shared/runStats'
import { ResearchStore, researchDir, type ResearchRecord } from '../research/researchStore'
import { isWorker } from '../../shared/roles'
import type { EventLog } from '../store/eventLog'
import { bucketStarts, busyBuckets, busyIntervals, duration, flowDurations, flowStats, latencyStats, longestTurns, mergeIntervals, sleepIntervals, summarize, type Interval } from './aggregate'
import { extractMessages, type MessageInput, type ReviewThreadInfo } from './messages'
import { RunLogReader } from './runLog'

export interface RunStatsDeps {
  projectDir: (slug: string) => string
  listProjects: () => Promise<ProjectConfig[]>
  sessionName: (slug: string, role: string) => string
  eventLog: (projectDir: string) => Pick<EventLog, 'list'>
  /** 话题全文（判断「只答了表单」）；读不到返回 undefined */
  discussionBody: (slug: string, id: string) => Promise<string | undefined>
  now?: () => number
}

interface ProjectCache {
  events: Pick<EventLog, 'list'>
  runLog: RunLogReader
  reviews: Map<string, { mtime: number; threads: ReviewThreadInfo[] }>
}

const MINUTE = 60_000

export class RunStatsService {
  private readonly cache = new Map<string, ProjectCache>()

  constructor(private readonly deps: RunStatsDeps) {}

  private cacheOf(slug: string): ProjectCache {
    let c = this.cache.get(slug)
    if (!c) {
      const dir = this.deps.projectDir(slug)
      c = { events: this.deps.eventLog(dir), runLog: new RunLogReader(dir), reviews: new Map() }
      this.cache.set(slug, c)
    }
    return c
  }

  private async reviewThreads(slug: string, cache: ProjectCache): Promise<ReviewThreadInfo[]> {
    const root = join(this.deps.projectDir(slug), 'discussions')
    const ids = await readdir(root).then(
      (names) => names.filter((n) => /^D-\d+$/.test(n)),
      () => []
    )
    const out: ReviewThreadInfo[] = []
    for (const id of ids) {
      const file = join(root, id, 'review', 'review.json')
      try {
        const { mtimeMs } = await stat(file)
        let hit = cache.reviews.get(id)
        if (hit?.mtime !== mtimeMs) {
          const data = JSON.parse(await readFile(file, 'utf8')) as { threads?: Array<{ id: string; resolved: boolean; entries: Array<{ author: string; at: string; body: string; action?: string }> }> }
          hit = { mtime: mtimeMs, threads: (data.threads ?? []).map((t) => ({ discussion: id, comment: t.id, resolved: t.resolved, entries: t.entries.map((e) => ({ author: e.author, at: Date.parse(e.at), body: e.body, resolve: e.action === 'resolve' })) })) }
          cache.reviews.set(id, hit)
        }
        out.push(...hit.threads)
      } catch {
        // 没有审查数据的话题目录，或正在写入
      }
    }
    return out
  }

  /** 读话题全文，返回「这条用户留言只答了表单」的判定。 */
  private async formOnly(slug: string, messages: readonly StatMessage[]): Promise<NonNullable<MessageInput['isFormOnly']>> {
    const ids = new Set(messages.filter((m) => m.source === 'discussion' && m.repliedAt === undefined && m.noReply !== 'closed').map((m) => m.ref))
    const minutes = new Map<string, number[]>()
    for (const id of ids) {
      const body = await this.deps.discussionBody(slug, id)
      const entries = body === undefined ? undefined : parseDiscussionBody(body)?.entries
      for (const e of entries ?? []) {
        if (!isUserAuthor(e.author) || !parseAnswer(e.body) || e.body.includes('\n\n补充：')) continue
        const at = Date.parse(e.at.replace(' ', 'T'))
        if (!Number.isNaN(at)) minutes.set(id, [...(minutes.get(id) ?? []), at])
      }
    }
    // 记录里的时间只到分钟
    return (id, at) => (minutes.get(id) ?? []).some((t) => at >= t - MINUTE && at < t + 2 * MINUTE)
  }

  async compute(query: RunStatsQuery): Promise<RunStats> {
    const started = performance.now()
    const now = (this.deps.now ?? Date.now)()
    const all = await this.deps.listProjects()
    const chosen = query.projects ? all.filter((p) => query.projects?.includes(p.slug)) : all

    const loaded = await Promise.all(
      all.map(async (cfg) => {
        const cache = this.cacheOf(cfg.slug)
        await cache.runLog.refresh()
        return { cfg, cache, events: await cache.events.list() }
      })
    )
    // 休眠是整台电脑的事：用全部项目的记录
    const sleep = mergeIntervals(loaded.flatMap((p) => sleepIntervals(p.events)))
    const picked = loaded.filter((p) => chosen.includes(p.cfg))
    const starts = bucketStarts(now, query.days, query.granularity)
    const from = starts[0] ?? now
    const cut: Interval[] = query.deductSleep ? sleep : []

    const messages: StatMessage[] = []
    const architects = new Map<string, { since?: number; intervals: Interval[] }>()
    const workerRows: WorkerUsage[] = []
    let workerSince: number | undefined
    const turns: RunStats['architect']['longest'] = []
    const research: ResearchRecord[] = []

    for (const { cfg, cache, events } of picked) {
      const input: MessageInput = { project: cfg.slug, events, deliveries: cache.runLog.deliveries, threads: await this.reviewThreads(cfg.slug, cache), now }
      const first = extractMessages(input)
      messages.push(...extractMessages({ ...input, isFormOnly: await this.formOnly(cfg.slug, first) }))

      research.push(...(await new ResearchStore(researchDir(this.deps.projectDir(cfg.slug))).list()).filter((r) => Date.parse(r.createdAt) >= from))

      const intervals = busyIntervals(cache.runLog.busy, now)
      const since = cache.runLog.busy[0]?.at
      const architect = this.deps.sessionName(cfg.slug, 'architect')
      const own = { ...(since !== undefined ? { since } : {}), intervals: mergeIntervals(intervals.get(architect) ?? []) }
      architects.set(cfg.slug, own)
      turns.push(...longestTurns(cfg.slug, architect, own.intervals, events, cache.runLog.deliveries, from, cut))

      if (since === undefined) continue
      const lo = Math.max(from, since)
      workerSince = Math.min(workerSince ?? lo, lo)
      const total = duration(lo, now, cut)
      for (const s of cfg.sessions.filter(isWorker)) {
        const name = this.deps.sessionName(cfg.slug, s.role)
        const busyMs = mergeIntervals(intervals.get(name) ?? []).reduce((a, [x, y]) => (y > lo ? a + duration(Math.max(x, lo), y, cut) : a), 0)
        workerRows.push({ project: cfg.slug, session: s.displayName ?? name, busyMs, ratio: total > 0 ? Math.min(1, busyMs / total) : 0 })
      }
    }

    // 带版本号的启动记录只有支持 ack 的版本会写：最早的一条就是开始区分的时间
    const ackSince = loaded
      .flatMap((p) => p.cache.runLog.busy.flatMap((r) => ('start' in r && r.version ? [{ at: r.at, version: r.version }] : [])))
      .sort((a, b) => a.at - b.at)[0]

    const latency = latencyStats({ messages, sleep, now, query, architectBusy: (slug) => architects.get(slug) ?? { intervals: [] } })
    const sinces = [...architects.values()].flatMap((a) => (a.since === undefined ? [] : [a.since]))
    return {
      latency,
      research: {
        count: research.length,
        failed: research.filter((r) => r.status === 'failed').length,
        cancelled: research.filter((r) => r.status === 'cancelled').length,
        done: summarize(research.flatMap((r) => (r.status === 'done' && r.finishedAt ? [duration(Date.parse(r.createdAt), Date.parse(r.finishedAt), cut)] : [])))
      },
      ...(ackSince ? { ackSince } : {}),
      architect: {
        ...(sinces.length ? { since: Math.min(...sinces) } : {}),
        buckets: busyBuckets(starts, now, query.granularity, [...architects.values()], cut),
        longest: turns.sort((a, b) => b.ms - a.ms).slice(0, 10)
      },
      flow: flowStats(picked.map((p) => flowDurations(p.events, from, cut))),
      workers: { ...(workerSince !== undefined ? { since: workerSince } : {}), rows: workerRows.sort((a, b) => b.ratio - a.ratio) },
      projects: all.map((p) => ({ slug: p.slug, name: p.name })),
      meta: { events: picked.reduce((a, p) => a + p.events.length, 0), messages: messages.length, tookMs: Math.round(performance.now() - started) }
    }
  }
}
