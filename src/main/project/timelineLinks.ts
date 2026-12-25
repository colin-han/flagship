import type { FlagshipEvent } from '../../shared/types'
import type { NewItem, TimelineDb } from '../store/timeline/timelineDb'
import { inputSeqOfKey } from './directInput'

/**
 * 把「会话这一轮在处理哪条消息」接到新写入的记录上（docs/requirements/unified-timeline.md §3）：
 * 送达时记下每个会话收到了什么；会话随后建对象、答复用户时，据此补上触发者和答复关系。
 * 明确给了 inputSeq 的不改。
 */
export interface TimelineLinksDeps {
  timeline: () => TimelineDb | undefined
  /** 先把会话记录里新的 agent 消息读进来，触发者可能就是其中一条 */
  collect: () => Promise<void>
  sessions: () => ReadonlySet<string>
  now: () => number
  /** 用户消息多了一条送达记录：推给界面 */
  updated?: (e: FlagshipEvent) => void
  log: (msg: string) => void
}

const CREATES: ReadonlySet<string> = new Set(['discussion_created', 'task_created', 'scheduler_created', 'monitor_created', 'scheduler_run'])
const TELLS_USER: ReadonlySet<string> = new Set(['message_to_user', 'post_to_user'])
const FORWARDED = /^\[input #(\d+)\]/

/** 注入 key 里的对象编号，如 `assigned:TK-3`、`discussion-reply:D-2:1`。 */
const refOfKey = (key: string): string | undefined => /(?:^|:)((?:D|TK|S|M|P)-\d+)(?=:|$)/.exec(key)?.[1]

/** 转交用户输入的通知 `handoff:<seq>:…`：收到的就是那条输入。 */
const seqOfKey = (key: string): number | undefined => inputSeqOfKey(key) ?? (/^handoff:\d+:/.test(key) ? Number(key.split(':')[1]) : undefined)

/**
 * 会话在 at 这一刻处理的那条。这一轮收到了不止一条就分不清，留空，不猜；
 * triage 转发来的用户消息就是那条用户消息。
 */
export function triggerOf(db: TimelineDb, session: string, at: string): number | undefined {
  const real = new Set(
    db.candidatesOf(session, at).map((seq) => {
      const e = seq === undefined ? undefined : db.brief(seq)
      const forwarded = e?.kind === 'agent_message' ? FORWARDED.exec(e.body)?.[1] : undefined
      return forwarded !== undefined && db.hasEntry(Number(forwarded)) ? Number(forwarded) : seq
    })
  )
  return real.size === 1 ? [...real][0] : undefined
}

export class TimelineLinks {
  constructor(private readonly d: TimelineLinksDeps) {}

  private at(): string {
    return new Date(this.d.now()).toISOString()
  }

  queued(session: string, key: string): void {
    this.record(session, key, 'queued')
  }

  /** 返回是否已记下（没有启用数据库、或写入失败时为 false）。 */
  delivered(session: string, key: string, note?: string): boolean {
    return this.record(session, key, 'delivered', note)
  }

  private record(session: string, key: string, state: 'queued' | 'delivered', note?: string): boolean {
    try {
      const db = this.d.timeline()
      if (!db) return false
      const at = this.at()
      const input = seqOfKey(key)
      const save = (seq: number): void => {
        const e = db.recordDelivery({ seq, session, state, at, ...(note !== undefined ? { note } : {}) })
        if (e) this.d.updated?.(e)
      }
      if (input !== undefined) save(input)
      else if (state === 'delivered') {
        // app 通知：算作与该对象有关的最近一条；对不上的只记「换了一件事」
        const ref = refOfKey(key)
        const seq = ref === undefined ? undefined : db.latestAbout(ref)
        if (seq === undefined) db.noteOtherTurn(session, at)
        else save(seq)
      }
      return true
    } catch (e) {
      this.d.log(`[送达记录] ${session} ${key} 写入失败：${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  /** 会话做完一轮、闲下来时调用：之后送达的算新的一轮。 */
  idle(session: string): void {
    try {
      this.d.timeline()?.noteIdle(session, this.at())
    } catch (e) {
      this.d.log(`[送达记录] ${session} 闲置时间写入失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 提交前调用。失败只记日志，不影响写入。 */
  async enrich(items: readonly NewItem[]): Promise<readonly NewItem[]> {
    try {
      const names = this.d.sessions()
      const actorOf = (it: NewItem): string | undefined => it.by ?? it.event?.actor
      const wanted = (it: NewItem): boolean => {
        const e = it.event
        const actor = actorOf(it)
        if (!e || actor === undefined || !names.has(actor) || e.inputSeq !== undefined || it.cause !== undefined || it.replyTo !== undefined) return false
        return CREATES.has(e.kind) || TELLS_USER.has(e.kind) || (it.record !== undefined && it.record.replyToNo === undefined)
      }
      if (!this.d.timeline() || !items.some(wanted)) return items
      await this.d.collect()
      const db = this.d.timeline()
      if (!db) return items
      return items.map((it) => {
        const trigger = wanted(it) ? triggerOf(db, actorOf(it) as string, this.at()) : undefined
        if (trigger === undefined) return it
        const kind = it.event?.kind ?? ''
        const from = db.brief(trigger)
        const fromUser = from?.type === 'message' && from.author === 'user'
        // 在讨论或任务里说的，只有触发它的消息也属于这里时才算答复；否则只记由谁触发
        const answers = fromUser && !CREATES.has(kind) && (TELLS_USER.has(kind) || db.objectsOf(trigger).some((o) => o.object === it.record?.object))
        return answers ? { ...it, replyTo: trigger, guessed: true } : { ...it, cause: trigger }
      })
    } catch (e) {
      this.d.log(`[来源追溯] 没能确定触发者：${e instanceof Error ? e.message : String(e)}`)
      return items
    }
  }
}
