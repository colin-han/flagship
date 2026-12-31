import { join } from 'node:path'
import type { Task } from '../../shared/types'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import { parseTaskLog } from './zombieTasks'
import { asArray, readDataFile } from '../store/dataFile'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** 通知送达后这么久还没处理，再提醒 Architect 一次（TK-563）。 */
export const REMIND_MS = 15 * 60_000
/** 提醒之后再过这么久还没处理，通知用户一次。 */
export const ESCALATE_MS = 30 * 60_000

/** 一次没处理完的挂起；处理过就从文件里删掉。 */
interface Wait {
  task: string
  /** 谁挂起的（对内的会话名） */
  by: string
  reason: string
  /** app 请核对的原因（D-150）；没有 = 负责人刚挂起 */
  why?: 'satisfied' | 'stale'
  /** 挂起时间，同时用于区分同一任务的不同次挂起 */
  since: number
  delivered?: boolean
  /** 送达（或提醒）后累计的等待时长：不含系统休眠、Architect 忙碌与额度用完 */
  waitedMs: number
  reminded?: boolean
  escalated?: boolean
}

export interface ArchitectWaitDeps {
  /** 投递给 Architect（休眠先唤醒）；注入队列按 key 去重 */
  send: (key: string, text: string) => void
  /** 撤回还没写出的投递 */
  cancel: (key: string) => void
  now?: () => number
}

const noticeKey = (w: Wait): string => `architect-wait:${w.task}:${w.since}`
const remindKey = (w: Wait): string => `architect-wait-remind:${w.task}:${w.since}`

/** 仍是同一次挂起、仍在等；状态变了或原因改了都算有人处理过。 */
const stillWaiting = (w: Wait, t: Task | undefined): t is Task => t?.status === 'blocked' && t.blockedOn?.reason === w.reason

function summary(t: Pick<Task, 'body'>): string {
  const last = parseTaskLog(t.body).at(-1)
  return last ? `${last.actor}：${last.text.slice(0, 200)}` : '（没有进展记录）'
}

function noticeMessage(w: Wait, t: Task): string {
  if (w.why) {
    const head = w.why === 'satisfied' ? `其他等待条件都满足了，还剩 app 判断不了的一件：${w.reason}。不会自动开工` : `只写了要等的事，超过 3 天没有变化：${w.reason}`
    return `${FLAGSHIP_EVENT} ${t.id}《${t.title}》请你核对：${head}。最新进展——${summary(t)}。已经可以做就 task_update status="todo" 解除，还要等就保持或改挂起条件。`
  }
  return (
    `${FLAGSHIP_EVENT} ${t.id}《${t.title}》被负责人 ${w.by} 挂起，需要你处理（这类挂起不会自动解除）。原因：${w.reason}。最新进展——${summary(t)}。` +
    `请 task_get 后处理：解除挂起（task_update status="todo"）、改挂起条件，或追加进展说明在等什么；处理过一次就不再提醒。`
  )
}

function remindMessage(w: Wait, t: Task): string {
  return `${FLAGSHIP_EVENT} 提醒：${t.id}《${t.title}》挂起等你处理，通知送达已 ${REMIND_MS / 60_000} 分钟还没有更新。原因：${w.reason}。请处理或用 task_update 追加进展说明。`
}

/**
 * 负责人带自由文本原因挂起的任务（TK-563）：app 通知 Architect，处理之前项目不休眠，超时提醒。
 * 状态落在 `<项目数据目录>/architect-waits.json`，重启后继续跟踪。
 */
