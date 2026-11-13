import { randomBytes } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'

/**
 * 对专用锁文件加互斥锁：lockTarget 始终视为专用锁文件路径，不存在则（连同目录）创建空文件后再锁，
 * 不会根据存在性切换锁对象。调用方只应传专用锁文件（如 `<projectDir>/board.lock`）。
 */
export async function withLock<T>(lockTarget: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockTarget), { recursive: true })
  await writeFile(lockTarget, '', { flag: 'a' })
  const release = await lockfile.lock(lockTarget, {
    stale: 10000,
    // 5ms 起按 1.5 倍退避、单次上限 100ms，最坏累计等待约 20s（>= stale 10s）
    retries: { retries: 200, factor: 1.5, minTimeout: 5, maxTimeout: 100 }
  })
  try {
    return await fn()
  } finally {
    await release()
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
