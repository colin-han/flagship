import type { SearchHit, SearchResult, SearchTab } from '../../shared/search'
import { SEARCH_TABS } from '../../shared/search'
import type { ProjectContext, WindowId } from '../controller/types'
import type { AppController } from '../appController'
import { appDocs } from './appDocs'
import { ProjectSearchIndex, type SearchSource } from './searchIndex'

/** SearchService 依赖的 AppController 成员。 */
export type SearchServiceHost = Pick<AppController, 'deps' | 'requireBound' | 'resources' | 'taskCycle'>

/** 把项目上下文适配成索引的数据来源（cfg / sessionNames 每次现取，配置修改后不过期）。 */
export function sourceOf(ctx: ProjectContext, h: Pick<SearchServiceHost, 'deps' | 'resources' | 'taskCycle'>): SearchSource {
  return {
    get dir() {
      return ctx.dir
    },
    get cfg() {
      return ctx.cfg
    },
    get sessionNames() {
      return ctx.sessionNames
    },
    listTasks: () => ctx.board.listTasks(),
    listDiscussions: () => ctx.board.listDiscussions(),
    listPhases: () => ctx.board.listPhases(),
    listSchedulers: () => ctx.schedulers.list({ includeArchived: true }),
    listMonitors: () => ctx.monitors.list({ includeArchived: true }),
    monitorInstructions: async (name) => (await ctx.monitors.get(name)).instructions,
    sessions: () => ctx.sessions.list(),
    waitInputs: () => ({ now: h.deps.now?.() ?? Date.now(), project: ctx.cfg.slug, resources: h.resources.snapshot(), dispatches: h.taskCycle.waits.get(ctx.cfg.slug) }),
    onChange: (fn) => {
      ctx.events.on('event', fn)
    }
  }
}

/** ⌘P 全局搜索的界面 IPC（TK-320）：每个项目一个内存索引，只查当前窗口绑定的项目。 */
export class SearchService {
  private readonly indexes = new WeakMap<ProjectContext, ProjectSearchIndex>()

  constructor(private readonly h: SearchServiceHost) {}

  private indexOf(windowId: WindowId): ProjectSearchIndex {
    const ctx = this.h.requireBound(windowId)
    let idx = this.indexes.get(ctx)
    if (!idx) {
      idx = new ProjectSearchIndex(sourceOf(ctx, this.h))
      this.indexes.set(ctx, idx)
    }
    return idx
  }

  search(windowId: WindowId, query: string, tab: SearchTab): Promise<SearchResult> {
    if (typeof query !== 'string' || !(SEARCH_TABS as readonly string[]).includes(tab)) throw new Error('搜索参数无效')
    return this.indexOf(windowId).search(query.slice(0, 200), tab, appDocs({ coordinator: this.h.deps.settings.coordinator === true }))
  }

  searchRecent(windowId: WindowId): Promise<SearchHit[]> {
    return this.indexOf(windowId).recentHits()
  }

  searchRecordRecent(windowId: WindowId, ref: string): Promise<void> {
    if (typeof ref !== 'string' || ref === '' || ref.length > 300) throw new Error('访问记录无效')
    return this.indexOf(windowId).recordRecent(ref)
  }
}
