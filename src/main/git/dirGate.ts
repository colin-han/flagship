import path from 'node:path'

/**
 * 按目录排队的独占（TK-707）：新建 / 初始化某个 worktree 和往它里面补建子仓库不能同时进行。
 * 只挡同一个目录，不同目录互不影响。不可重入。
 */
export class DirGate {
  /** 目录 → 排在最后的那个占用结束 */
  private readonly tails = new Map<string, Promise<void>>()

  busy(dir: string): boolean {
    return this.tails.has(path.resolve(dir))
  }

  /** 等前面的占用结束后独占执行。调用时就排上队：紧接着的 busy() 为 true。 */
  run<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(dir)
    const result = (this.tails.get(key) ?? Promise.resolve()).then(fn)
    const tail = result.then(
      () => undefined,
      () => undefined
    ).then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    this.tails.set(key, tail)
    return result
  }

  /** 现在和排着的占用都结束后回调（不论成败） */
  whenFree(dir: string, cb: () => void): void {
    const tail = this.tails.get(path.resolve(dir))
    if (tail === undefined) cb()
    else void tail.then(() => this.whenFree(dir, cb))
  }
}
