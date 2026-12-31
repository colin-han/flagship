import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEPENDENCY_DONE } from '@flagship/board-core'
import type { Task } from '../../shared/types'
import { writeFileAtomic } from '../store/atomicFile'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/**
 * 任务依赖的程序检查（TK-555，lead-slot.md §4）：打开「消息直达 Architect」后代替 task-manager 的例行走查，
 * 只查四类能由程序判定的问题，发现才通知 architect，同一问题只通知一次；范围重叠与需求矛盾由 architect 建任务时检查。
 */
export type DependencyIssueKind = 'missing' | 'cancelled' | 'cycle' | 'undeclared'

export interface DependencyIssue {
  /** 去重键：同一问题不变 */
  key: string
  kind: DependencyIssueKind
  text: string
}

type CheckedTask = Pick<Task, 'id' | 'title' | 'status' | 'dependsOn' | 'body'>

const CLOSED: ReadonlySet<Task['status']> = new Set<Task['status']>([...DEPENDENCY_DONE, 'cancelled'])
/** 「依赖 TK-1、TK-2」「前置任务：TK-3」；前面带「不 / 无 / 没有」的是说没有依赖 */
const DECLARES_RE = /(不再|不|无需|无|没有)?(?:依赖|前置)(?:于|任务|条件)?[\s:：]*((?:TK-\d+[\s、,，和与及]*)+)/g

/** 任务正文里声明的依赖；进展记录与代码块、引用不算（那里常常是在转述别的任务）。 */
export function declaredDependencies(body: string): string[] {
  const own = body
    .split(/^## 进展记录/m)[0]
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^>.*$/gm, '')
  const out = new Set<string>()
  for (const m of own.matchAll(DECLARES_RE)) if (m[1] === undefined) for (const id of m[2].match(/TK-\d+/g) ?? []) out.add(id)
  return [...out]
}

/** 每个环只报一次：成员按编号排序作键。 */
function findCycles(tasks: readonly CheckedTask[], byId: ReadonlyMap<string, CheckedTask>): string[][] {
  const found = new Map<string, string[]>()
  const done = new Set<string>()
  const walk = (id: string, path: string[]): void => {
    const at = path.indexOf(id)
    if (at >= 0) {
      const cycle = path.slice(at)
      found.set([...cycle].sort().join(','), cycle)
      return
    }
    if (done.has(id)) return
    for (const d of byId.get(id)?.dependsOn ?? []) walk(d, [...path, id])
    done.add(id)
  }
  for (const t of tasks) walk(t.id, [])
  return [...found.values()]
}

/** 找出未收尾任务的依赖问题。 */
export function findDependencyIssues(all: readonly CheckedTask[]): DependencyIssue[] {
  const byId = new Map(all.map((t) => [t.id, t]))
  const open = all.filter((t) => !CLOSED.has(t.status))
  const out: DependencyIssue[] = []
  for (const t of open) {
    const deps = t.dependsOn ?? []
    for (const d of deps) {
      const status = byId.get(d)?.status
      if (status === undefined) out.push({ key: `missing:${t.id}:${d}`, kind: 'missing', text: `${t.id}《${t.title}》依赖的 ${d} 不存在` })
      else if (status === 'cancelled') out.push({ key: `cancelled:${t.id}:${d}`, kind: 'cancelled', text: `${t.id}《${t.title}》依赖的 ${d} 已取消，不会自动解除` })
    }
    for (const d of declaredDependencies(t.body)) {
      const target = byId.get(d)
      // 已经完成的不影响执行；正文提到的编号不存在多半是笔误或别的看板，不报
      if (d === t.id || deps.includes(d) || !target || DEPENDENCY_DONE.has(target.status)) continue
      out.push({ key: `undeclared:${t.id}:${d}`, kind: 'undeclared', text: `${t.id}《${t.title}》正文写了依赖 ${d}，但没有登记 dependsOn` })
    }
  }
  for (const c of findCycles(open, new Map(open.map((t) => [t.id, t])))) {
    out.push({ key: `cycle:${[...c].sort().join(',')}`, kind: 'cycle', text: `依赖成环：${[...c, c[0]].join(' → ')}` })
  }
  return out
}

export const dependencyMessage = (issues: readonly DependencyIssue[]): string =>
  `${FLAGSHIP_EVENT} 依赖检查发现 ${issues.length} 个问题：\n${issues.map((i) => `- ${i.text}`).join('\n')}\n` +
  '请用 task_get 核对后处理：task_update(id, dependsOn=[…]) 补登记或改正，前置任务已取消的改依赖、解除挂起或取消任务。同一问题不会重复通知。'

/** 已通知过的问题（落盘：app 重启后不重复通知）；问题消失后移除，再次出现会重新通知。 */
export class DependencyNotices {
  private readonly file: string

  constructor(projectDir: string) {
    this.file = join(projectDir, 'dependency-notices.json')
  }

  private async read(): Promise<string[]> {
    try {
      const v: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return [] // 不存在或损坏：最多重复通知一次
    }
  }

  /** 返回还没通知过的问题，并把当前全部问题记为已通知。 */
  async takeNew(issues: readonly DependencyIssue[]): Promise<DependencyIssue[]> {
    const known = await this.read()
    const keys = issues.map((i) => i.key)
    if (known.length !== keys.length || keys.some((k) => !known.includes(k))) await writeFileAtomic(this.file, `${JSON.stringify(keys)}\n`)
    return issues.filter((i) => !known.includes(i.key))
  }
}
