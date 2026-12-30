import { lstat, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** 热更新（D-24）的界面缓存目录；热更新已删除（D-151），旧版可能还留着它。 */
const LEGACY_DIR = 'renderer-overlay'

/** 删除数据目录里遗留的界面缓存。只删真实目录；是符号链接或普通文件时不动，返回说明。 */
export async function removeLegacyOverlay(dataDir: string): Promise<string | undefined> {
  const dir = join(dataDir, LEGACY_DIR)
  const st = await lstat(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined
    throw e
  })
  if (!st) return undefined
  if (!st.isDirectory()) return `${dir} 不是普通目录，没有删除`
  await rm(dir, { recursive: true, force: true })
  return undefined
}
