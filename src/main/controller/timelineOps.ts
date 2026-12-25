import { panelEvents, type TimelineCriteria, type TimelineCursor, type TimelinePage, type TimelinePageRequest, type TimelineQuery, type TimelineUpdate } from '../../shared/timeline'
import type { FlagshipEvent } from '../../shared/types'
import type { AppController } from '../appController'
import type { TimelineDb } from '../store/timeline/timelineDb'
import { readActors, readGroup, readPage, readSearch, readUnread, readUpdate, TimelinePreview } from './timelineReader'
import type { ProjectContext, WindowId } from './types'

/** 界面读取时间线的 IPC 操作（docs/requirements/unified-timeline.md §12）。 */
export class TimelineOps {
  private readonly previews = new WeakMap<ProjectContext, TimelinePreview>()

  constructor(private readonly h: Pick<AppController, 'requireBound'>) {}

  private async db(windowId: WindowId): Promise<TimelineDb> {
    const ctx = this.h.requireBound(windowId)
    const db = ctx.events.timeline()
    if (db) return db
    let preview = this.previews.get(ctx)
    if (!preview) this.previews.set(ctx, (preview = new TimelinePreview(ctx.dir)))
    return preview.open()
  }

  async page(windowId: WindowId, req: TimelinePageRequest): Promise<TimelinePage> {
    if (req.of !== undefined && /^(?:D|TK)-\d+$/.test(req.of)) await this.h.requireBound(windowId).board.adoptRecords(req.of)
    return readPage(await this.db(windowId), req)
  }

  async group(windowId: WindowId, where: TimelineCriteria, object: string, before: TimelineCursor, limit: number): Promise<TimelinePage> {
    return readGroup(await this.db(windowId), where, object, before, limit)
  }

  async update(windowId: WindowId, q: TimelineQuery, after: number, changed: number[]): Promise<TimelineUpdate> {
    return readUpdate(await this.db(windowId), q, after, changed)
  }

  async search(windowId: WindowId, where: TimelineCriteria, query: string): Promise<number[]> {
    return readSearch(await this.db(windowId), where, query)
  }

  async unread(windowId: WindowId, after: number): Promise<{ count: number; firstSeq?: number }> {
    return readUnread((await this.db(windowId)).events(), after)
  }

  async actors(windowId: WindowId): Promise<string[]> {
    return readActors((await this.db(windowId)).events())
  }

  async panelEvents(windowId: WindowId): Promise<FlagshipEvent[]> {
    return panelEvents(await this.h.requireBound(windowId).events.list())
  }
}
