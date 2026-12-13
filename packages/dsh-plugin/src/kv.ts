// DSH 存储域（`ctx.storageDomain`）里一张 KV 表的最小形状（TK-504 实测：get / entries / keys / size / put / update / delete，没有 values()）。
// 存储适配只依赖这个接口，单测用内存实现，运行时传入真正的 KvTable。

export interface KvTableLike<V> {
  get(key: string): V | undefined
  entries(): Iterable<[string, V]>
  put(key: string, value: V): Promise<void> | void
  delete(key: string): Promise<unknown> | unknown
}

/** 内存版 KV 表（测试与原型用）：读写都深拷贝。 */
export class MemoryKvTable<V> implements KvTableLike<V> {
  private readonly rows = new Map<string, V>()
  get(key: string): V | undefined {
    const v = this.rows.get(key)
    return v === undefined ? undefined : structuredClone(v)
  }
  *entries(): Iterable<[string, V]> {
    for (const [k, v] of this.rows) yield [k, structuredClone(v)]
  }
  put(key: string, value: V): void {
    this.rows.set(key, structuredClone(value))
  }
  delete(key: string): boolean {
    return this.rows.delete(key)
  }
}

/** 表里 workspace 前缀下的全部行。 */
export function rowsWithPrefix<V>(table: KvTableLike<V>, prefix: string): V[] {
  const out: V[] = []
  for (const [k, v] of table.entries()) if (k.startsWith(prefix)) out.push(v)
  return out
}
