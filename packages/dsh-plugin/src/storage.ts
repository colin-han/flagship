import type { BoardTask, Phase, StoragePort } from '@flagship/board-core'
import { rowsWithPrefix, type KvTableLike } from './kv'
import type { PluginDiscussion, PluginEvent } from './types'

// board-core 的 StoragePort 落在 DSH 存储域上（D-108 M1）：一个存储域、四张表，key = `<workspaceId>/<id>`，
// 每个 workspace（= 项目）一份数据，互不可见。事件表的 key 是 `<workspaceId>/<序号补零>`，只追加。

export interface BoardTables {
  discussions: KvTableLike<PluginDiscussion>
  tasks: KvTableLike<BoardTask>
  phases: KvTableLike<Phase>
  events: KvTableLike<PluginEvent>
}

const idNumber = (id: string): number => Number(id.slice(id.lastIndexOf('-') + 1))
const byId = <X extends { id: string }>(a: X, b: X): number => idNumber(a.id) - idNumber(b.id)

/** workspace 的 key 前缀；workspaceId 不能为空、不能含 `/`（否则前缀会串到别的 workspace）。 */
export function workspacePrefix(workspaceId: string): string {
  if (workspaceId === '' || workspaceId.includes('/')) throw new Error(`workspace id 不合法：${JSON.stringify(workspaceId)}`)
  return `${workspaceId}/`
}

export class DomainStorage implements StoragePort<BoardTask, PluginDiscussion, Phase, PluginEvent> {
  private readonly prefix: string
  private eventSeq: number | undefined

  constructor(
    private readonly tables: BoardTables,
    readonly workspaceId: string,
    private readonly now: () => Date = () => new Date()
  ) {
    this.prefix = workspacePrefix(workspaceId)
  }

  private get<V>(table: KvTableLike<V>, id: string, what: string): V {
    const v = table.get(this.prefix + id)
    if (v === undefined) throw new Error(`${what} ${id} 不存在`)
    return v
  }

  async listDiscussions(): Promise<PluginDiscussion[]> {
    return rowsWithPrefix(this.tables.discussions, this.prefix).sort(byId)
  }
  async getDiscussion(id: string): Promise<PluginDiscussion> {
    return this.get(this.tables.discussions, id, '讨论')
  }
  async putDiscussion(d: PluginDiscussion): Promise<void> {
    await this.tables.discussions.put(this.prefix + d.id, d)
  }
  async listTasks(): Promise<BoardTask[]> {
    return rowsWithPrefix(this.tables.tasks, this.prefix).sort(byId)
  }
  async getTask(id: string): Promise<BoardTask> {
    return this.get(this.tables.tasks, id, '任务')
  }
  async putTask(t: BoardTask): Promise<void> {
    await this.tables.tasks.put(this.prefix + t.id, t)
  }
  async listPhases(): Promise<Phase[]> {
    return rowsWithPrefix(this.tables.phases, this.prefix).sort(byId)
  }
  async getPhase(id: string): Promise<Phase> {
    return this.get(this.tables.phases, id, '阶段')
  }
  async putPhase(p: Phase): Promise<void> {
    await this.tables.phases.put(this.prefix + p.id, p)
  }

  /** 本 workspace 的事件，按追加顺序。 */
  async listEvents(): Promise<PluginEvent[]> {
    return [...this.tables.events.entries()]
      .filter(([k]) => k.startsWith(this.prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, v]) => v)
  }

  async appendEvent(e: PluginEvent): Promise<void> {
    if (this.eventSeq === undefined) {
      let max = 0
      for (const [k] of this.tables.events.entries()) if (k.startsWith(this.prefix)) max = Math.max(max, Number(k.slice(this.prefix.length)))
      this.eventSeq = max
    }
    this.eventSeq += 1
    await this.tables.events.put(`${this.prefix}${String(this.eventSeq).padStart(9, '0')}`, { at: this.now().toISOString(), ...e })
  }
}
