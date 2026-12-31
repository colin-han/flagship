import type { Task } from '../../shared/types'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** 任务"最近 N 小时没有活动"才算静默；默认 3 小时（TK-146）。 */
export const ZOMBIE_QUIET_MS = 3 * 60 * 60_000
/** 同一个疑似僵尸任务的提示间隔：6 小时内只通知一次。 */
export const ZOMBIE_NOTIFY_INTERVAL_MS = 6 * 60 * 60_000
/** "同时进行多个任务"的 error 事件节流：同一组任务 6 小时内只记一次。 */
export const MULTI_REPORT_INTERVAL_MS = 6 * 60 * 60_000

export interface TaskLogEntry {
  /** 本地时间（毫秒） */
  at: number
  actor: string
  text: string
}

/** 进展记录行：`- 2026-11-18 17:44 · flagship-worker-1：接受任务并开始执行`（本地时间，分钟精度）。 */
const LOG_LINE = /^- (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) · ([^：\n]+)：(.*)$/

export function parseTaskLog(body: string): TaskLogEntry[] {
  const out: TaskLogEntry[] = []
  for (const line of body.split('\n')) {
    const m = LOG_LINE.exec(line)
    if (!m) continue
    const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime()
    if (Number.isFinite(at)) out.push({ at, actor: m[6].trim(), text: m[7] })
  }
  return out
}

export interface ZombieSuspect {
  task: Task
  /** 最近一次活动的时间（毫秒）；从未有过为 undefined */
  lastActivityAt: number | undefined
  /** 证据：给 task-manager 看的说明 */
  evidence: string
}

const fmt = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 找出疑似"僵尸"的执行中任务（TK-146）：某负责人名下有多个 in_progress 任务，其中有任务
 * "最近 quietMs 内既没有负责人自己的进展记录，也没有任务分支的新提交"，
 * 且负责人会话当前是 busy / idle（在做别的任务或空闲，不是离线）。
 * 活动只认负责人自己的记录：watchdog、task-manager、Architect 写的备注不算（否则告警本身会让任务显得"活跃"）。
 */
export function findZombieSuspects(opts: {
  tasks: readonly Task[]
  now: number
  quietMs?: number
  /** 会话名 → 状态 */
  sessionStatus: (name: string) => string | undefined
  /** 任务分支上、主工作分支没有的最新提交时间（毫秒）；没有自己的提交返回 undefined */
  branchCommitAt: (task: Task) => number | undefined
}): ZombieSuspect[] {
  const quiet = opts.quietMs ?? ZOMBIE_QUIET_MS
  const byOwner = new Map<string, Task[]>()
  for (const t of opts.tasks) if (t.status === 'in_progress' && t.assignee) byOwner.set(t.assignee, [...(byOwner.get(t.assignee) ?? []), t])
  const out: ZombieSuspect[] = []
  for (const [owner, list] of byOwner) {
    if (list.length < 2) continue
    const st = opts.sessionStatus(owner)
    if (st !== 'busy' && st !== 'idle') continue
    for (const task of list) {
      const own = parseTaskLog(task.body).filter((e) => e.actor === owner)
      const lastNote = own.reduce<number | undefined>((m, e) => (m === undefined || e.at > m ? e.at : m), undefined)
      const lastCommit = opts.branchCommitAt(task)
      const last = lastNote === undefined ? lastCommit : lastCommit === undefined ? lastNote : Math.max(lastNote, lastCommit)
      if (last !== undefined && opts.now - last < quiet) continue
      const hours = Math.floor(quiet / 3_600_000)
      out.push({
        task,
        lastActivityAt: last,
        evidence:
          `${task.id} 在 ${owner} 名下处于 in_progress，但最近 ${hours} 小时内没有 ${owner} 的进展记录，任务分支也没有新提交` +
          `（最近一次进展记录：${lastNote === undefined ? '无' : fmt(lastNote)}；分支最近提交：${lastCommit === undefined ? '无' : fmt(lastCommit)}）；` +
          `${owner} 当前${st === 'busy' ? '在做别的任务' : '空闲'}，名下还有 ${list.length - 1} 个进行中的任务`
      })
    }
  }
  return out
}

export const zombieMessage = (s: ZombieSuspect): string =>
  `${FLAGSHIP_EVENT} 疑似僵尸任务 ${s.task.id}：${s.evidence}。` +
  `如果它其实已暂停：请按暂停流程释放——task_update(id="${s.task.id}", status="todo", note="<原因>", notBefore="<恢复时间>")（保留分支、清空负责人，禁止"暂停但保持 in_progress"）；` +
  `如果仍在执行：请在任务上追加一条进展记录说明。watchdog 不会自动改状态。`
