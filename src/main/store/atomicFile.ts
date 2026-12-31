import { randomBytes } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import lockfile from 'proper-lockfile'

/** 进行中的 withLock 调用（含等锁阶段）→ 锁文件路径 */
const activeLocks = new Map<Promise<unknown>, string>()

/**
 * 等进行中的 withLock 结束（成功或失败都算），之后才能放心删除它们用到的目录：关闭 / 删除项目（TK-576）、测试清理（TK-142）。
 * 传 dir 时只等锁文件在这个目录下的。每次调用都有上限（等锁约 20 秒、持锁 LOCK_MAX_HOLD_MS），不会一直等。
 */
export async function whenLocksIdle(dir?: string): Promise<void> {
  const active = (): Promise<unknown>[] => [...activeLocks].filter(([, target]) => dir === undefined || target.startsWith(dir + sep)).map(([p]) => p)
  while (active().length > 0) {
    await Promise.allSettled(active())
    // 一个写完接着写下一个的，让它有机会开始
    await new Promise((r) => setImmediate(r))
  }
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
  /** fn 最多执行多久（毫秒），缺省 LOCK_MAX_HOLD_MS */
  maxHoldMs?: number
}

/**
 * 持有锁的上限（TK-564）：锁内只有很短的文件读写。fn 一直不返回时锁会自动续期，之后所有要这把锁的操作都等不到、
 * 逐个失败，只有重启 app 才恢复。到点就放开锁并报错；fn 若后来又写完，写入本身是原子替换，不会写出半个文件。
 */
export const LOCK_MAX_HOLD_MS = 60_000

/** 操作在限定时间内没有完成，锁已放开。 */
export class LockHoldTimeoutError extends Error {
  constructor(lockTarget: string, ms: number) {
    super(`操作超过 ${Math.round(ms / 1000)} 秒没有完成，已放开锁 ${basename(lockTarget)}`)
    this.name = 'LockHoldTimeoutError'
  }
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
  activeLocks.set(tracked, lockTarget)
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
  let timer: NodeJS.Timeout | undefined
  try {
    const maxHoldMs = opts.maxHoldMs ?? LOCK_MAX_HOLD_MS
    const overdue = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new LockHoldTimeoutError(lockTarget, maxHoldMs)
        lockWarn(`[锁] ${lockTarget}：${err.message}`)
        reject(err)
      }, maxHoldMs)
    })
    return await Promise.race([fn(), overdue])
  } finally {
    clearTimeout(timer)
    // 锁已丢失时 release 会报错（ERELEASED / ENOENT）：吞掉，不能让它盖过 fn 的结果或异常。
    await release().catch((e: unknown) => lockWarn(`[锁] 释放 ${lockTarget} 失败（忽略）：${e instanceof Error ? e.message : String(e)}`))
  }
}

/** 读取失败的数据文件（见 dataFile.ts）：内容没读到，覆盖它会丢数据，读成功之前拒绝写 */
export const unreadableFiles = new Set<string>()

/** 同目录写临时文件后 rename，保证读者看不到半写文件。`mode` 作用于临时文件，rename 后保留。 */
export async function writeFileAtomic(path: string, content: string, opts: { mode?: number } = {}): Promise<void> {
  if (unreadableFiles.has(path)) throw new Error(`${path} 上次读取失败，不覆盖它；请检查文件权限后重启 Flagship`)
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
