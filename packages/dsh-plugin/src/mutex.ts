/** 按 key 串行执行（同一 workspace 的写入排队，避免读改写交错）。 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>()
  run<R>(key: string, fn: () => Promise<R>): Promise<R> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => undefined)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return next
  }
}
