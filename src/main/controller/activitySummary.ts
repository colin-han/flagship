import { join } from 'node:path'
import { ACTIVITY_TICK_MS, ActivityService, type ActivityMember } from '../activity/activityService'
import { extractActivity, type Activity } from '../activity/extract'
import { createClaudeSummarizer } from '../activity/summarizer'
import { activityUsageFile, appendActivityUsage } from '../cost/activityUsage'
import { createTranscriptTailReader } from '../session/contextUsage'
import { errMsg } from './constants'
import type { AppController } from '../appController'

/** ActivitySummaryService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ActivitySummaryServiceHost = Pick<AppController, 'baseEnv' | 'claudeRuntime' | 'contexts' | 'deps' | 'quota' | 'sessionEnv' | 'windowsOf'>

/** 读记录末尾的字节数：够取最近几十条活动 */
const TAIL_BYTES = 256 * 1024

/** 「正在做什么」（TK-540 / D-118）的 app 侧：把 {@link ActivityService} 接到会话、窗口、限额与费用记账。 */
export class ActivitySummaryService {
  private timer: ReturnType<typeof setInterval> | undefined
  readonly service: ActivityService

  constructor(private readonly h: ActivitySummaryServiceHost) {
    const readTail = createTranscriptTailReader()
    this.service = new ActivityService({
      now: Date.now,
      enabled: () => h.deps.settings.showActivity !== false,
      online: () => h.deps.isOnline?.() ?? true,
      limited: () => h.quota.engine.limitOf('official') !== undefined,
      members: () => this.members(),
      read: h.deps.readActivity ?? (async (cwd, sessionId): Promise<Activity | undefined> => extractActivity((await readTail(cwd, sessionId, TAIL_BYTES)) ?? '')),
      summarize: h.deps.summarizeActivity ?? createClaudeSummarizer({ binary: () => h.claudeRuntime.claudeBinary(), baseEnv: () => h.baseEnv, sessionEnv: () => h.sessionEnv, cwd: join(h.deps.paths.dataDir, 'activity-cwd') }),
      publish: (slug, name, activity) => h.contexts.get(slug)?.sessions.setActivity(name, activity),
      record: (slug, usage, at) => void appendActivityUsage(activityUsageFile(h.deps.paths.projectDir(slug)), { t: new Date(at).toISOString(), ...usage }),
      log: (m) => console.error(m)
    })
  }

  private members(): ActivityMember[] {
    const out: ActivityMember[] = []
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const windowOpen = this.h.windowsOf(ctx.cfg.slug).some((id) => this.h.deps.host.exists(id))
      for (const s of ctx.sessions.list()) {
        out.push({ slug: ctx.cfg.slug, name: s.name, busy: s.status === 'busy', windowOpen, cwd: s.cwd, ...(s.sessionId ? { sessionId: s.sessionId } : {}) })
      }
    }
    return out
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), ACTIVITY_TICK_MS)
  }

  tick(): Promise<void> {
    return this.service.tick().catch((e: unknown) => console.error('[活动总结] 调度失败：', errMsg(e)))
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.service.stop()
  }
}