export class ArchitectWaits {
  private readonly file: string
  private readonly lock: string
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    projectDir: string,
    private readonly deps: ArchitectWaitDeps
  ) {
    this.file = join(projectDir, 'architect-waits.json')
    this.lock = join(projectDir, 'architect-waits.lock')
  }

  private async read(): Promise<Wait[]> {
    const v = (await readDataFile(this.file, asArray)) ?? []
    return v.filter(
      (w): w is Wait => {
        const x = w as Partial<Wait> | null
        return typeof x === 'object' && x !== null && typeof x.task === 'string' && typeof x.by === 'string' && typeof x.reason === 'string' && typeof x.since === 'number' && typeof x.waitedMs === 'number'
      }
    )
  }

  /** 串行修改；fn 返回的列表写回。 */
  private mutate(fn: (list: Wait[]) => Wait[]): Promise<void> {
    const run = this.chain.then(() =>
      withLock(this.lock, async () => {
        const before = await this.read()
        const json = JSON.stringify(before)
        const next = fn(before)
        if (JSON.stringify(next) !== json) await writeFileAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`)
      })
    )
    this.chain = run.catch(() => undefined)
    return run
  }

  private drop(w: Wait): void {
    this.deps.cancel(noticeKey(w))
    this.deps.cancel(remindKey(w))
  }

  /** 负责人刚把任务挂起（带原因）：记下来并立即通知。 */
  async raise(t: Task, by: string): Promise<void> {
    const reason = t.blockedOn?.reason
    if (!reason) return
    const w: Wait = { task: t.id, by, reason, since: (this.deps.now ?? Date.now)(), waitedMs: 0 }
    await this.mutate((list) => [...list.filter((x) => x.task !== t.id), w])
    this.deps.send(noticeKey(w), noticeMessage(w, t))
  }

  /** app 请 Architect 核对挂起原因（D-150）；之后的提醒与不休眠和上面一样。 */
  async review(t: Task, why: 'satisfied' | 'stale'): Promise<void> {
    const reason = t.blockedOn?.reason
    if (!reason) return
    const w: Wait = { task: t.id, by: 'flagship', reason, why, since: (this.deps.now ?? Date.now)(), waitedMs: 0 }
    await this.mutate((list) => [...list.filter((x) => x.task !== t.id), w])
    this.deps.send(noticeKey(w), noticeMessage(w, t))
  }

  /** 这个任务已经通知过 Architect、还在提醒流程里：不要再发一条 */
  async open(taskId: string): Promise<boolean> {
    await this.chain
    return (await this.read()).some((w) => w.task === taskId && !w.escalated)
  }

  /** Architect 更新过任务，或任务已不再挂起。 */
  async handled(taskId: string): Promise<void> {
    await this.mutate((list) =>
      list.filter((w) => {
        if (w.task !== taskId) return true
        this.drop(w)
        return false
      })
    )
  }

  /** 某条注入已写给会话；只关心首次通知的送达。 */
  async delivered(key: string): Promise<void> {
    if (!key.startsWith('architect-wait:')) return
    await this.mutate((list) => list.map((w) => (noticeKey(w) === key ? { ...w, delivered: true } : w)))
  }

  /** 还在等 Architect 处理的任务号。 */
  async pendingIds(tasks: readonly Task[]): Promise<string[]> {
    await this.chain
    const byId = new Map(tasks.map((t) => [t.id, t]))
    return (await this.read()).filter((w) => stillWaiting(w, byId.get(w.task))).map((w) => w.task)
  }

  /**
   * 定期检查：清掉已处理的、补投没送达的、按累计等待时长提醒。
   * @param elapsedMs 距上次检查应计入的时长（忙碌 / 休眠 / 额度用完时传 0）
   * @returns 这次需要通知用户的任务
   */
  async advance(tasks: readonly Task[], elapsedMs: number): Promise<{ escalate: Array<{ task: string; title: string; reason: string }> }> {
    const byId = new Map(tasks.map((t) => [t.id, t]))
    const sends: Array<[string, string]> = []
    const escalate: Array<{ task: string; title: string; reason: string }> = []
    await this.mutate((list) =>
      list.flatMap((w) => {
        const t = byId.get(w.task)
        if (!stillWaiting(w, t)) {
          this.drop(w)
          return []
        }
        if (!w.delivered) {
          sends.push([noticeKey(w), noticeMessage(w, t)])
          return [w]
        }
        if (w.escalated) return [w]
        const waitedMs = w.waitedMs + elapsedMs
        if (!w.reminded && waitedMs >= REMIND_MS) {
          sends.push([remindKey(w), remindMessage(w, t)])
          return [{ ...w, waitedMs: 0, reminded: true }]
        }
        if (w.reminded && waitedMs >= ESCALATE_MS) {
          escalate.push({ task: w.task, title: t.title, reason: w.reason })
          return [{ ...w, waitedMs, escalated: true }]
        }
        return [{ ...w, waitedMs }]
      })
    )
    for (const [key, text] of sends) this.deps.send(key, text)
    return { escalate }
  }
}
