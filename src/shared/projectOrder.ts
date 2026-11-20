/**
 * 项目编号（TK-180 / TK-186）：已启动（激活）的项目按**显示名字母序**编号，供 ⌃数字 切换项目与项目菜单的快捷键提示使用。
 * 主进程只维护"已启动项目集合"并通过 IPC 同步给所有窗口；排序是这里的纯函数，各窗口用同一份项目配置算出同样的编号。
 */

/** 快捷键编号只用 1~9，超出的项目没有快捷键。 */
export const MAX_PROJECT_SHORTCUT = 9

/** 已启动项目集合：激活时加入、停止时移除（顺序无意义，编号由 {@link orderStartedProjects} 排序得出）。 */
export class StartedProjects {
  private readonly slugs = new Set<string>()

  /** 返回集合是否发生变化。 */
  add(slug: string): boolean {
    if (this.slugs.has(slug)) return false
    this.slugs.add(slug)
    return true
  }

  remove(slug: string): boolean {
    return this.slugs.delete(slug)
  }

  list(): string[] {
    return [...this.slugs]
  }
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

export interface NamedProject {
  slug: string
  name: string
  /** 已归档（TK-209）：不参与编号 */
  archived?: boolean
}

/** 项目显示顺序：按显示名（不区分大小写、数字按数值）排序，同名按 slug；不修改入参。 */
export function sortProjectsByName<T extends NamedProject>(projects: readonly T[]): T[] {
  return [...projects].sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.slug, b.slug))
}

/**
 * 已启动项目的编号顺序：`started` 里存在、且能在项目配置里找到的项目，按显示名字母序排列。
 * 项目配置里没有的 slug（尚未载入）忽略；改名后重新调用即得新顺序。
 */
export function orderStartedProjects(started: readonly string[], projects: readonly NamedProject[]): string[] {
  const set = new Set(started)
  return sortProjectsByName(projects.filter((p) => set.has(p.slug) && p.archived !== true)).map((p) => p.slug)
}

/** slug → 编号（1 起）；`ordered` 是已排好序的已启动项目，只给前 9 个编号。 */
export function projectNumbers(ordered: readonly string[]): Map<string, number> {
  return new Map(ordered.slice(0, MAX_PROJECT_SHORTCUT).map((slug, i) => [slug, i + 1]))
}

/** 第 n 个（1 起）项目的 slug；没有则 undefined。 */
export function projectAt(ordered: readonly string[], n: number): string | undefined {
  return n >= 1 && n <= MAX_PROJECT_SHORTCUT ? ordered[n - 1] : undefined
}

/** 项目菜单的显示顺序：已启动的按编号顺序在前，未启动的在后（保持原顺序）。 */
export function menuProjects<T extends NamedProject>(projects: readonly T[], started: readonly string[]): T[] {
  const set = new Set(started)
  const on = sortProjectsByName(projects.filter((p) => set.has(p.slug)))
  return [...on, ...projects.filter((p) => !set.has(p.slug))]
}
