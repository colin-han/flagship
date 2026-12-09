import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { IPC_PUSH } from '../../shared/ipc'
import { JEV_EVAL_MAX_ROUNDS, JEV_EVAL_MAX_SAMPLES, JEV_EVAL_MODEL_LABEL, JEV_EVAL_PROJECTS, JEV_KEY_NAME, type JevEvalAvailability, type JevEvalResult, type JevEvalRunOptions } from '../../shared/jevEval'
import { buildAgentEntries } from '../project/agents'
import { computeMatrix } from '../experiments/evalMatrix'
import { createHaikuRouter } from '../experiments/haikuRouter'
import { runMatrix } from '../experiments/jevEval'
import { matrixSummaryText, renderMatrixReport, type MatrixReportMeta } from '../experiments/jevMatrixReport'
import { appendJevUsage, evalUsageFile, withUsageRecording } from '../cost/jevUsage'
import { createJevClient, JEV_MODEL, type JevFetch, type RosterEntry, type Router } from '../experiments/jevRouter'
import { buildSamples, capSamples } from '../experiments/jevSamples'
import { cleanEnv } from '../session/modelProvider'
import { defaultExec } from '../session/claudeCli'
import { computeStats } from '../experiments/jevStats'
import type { AppController } from '../appController'
import type { ProjectContext } from './types'

export type JevEvalOpsHost = Pick<AppController, 'deps' | 'requireBound' | 'settingsOps' | 'claudeRuntime' | 'baseEnv'>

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

  async run(windowId: number, opts: JevEvalRunOptions): Promise<JevEvalResult> {
    const ctx = this.h.requireBound(windowId)
    const slug = ctx.cfg.slug
    if (!JEV_EVAL_PROJECTS.includes(slug)) throw new Error(`离线评测只支持 ${JEV_EVAL_PROJECTS.join(' / ')} 项目，当前是 ${ctx.cfg.name}`)
    const models = [...new Set(opts.models)]
    if (models.length === 0) throw new Error('请至少选择一个模型')
    const rounds = Math.max(1, Math.min(Math.floor(opts.rounds), JEV_EVAL_MAX_ROUNDS))
    const maxSamples = Math.max(1, Math.min(Math.floor(opts.maxSamples), JEV_EVAL_MAX_SAMPLES))
    const key = this.h.settingsOps.readSecrets()[JEV_KEY_NAME]
    if (models.includes('jev') && !key) throw new Error('选了 Jev 但还没有配置 Jev API key：请先在上面填写并保存，再运行评测（未发送任何请求）')
    if (this.running.has(slug)) throw new Error('评测正在运行')
    const abort = new AbortController()
    this.running.set(slug, abort)
    let scratch: string | undefined
    try {
      const set = buildSamples(await ctx.events.list())
      const capped = capSamples(set.samples, maxSamples)
      const roster = this.roster(ctx)
      const board = (await ctx.board.listTasks())
        .filter((t) => !['merged', 'released', 'done', 'cancelled'].includes(t.status))
        .map((t) => ({ id: t.id, title: t.title }))
      const routers: Array<{ router: Router; label: string }> = []
      for (const m of models) {
        if (m === 'jev') {
          const fetchFn: JevFetch = this.h.deps.jevFetch ?? ((url, init) => fetch(url, init))
          const client = createJevClient({ fetch: fetchFn, apiKey: () => key, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
          const router = withUsageRecording(client, (u) =>
            appendJevUsage(evalUsageFile(this.h.deps.paths.dataDir), {
              t: new Date().toISOString(),
              slug,
              purpose: 'eval',
              model: JEV_MODEL,
              inputTokens: u.inputTokens,
              costUsd: u.costUsd ?? 0,
              result: u.ok ? 'ok' : 'error',
              ...(u.reason ? { reason: u.reason } : {})
            })
          )
          routers.push({ router, label: JEV_EVAL_MODEL_LABEL.jev })
        } else {
          // Haiku：本机 claude -p，沿用现有登录；在空临时目录里跑，避免读到项目配置
          scratch = await mkdtemp(join(tmpdir(), 'flagship-haiku-eval-'))
          routers.push({
            router: createHaikuRouter({ exec: this.h.deps.jevExec ?? defaultExec, binary: this.h.claudeRuntime.claudeBinary(), cwd: scratch, env: cleanEnv(this.h.baseEnv) }),
            label: JEV_EVAL_MODEL_LABEL.haiku
          })
        }
      }
      const out = await runMatrix({
        routers,
        samples: capped.samples,
        context: { roster, board },
        rounds,
        signal: abort.signal,
        now: () => performance.now(),
        onProgress: (done, total) => this.h.deps.host.broadcast(IPC_PUSH.jevEvalProgress, { done, total })
      })
      const matrix = computeMatrix(out.runs)
      const now = new Date()
      const meta: MatrixReportMeta = {
        project: ctx.cfg.name,
        generatedAt: now.toISOString(),
        totalInputs: set.samples.length + set.unrouted + set.moved,
        unrouted: set.unrouted,
        moved: set.moved,
        sampleCount: capped.samples.length,
        explicitCount: capped.explicit,
        trimmed: capped.trimmed,
        rounds,
        rosterNames: roster.map((r) => r.name),
        boardCount: board.length,
        cancelled: out.cancelled,
        authFailed: out.runs.filter((r) => out.authFailed.includes(r.id)).map((r) => r.label)
      }
      const firstRound = out.runs.map((r) => ({ label: r.label, stats: computeStats(r.rounds[0] ?? []) }))
      const dir = join(ctx.dir, 'experiments')
      await mkdir(dir, { recursive: true })
      const reportPath = join(dir, `jev-eval-${timestamp(now)}.md`)
      await writeFile(reportPath, renderMatrixReport(matrix, firstRound, meta), 'utf8')
      return { status: out.cancelled ? 'cancelled' : 'done', reportPath, summary: matrixSummaryText(matrix, meta) }
    } finally {
      this.running.delete(slug)
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** 在系统文件管理器 / 默认应用里打开报告；只允许打开本项目 experiments 目录下的 .md。 */
  openReport(windowId: number, file: string): void {
    const ctx = this.h.requireBound(windowId)
    const dir = join(ctx.dir, 'experiments') + sep
    if (!file.startsWith(dir) || !file.endsWith('.md') || file.includes('..')) throw new Error('只能打开本项目的评测报告')
    this.h.deps.host.openPath?.(file)
  }
}
