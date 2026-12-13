import type { BoardTask, Discussion, Phase } from './types'

// 存储端口（D-108 M0）：看板规则不关心数据存在哪里，宿主实现这个接口。
// Flagship 的实现是 BoardStore（项目数据目录下的 markdown + frontmatter 文件与 events.jsonl）；
// 通用 MCP server / 其他宿主可以换成自己的存储。核心包自带一个内存实现（MemoryStorage），供测试与原型使用。

/** 追加到事件日志的一条事件（宿主可扩展字段与 kind 的取值）。 */
export interface BoardEventInput {
  actor: string
  kind: string
  ref?: string
  text: string
}

/**
 * 讨论 / 任务 / 阶段 / 事件的读写。
 * - list 返回按编号升序的全部条目；get 不存在时抛错（错误文案含编号）；
 * - put 按 id 新建或整体覆盖（新建时由宿主决定文件名等存储细节），不做业务校验——规则校验由调用方用核心包的函数完成；
 * - appendEvent 只追加，不修改已有事件。
 */
export interface StoragePort<T extends BoardTask = BoardTask, D extends Discussion = Discussion, P extends Phase = Phase, E extends BoardEventInput = BoardEventInput> {
  listDiscussions(): Promise<D[]>
  getDiscussion(id: string): Promise<D>
  putDiscussion(d: D): Promise<void>
  listTasks(): Promise<T[]>
  getTask(id: string): Promise<T>
  putTask(t: T): Promise<void>
  listPhases(): Promise<P[]>
  getPhase(id: string): Promise<P>
  putPhase(p: P): Promise<void>
  appendEvent(e: E): Promise<void>
}

/** 编号（D-n / TK-n / P-n）的数字部分，用于排序。 */
const idNumber = (id: string): number => Number(id.slice(id.lastIndexOf('-') + 1))
const byId = <X extends { id: string }>(a: X, b: X): number => idNumber(a.id) - idNumber(b.id)

/** 内存存储：读写都是深拷贝，避免调用方改了返回值却没 put 也生效。 */
export class MemoryStorage<T extends BoardTask = BoardTask, D extends Discussion = Discussion, P extends Phase = Phase, E extends BoardEventInput = BoardEventInput> implements StoragePort<T, D, P, E> {
  private readonly discussions = new Map<string, D>()
  private readonly tasks = new Map<string, T>()
  private readonly phases = new Map<string, P>()
  readonly events: E[] = []

  async listDiscussions(): Promise<D[]> {
    return [...this.discussions.values()].map((d) => structuredClone(d)).sort(byId)
  }
  async getDiscussion(id: string): Promise<D> {
    const d = this.discussions.get(id)
    if (!d) throw new Error(`讨论 ${id} 不存在`)
    return structuredClone(d)
  }
  async putDiscussion(d: D): Promise<void> {
    this.discussions.set(d.id, structuredClone(d))
  }
  async listTasks(): Promise<T[]> {
    return [...this.tasks.values()].map((t) => structuredClone(t)).sort(byId)
  }
  async getTask(id: string): Promise<T> {
    const t = this.tasks.get(id)
    if (!t) throw new Error(`任务 ${id} 不存在`)
    return structuredClone(t)
  }
  async putTask(t: T): Promise<void> {
    this.tasks.set(t.id, structuredClone(t))
  }
  async listPhases(): Promise<P[]> {
    return [...this.phases.values()].map((p) => structuredClone(p)).sort(byId)
  }
  async getPhase(id: string): Promise<P> {
    const p = this.phases.get(id)
    if (!p) throw new Error(`阶段 ${id} 不存在`)
    return structuredClone(p)
  }
  async putPhase(p: P): Promise<void> {
    this.phases.set(p.id, structuredClone(p))
  }
  async appendEvent(e: E): Promise<void> {
    this.events.push(structuredClone(e))
  }
}
