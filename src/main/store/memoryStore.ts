import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withLock, writeFileAtomic } from './atomicFile'

/** 单个 memory 文件的大小上限（字节）。 */
export const MEMORY_MAX_BYTES = 16 * 1024

const ROLE_RE = /^[a-z][a-z0-9-]{0,30}$/

export interface MemorySnapshot {
  content: string
  /** 内容哈希：写入时用来发现并发修改 */
  version: string
  /** 最后修改者（用户 / 会话名）与时间；从未写过时为 undefined */
  updatedBy?: string
  updatedAt?: string
}

/** 写入时 version 与当前内容不符：带回当前内容，供界面显示并让用户重新整理。 */
export class MemoryConflictError extends Error {
  constructor(public readonly current: MemorySnapshot) {
    super(`memory 刚被修改过（当前 version=${current.version}），请先重新读取再改`)
    this.name = 'MemoryConflictError'
  }
}

export class MemoryTooLargeError extends Error {
  constructor(bytes: number) {
    super(`memory 超过 ${MEMORY_MAX_BYTES / 1024}KB 上限（${bytes} 字节），请先用 memory_update 整理（合并重复、删除过时条目）`)
    this.name = 'MemoryTooLargeError'
  }
}

export const memoryVersion = (content: string): string => createHash('sha256').update(content).digest('hex').slice(0, 16)

const pad = (n: number): string => String(n).padStart(2, '0')
/** `YYYY-MM-DD HH:MM`（本地时间）。 */
export function formatMinute(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 每个角色一个 memory 文件：`<projectDir>/memory/<role>.md`（app 数据目录，不进 git；会话重建、worker 删除都不丢）。
 * 最后修改者与时间存在旁路文件 `<role>.meta.json`，不混进要注入提示词的正文。
 */
export class MemoryStore {
  private readonly dir: string
  private readonly lockFile: string

  constructor(projectDir: string) {
    this.dir = join(projectDir, 'memory')
    this.lockFile = join(projectDir, 'memory.lock')
  }

  private fileOf(role: string): string {
    if (!ROLE_RE.test(role)) throw new Error(`角色名 "${role}" 不合法`)
    return join(this.dir, `${role}.md`)
  }

  /** 某角色 memory 文件的路径（给 agent 读取用）。 */
  pathOf(role: string): string {
    return this.fileOf(role)
  }

  private metaOf(role: string): string {
    this.fileOf(role)
    return join(this.dir, `${role}.meta.json`)
  }

  private async readOptional(file: string): Promise<string | undefined> {
    try {
      return await readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
  }

  async read(role: string): Promise<MemorySnapshot> {
    const content = (await this.readOptional(this.fileOf(role))) ?? ''
    let updatedBy: string | undefined
    let updatedAt: string | undefined
    const rawMeta = await this.readOptional(this.metaOf(role))
    if (rawMeta !== undefined) {
      try {
        const m = JSON.parse(rawMeta) as { by?: unknown; at?: unknown }
        if (typeof m.by === 'string') updatedBy = m.by
        if (typeof m.at === 'string') updatedAt = m.at
      } catch {
        // 旁路元数据损坏不影响正文
      }
    }
    return { content, version: memoryVersion(content), updatedBy, updatedAt }
  }

  private async write(role: string, content: string, by: string, now: Date): Promise<MemorySnapshot> {
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > MEMORY_MAX_BYTES) throw new MemoryTooLargeError(bytes)
    await mkdir(this.dir, { recursive: true })
    await writeFileAtomic(this.fileOf(role), content)
    const at = now.toISOString()
    await writeFileAtomic(this.metaOf(role), `${JSON.stringify({ by, at })}\n`)
    return { content, version: memoryVersion(content), updatedBy: by, updatedAt: at }
  }

  /** 追加一条 `- YYYY-MM-DD HH:MM：<note>`（多行笔记的后续行缩进两格）；超过上限则拒绝。 */
  async append(role: string, note: string, by: string, now: Date = new Date()): Promise<MemorySnapshot> {
    const text = note.trim()
    if (text === '') throw new Error('memory 条目不能为空')
    return this.locked(async () => {
      const cur = await this.read(role)
      const line = `- ${formatMinute(now)}：${text.replace(/\r?\n/g, '\n  ')}\n`
      const base = cur.content === '' || cur.content.endsWith('\n') ? cur.content : `${cur.content}\n`
      return this.write(role, base + line, by, now)
    })
  }

  /** 整体改写；expectedVersion 与当前内容不符时拒绝（不会静默覆盖并发修改）。 */
  async update(role: string, content: string, expectedVersion: string, by: string, now: Date = new Date()): Promise<MemorySnapshot> {
    return this.locked(async () => {
      const cur = await this.read(role)
      if (cur.version !== expectedVersion) throw new MemoryConflictError(cur)
      return this.write(role, content, by, now)
    })
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return mkdir(this.dir, { recursive: true }).then(() => withLock(this.lockFile, fn))
  }
}
