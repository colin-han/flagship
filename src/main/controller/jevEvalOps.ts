import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC_PUSH } from '../../shared/ipc'
import { JEV_EVAL_PROJECTS, JEV_KEY_NAME, type JevEvalAvailability, type JevEvalResult } from '../../shared/jevEval'
import { buildAgentEntries } from '../project/agents'
import { runEval } from '../experiments/jevEval'
import { renderReport, summaryText } from '../experiments/jevReport'
import { createJevClient, type JevFetch, type RosterEntry } from '../experiments/jevRouter'
import { buildSamples } from '../experiments/jevSamples'
import { computeStats } from '../experiments/jevStats'
import type { AppController } from '../appController'
import type { ProjectContext } from './types'

export type JevEvalOpsHost = Pick<AppController, 'deps' | 'requireBound' | 'settingsOps'>

const timestamp = (d: Date): string => d.toISOString().replace(/[:.]/g, '-')

/**
 * Jev 路由离线评测（D-88 / TK-432）的 app 侧胶水：取当前项目的事件与看板，调用 jevRouter / jevEval，
 * 把报告写进 `<数据目录>/projects/<slug>/experiments/`（只在本机，绝不进仓库）。
 */
export class JevEvalOps {
  private running = new Map<string, AbortController>()

  constructor(private readonly h: JevEvalOpsHost) {}

  /** 评测只对白名单项目开放（历史输入的标注来自 flagship 自己的 triage）；其他项目界面禁用并说明原因。 */
  availability(windowId: number): JevEvalAvailability {
    const ctx = this.h.requireBound(windowId)
    return { projectAllowed: JEV_EVAL_PROJECTS.includes(ctx.cfg.slug), projectName: ctx.cfg.name }
  }

  cancel(windowId: number): void {
    const ctx = this.h.requireBound(windowId)
    this.running.get(ctx.cfg.slug)?.abort()
  }

  private roster(ctx: ProjectContext): RosterEntry[] {
    return buildAgentEntries(ctx.cfg, ctx.sessionNames, [], []).filter((e) => e.group !== 'monitor' && e.role !== 'triage').map((e) => ({ name: e.name, duty: e.duty }))
  }

  async run(windowId: number): Promise<JevEvalResult> {
    const ctx = this.h.requireBound(windowId)
    const slug = ctx.cfg.slug
    if (!JEV_EVAL_PROJECTS.includes(slug)) throw new Error(`离线评测只支持 ${JEV_EVAL_PROJECTS.join(' / ')} 项目，当前是 ${ctx.cfg.name}`)
    const key = this.h.settingsOps.readSecrets()[JEV_KEY_NAME]
    if (!key) throw new Error('还没有配置 Jev API key：请先在上面填写并保存，再运行评测（未发送任何请求）')
    if (this.running.has(slug)) throw new Error('评测正在运行')
    const abort = new AbortController()
    this.running.set(slug, abort)
    try {
      const set = buildSamples(await ctx.events.list())
      const roster = this.roster(ctx)
      const board = (await ctx.board.listTasks())
        .filter((t) => !['merged', 'released', 'done', 'cancelled'].includes(t.status))
        .map((t) => ({ id: t.id, title: t.title }))
      const fetchFn: JevFetch = this.h.deps.jevFetch ?? ((url, init) => fetch(url, init))
      const client = createJevClient({ fetch: fetchFn, apiKey: () => key, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
      const out = await runEval({
        client,
        samples: set.samples,
        context: { roster, board },
        signal: abort.signal,
        now: () => performance.now(),
        onProgress: (done, total) => this.h.deps.host.broadcast(IPC_PUSH.jevEvalProgress, { done, total })
      })
      const stats = computeStats(out.results)
      const now = new Date()
      const meta = {
        project: ctx.cfg.name,
        generatedAt: now.toISOString(),
        totalInputs: set.samples.length + set.unrouted + set.moved,
        unrouted: set.unrouted,
        moved: set.moved,
        rosterNames: roster.map((r) => r.name),
        boardCount: board.length,
        cancelled: out.cancelled,
        authFailed: out.authFailed
      }
      const dir = join(ctx.dir, 'experiments')
      await mkdir(dir, { recursive: true })
      const reportPath = join(dir, `jev-eval-${timestamp(now)}.md`)
      await writeFile(reportPath, renderReport(stats, meta), 'utf8')
      return { status: out.cancelled ? 'cancelled' : 'done', reportPath, summary: summaryText(stats, meta) }
    } finally {
      this.running.delete(slug)
    }
  }
}
