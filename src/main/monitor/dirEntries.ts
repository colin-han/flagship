import { readdir } from 'node:fs/promises'

/** 目录顶层的名字；目录不存在返回 undefined。 */
export async function dirEntries(dir: string): Promise<string[] | undefined> {
  try {
    return await readdir(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}
