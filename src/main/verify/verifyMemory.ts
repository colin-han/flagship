import { MEMORY_MAX_BYTES, type MemorySnapshot, type MemoryStore } from '../store/memoryStore'
import { VERIFY_MEMORY, VERIFY_MEMORY_SEED } from '../../shared/verify'

/** 验证 agent 的 memory。从来没写过时，用仓库主工作分支里的初始内容（没有就是空的）；用户清空过的不再填。 */
export async function readVerifyMemory(store: MemoryStore, readSeed: (path: string) => Promise<string | undefined>, by: string): Promise<MemorySnapshot> {
  const cur = await store.read(VERIFY_MEMORY)
  if (cur.content !== '' || cur.updatedAt !== undefined) return cur
  const seed = await readSeed(VERIFY_MEMORY_SEED)
  if (seed === undefined || seed.trim() === '' || Buffer.byteLength(seed, 'utf8') > MEMORY_MAX_BYTES) return cur
  // 同时有人写了就用对方的
  return store.update(VERIFY_MEMORY, seed, cur.version, by).catch(() => store.read(VERIFY_MEMORY))
}
