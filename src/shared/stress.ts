import type { Task, TaskStatus } from './types'

/**
 * 压力段（D-89 / TK-438）的清零判定，主进程与界面共用：
 * - 待跑：标记了 stressCheck 的任务合并后带 `stressPending`，压力段补跑后清除；
 * - 修复中：压力段失败时 app 建的修复任务（`stressFix`），还没收尾（merged / released / done / cancelled 之外）。
 * 两者都为空才算「压力段已清零」：否则不许发布（release.sh 读 `.git/flagship-stress-pending`）、阶段不能完成。
 */

const CLOSED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done', 'cancelled'])

export interface StressGate {
  /** 待跑压力段的已合并任务（按进入清单的时间） */
  pending: Task[]
  /** 未完成的压力段修复任务 */
  fixes: Task[]
}

export function stressGate(tasks: readonly Task[]): StressGate {
  const pending = tasks.filter((t) => t.stressPending).sort((a, b) => (a.stressPending?.at ?? '').localeCompare(b.stressPending?.at ?? ''))
  const fixes = tasks.filter((t) => t.stressFix && !CLOSED.has(t.status))
  return { pending, fixes }
}

export const stressCleared = (g: StressGate): boolean => g.pending.length === 0 && g.fixes.length === 0

/** 一句话说明（阶段界面 / 发布拦截 / 时间线）；已清零返回 undefined。 */
export function stressGateText(g: StressGate): string | undefined {
  if (stressCleared(g)) return undefined
  const parts: string[] = []
  if (g.pending.length > 0) parts.push(`待跑 ${g.pending.map((t) => t.id).join('、')}`)
  if (g.fixes.length > 0) parts.push(`修复中 ${g.fixes.map((t) => t.id).join('、')}`)
  return `压力段未清零：${parts.join('；')}`
}

/** 发布拦截标记 `.git/flagship-stress-pending` 的内容：每行「类别<TAB>任务号<TAB>说明」；已清零返回 undefined。 */
export function stressMarkerContent(g: StressGate): string | undefined {
  if (stressCleared(g)) return undefined
  const lines = [
    ...g.pending.map((t) => `pending\t${t.id}\t${t.stressPending?.commit ? `合并提交 ${t.stressPending.commit.slice(0, 7)}` : '已合并'}：${t.title}`),
    ...g.fixes.map((t) => `fix\t${t.id}\t${t.title}（${(t.stressFix?.failedTests ?? []).join('; ')}）`)
  ]
  return `${lines.join('\n')}\n`
}
