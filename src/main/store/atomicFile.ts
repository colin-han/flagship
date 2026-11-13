import { randomBytes } from 'node:crypto'
import { access, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 对目标文件加互斥锁；目标不存在时锁其目录下的 `.lock` 文件。 */
export async function withLock<T>(lockTarget: string, fn: () => Promise<T>): Promise<T> {
  let target = lockTarget
  if (!(await exists(target))) {
    const dir = dirname(lockTarget)
    await mkdir(dir, { recursive: true })
    target = join(dir, '.lock')
    if (!(await exists(target))) await writeFile(target, '', { flag: 'a' })
  }
  const release = await lockfile.lock(target, {
    stale: 10000,
    retries: { retries: 200, factor: 1, minTimeout: 5, maxTimeout: 20 }
  })
  try {
    return await fn()
  } finally {
    await release()
  }
}

/** 同目录写临时文件后 rename，保证读者看不到半写文件。 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => undefined)
    throw err
  }
}
