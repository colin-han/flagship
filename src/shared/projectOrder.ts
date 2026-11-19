/**
 * 项目启动顺序（TK-180）：已启动（激活）的项目按启动先后编号，供 ⌃数字 切换项目与项目菜单的快捷键提示使用。
 * 只在主进程维护，通过 IPC 同步给所有窗口，保证各窗口看到的编号一致。
 */

/** 快捷键编号只用 1~9，超出的项目没有快捷键。 */
export const MAX_PROJECT_SHORTCUT = 9

/** 启动顺序表：激活时追加（已存在则保持原位置），停止时移除，后面的项目依次前移。 */
export class StartOrder {
  private order: string[] = []

  /** 返回顺序是否发生变化。 */
  add(slug: string): boolean {
    if (this.order.includes(slug)) return false
    this.order.push(slug)
    return true
  }

  remove(slug: string): boolean {
    const i = this.order.indexOf(slug)
    if (i < 0) return false
    this.order.splice(i, 1)
    return true
  }

  list(): string[] {
    return [...this.order]
  }
}

/** slug → 编号（1 起）；只给前 9 个已启动项目编号。 */
export function projectNumbers(started: readonly string[]): Map<string, number> {
  return new Map(started.slice(0, MAX_PROJECT_SHORTCUT).map((slug, i) => [slug, i + 1]))
}

/** 第 n 个（1 起）已启动项目的 slug；没有则 undefined。 */
export function projectAt(started: readonly string[], n: number): string | undefined {
  return n >= 1 && n <= MAX_PROJECT_SHORTCUT ? started[n - 1] : undefined
}
