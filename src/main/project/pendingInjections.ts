import { join } from 'node:path'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import { asArray, readDataFile } from '../store/dataFile'
import type { MessageKind } from './delivery'

/** 待投递条目的保留时长：超过的直接丢弃（收件人长期不醒来，通知早已没有意义）。 */
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60_000

/** 一条"不唤醒、等收件人醒来再投递"的注入（wake:false，TK-140）。 */
export interface PendingInjection {
  /** 收件人会话名 */
  session: string
  /** 去重 key（enqueueOnce 的 key） */
  key: string
  text: string
  /** 创建时间（epoch ms） */
  createdAt: number
  /** 直接送达的用户消息（TK-555）：重启后照常唤醒收件人并立即写出 */
  immediate?: boolean
  /** 用户消息的收件人是怎么选出来的（TK-616）：送达时记进送达记录 */
  why?: string
  /** 消息类别（TK-735）：重启补送时据此决定要不要核对、唤醒。旧条目没有，按原来的方式处理 */
  kind?: MessageKind
}

/**
 * 待投递注入的落盘存储：`<项目数据目录>/pending-injections.json`。
 * 入队时 add、投递后 remove，写入经同一条串行链 + 文件锁 + 原子替换，app 重启后由 load 取回。
 * 读不出来（损坏 / 不存在）按空处理；写失败只上报，不影响内存队列。
 */
export class PendingInjectionStore {
  private readonly file: string
  private readonly lock: string
  private chain: Promise<void> = Promise.resolve()

  constructor(
    projectDir: string,
    private readonly onError: (message: string) => void = () => undefined
  ) {
    this.file = join(projectDir, 'pending-injections.json')
    this.lock = join(projectDir, 'pending-injections.lock')
  }

  private async read(): Promise<PendingInjection[]> {
    let parsed: unknown[]
    try {
      parsed = (await readDataFile(this.file, asArray)) ?? []
    } catch (e) {
      // 读不出来按空处理（不影响内存队列）；写会被拒绝，原文件不动
      this.onError(e instanceof Error ? e.message : String(e))
      return []
    }
    return parsed.filter((v): v is PendingInjection => {
      const e = v as Partial<PendingInjection> | null
      return typeof e === 'object' && e !== null && typeof e.session === 'string' && typeof e.key === 'string' && typeof e.text === 'string' && typeof e.createdAt === 'number'
    })
  }

  /** 串行修改：读 → 改 → 原子写。 */
  private mutate(fn: (list: PendingInjection[]) => PendingInjection[]): Promise<void> {
    const run = this.chain.then(() =>
      withLock(this.lock, async () => {
        const next = fn(await this.read())
        await writeFileAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`)
      })
    )
    this.chain = run.catch((e: unknown) => this.onError(`写入 pending-injections.json 失败：${e instanceof Error ? e.message : String(e)}`))
    return this.chain
  }

  /** 加入一条（同收件人 + key 已存在则忽略）。 */
  add(entry: PendingInjection): Promise<void> {
    return this.mutate((list) => (list.some((e) => e.session === entry.session && e.key === entry.key) ? list : [...list, entry]))
  }

  /** 投递成功后删除。 */
  remove(session: string, key: string): Promise<void> {
    return this.mutate((list) => list.filter((e) => !(e.session === session && e.key === key)))
  }

  /** 读取全部（等此前排队的写入完成后再读）。 */
  async load(): Promise<PendingInjection[]> {
    await this.chain
    return this.read()
  }

  /** 按条件整体丢弃（过期 / 收件人不存在），返回被丢弃的条目。 */
  async prune(shouldDrop: (e: PendingInjection) => boolean): Promise<PendingInjection[]> {
    const dropped: PendingInjection[] = []
    await this.mutate((list) =>
      list.filter((e) => {
        if (!shouldDrop(e)) return true
        dropped.push(e)
        return false
      })
    )
    return dropped
  }
}
