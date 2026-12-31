import { join } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'
import { activeRequestOf, canTransition, recoverRequests, requestId, ARCHIVE_REQUEST_STATUS_LABEL, type ArchiveRequest, type ArchiveRequestStatus } from '../../shared/archiveRequest'
import { asObject, keptCounter, maxNumber, readDataFile, saveCounter } from '../store/dataFile'

/**
 * 归档请求的持久化（归档前沟通，docs/requirements/project-archive.md §11）：`<数据目录>/archive-requests.json`。
 * 放在应用数据目录（不在项目数据目录里）：项目关闭、归档后数据目录被清空时请求记录仍在。app 重启后按 recoverRequests 继续。
 * 所有写操作在进程内串行；已结束（done / cancelled）的只保留最近 KEEP_FINISHED 条。
 */

export const ARCHIVE_REQUESTS_FILE = 'archive-requests.json'
const KEEP_FINISHED = 50

interface FileShape {
  next: number
  requests: ArchiveRequest[]
}

const STATUSES: readonly ArchiveRequestStatus[] = ['discussing', 'confirming', 'archiving', 'done', 'cancelled']

function parse(raw: unknown): FileShape {
  if (typeof raw !== 'object' || raw === null) return { next: 1, requests: [] }
  const { next, requests } = raw as Record<string, unknown>
  const list = Array.isArray(requests)
    ? requests.filter((r): r is ArchiveRequest => typeof r === 'object' && r !== null && typeof (r as ArchiveRequest).id === 'string' && typeof (r as ArchiveRequest).slug === 'string' && STATUSES.includes((r as ArchiveRequest).status))
    : []
  const maxId = list.reduce((m, r) => Math.max(m, Number(r.id.replace(/^AR-/, '')) || 0), 0)
  return { next: Math.max(typeof next === 'number' && Number.isFinite(next) ? next : 1, maxId + 1), requests: list }
}

export class ArchiveRequestStore {
  private readonly file: string
  private data: FileShape | undefined
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    dataDir: string,
    private readonly now: () => Date = () => new Date()
  ) {
    this.file = join(dataDir, ARCHIVE_REQUESTS_FILE)
  }

  private async load(): Promise<FileShape> {
    if (this.data) return this.data
    const saved = await readDataFile(this.file, asObject, (raw) => saveCounter(this.file, Math.max(maxNumber(raw, /"next":\s*(\d+)/g), maxNumber(raw, /"AR-(\d+)"/g) + 1)))
    const data = parse(saved)
    data.next = await keptCounter(this.file, data.next)
    this.data = data
    return this.data
  }

  private async save(d: FileShape): Promise<void> {
    const finished = d.requests.filter((r) => r.status === 'done' || r.status === 'cancelled')
    const drop = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED)).map((r) => r.id))
    d.requests = d.requests.filter((r) => !drop.has(r.id))
    await saveCounter(this.file, d.next)
    await writeFileAtomic(this.file, `${JSON.stringify(d, null, 2)}\n`)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  async list(): Promise<ArchiveRequest[]> {
    return [...(await this.load()).requests]
  }

  async get(id: string): Promise<ArchiveRequest | undefined> {
    return (await this.load()).requests.find((r) => r.id === id)
  }

  async activeOf(slug: string): Promise<ArchiveRequest | undefined> {
    return activeRequestOf((await this.load()).requests, slug)
  }

  /** 新建请求（状态 discussing）；同一项目已有进行中的请求时抛错。 */
  create(input: { slug: string; origin?: number; discussionId?: string }): Promise<ArchiveRequest> {
    return this.serial(async () => {
      const d = await this.load()
      const existing = activeRequestOf(d.requests, input.slug)
      if (existing) throw new Error(`项目 ${input.slug} 已有进行中的归档请求 ${existing.id}（${ARCHIVE_REQUEST_STATUS_LABEL[existing.status]}）`)
      const at = this.now().toISOString()
      const r: ArchiveRequest = {
        id: requestId(d.next),
        slug: input.slug,
        status: 'discussing',
        ...(input.discussionId ? { discussionId: input.discussionId } : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        createdAt: at,
        updatedAt: at
      }
      d.next += 1
      d.requests.push(r)
      await this.save(d)
      return r
    })
  }

  /**
   * 修改请求：patch 里的 status 必须是允许的迁移（canTransition），否则抛错；
   * 值为 undefined 的字段被删除（如清掉 lastError）。
   */
  update(id: string, patch: Partial<Omit<ArchiveRequest, 'id' | 'slug' | 'createdAt'>>): Promise<ArchiveRequest> {
    return this.serial(async () => {
      const d = await this.load()
      const i = d.requests.findIndex((r) => r.id === id)
      if (i < 0) throw new Error(`归档请求 ${id} 不存在`)
      const cur = d.requests[i]
      if (patch.status && patch.status !== cur.status && !canTransition(cur.status, patch.status)) {
        throw new Error(`归档请求 ${id} 当前是「${ARCHIVE_REQUEST_STATUS_LABEL[cur.status]}」，不能改成「${ARCHIVE_REQUEST_STATUS_LABEL[patch.status]}」`)
      }
      const next: ArchiveRequest = { ...cur, ...patch, updatedAt: this.now().toISOString() }
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[k]
      d.requests[i] = next
      await this.save(d)
      return next
    })
  }

  /** 启动时恢复（见 recoverRequests）；返回恢复后的全部请求。 */
  recover(isArchived: (slug: string) => boolean): Promise<ArchiveRequest[]> {
    return this.serial(async () => {
      const d = await this.load()
      const before = JSON.stringify(d.requests)
      d.requests = recoverRequests(d.requests, isArchived, this.now().toISOString())
      if (JSON.stringify(d.requests) !== before) await this.save(d)
      return [...d.requests]
    })
  }
}
