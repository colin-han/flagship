import { randomBytes } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'

/** 进行中的 withLock 调用（含等锁阶段）：测试 teardown 删除临时目录前用 whenLocksIdle 等它们结束（TK-142）。 */
const activeLocks = new Set<Promise<unknown>>()

/** 等所有进行中的 withLock 结束（成功或失败都算）；之后才能放心删除它们用到的目录。 */
export async function whenLocksIdle(): Promise<void> {
  while (activeLocks.size > 0) await Promise.allSettled([...activeLocks])
}

/** 锁丢失 / 释放失败的日志出口（默认 console.warn）；测试可替换以断言。 */
let lockWarn: (message: string) => void = (m) => console.warn(m)
export function setLockWarn(fn: (message: string) => void): () => void {
  const prev = lockWarn
  lockWarn = fn
  return () => void (lockWarn = prev)
}

/** proper-lockfile 的锁刷新参数；update 缺省为 stale / 2。测试可通过 withLock 的 opts 缩短。 */
export interface LockOptions {
  stale?: number
  update?: number
}

/**
 * 对专用锁文件加互斥锁：lockTarget 始终视为专用锁文件路径，不存在则（连同目录）创建空文件后再锁，
 * 不会根据存在性切换锁对象。调用方只应传专用锁文件（如 `<projectDir>/board.lock`）。
 */
export function withLock<T>(lockTarget: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const run = withLockInner(lockTarget, fn, opts)
  const tracked = run.then(
    () => undefined,
    () => undefined
  )
  activeLocks.add(tracked)
  void tracked.finally(() => activeLocks.delete(tracked))
  return run
}

async function withLockInner<T>(lockTarget: string, fn: () => Promise<T>, opts: LockOptions): Promise<T> {
  await mkdir(dirname(lockTarget), { recursive: true })
  await writeFile(lockTarget, '', { flag: 'a' })
  const release = await lockfile.lock(lockTarget, {
    stale: opts.stale ?? 10000,
    ...(opts.update === undefined ? {} : { update: opts.update }),
    // 5ms 起按 1.5 倍退避、单次上限 100ms，最坏累计等待约 20s（>= stale 10s）
    retries: { retries: 200, factor: 1.5, minTimeout: 5, maxTimeout: 100 },
    // 锁在持有期间丢失（锁文件 / 目录被删，或系统卡顿使刷新超过 stale）：proper-lockfile 默认直接 throw，
    // 在刷新定时器里成了未捕获异常，会拖垮 Electron 主进程（TK-142）。
    // 取舍：只记日志，让 fn 正常结束——丢锁只意味着这段时间互斥可能失效，所有写入本身都是原子替换（writeFileAtomic），
    // 不会写出半个文件；为此中断正在进行的写入反而会丢数据。
    onCompromised: (err) => lockWarn(`[锁] ${lockTarget} 在持有期间丢失：${err.message}（互斥可能暂时失效，写入本身是原子的，继续）`)
  })
  try {
    return await fn()
  } finally {
    // 锁已丢失时 release 会报错（ERELEASED / ENOENT）：吞掉，不能让它盖过 fn 的结果或异常。
    await release().catch((e: unknown) => lockWarn(`[锁] 释放 ${lockTarget} 失败（忽略）：${e instanceof Error ? e.message : String(e)}`))
  }
}

/** 同目录写临时文件后 rename，保证读者看不到半写文件。`mode` 作用于临时文件，rename 后保留。 */
export async function writeFileAtomic(path: string, content: string, opts: { mode?: number } = {}): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: opts.mode })
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
}
