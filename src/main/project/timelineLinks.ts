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
  log: (msg: string) => void
}

const CREATES: ReadonlySet<string> = new Set(['discussion_created', 'task_created', 'scheduler_created', 'monitor_created', 'scheduler_run'])
const TELLS_USER: ReadonlySet<string> = new Set(['message_to_user', 'post_to_user'])
const FORWARDED = /^\[input #(\d+)\]/

/** 注入 key 里的对象编号，如 `assigned:TK-3`、`discussion-reply:D-2:1`。 */
const refOfKey = (key: string): string | undefined => /(?:^|:)((?:D|TK|S|M|P)-\d+)(?=:|$)/.exec(key)?.[1]

export class TimelineLinks {
  constructor(private readonly d: TimelineLinksDeps) {}

  private at(): string {
    return new Date(this.d.now()).toISOString()
  }

  queued(session: string, key: string): void {
    this.record(session, key, 'queued')
  }

  delivered(session: string, key: string): void {
    this.record(session, key, 'delivered')
  }

  private record(session: string, key: string, state: 'queued' | 'delivered'): void {
    try {
      const db = this.d.timeline()
      if (!db) return
      const at = this.at()
      const input = inputSeqOfKey(key)
      if (input !== undefined) return db.recordDelivery({ seq: input, session, state, at })
      if (state === 'queued') return
      // app 通知：算作与该对象有关的最近一条；对不上的只记「换了一件事」
      const ref = refOfKey(key)
      const seq = ref === undefined ? undefined : db.latestAbout(ref)
      if (seq === undefined) db.noteOtherTurn(session, at)
      else db.recordDelivery({ seq, session, state, at })
    } catch (e) {
      this.d.log(`[送达记录] ${session} ${key} 写入失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 会话此刻在处理的那条；triage 转发来的用户消息就是那条用户消息。 */
  private triggerOf(db: TimelineDb, session: string): number | undefined {
    const seq = db.triggerOf(session, this.at())
    const e = seq === undefined ? undefined : db.brief(seq)
    const forwarded = e?.kind === 'agent_message' ? FORWARDED.exec(e.body)?.[1] : undefined
    return forwarded !== undefined && db.hasEntry(Number(forwarded)) ? Number(forwarded) : seq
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
        const trigger = wanted(it) ? this.triggerOf(db, actorOf(it) as string) : undefined
        if (trigger === undefined) return it
        const kind = it.event?.kind ?? ''
        const from = db.brief(trigger)
        const fromUser = from?.type === 'message' && from.author === 'user'
        // 在讨论或任务里说的，只有触发它的消息也属于这里时才算答复；否则只记由谁触发
        const answers = fromUser && !CREATES.has(kind) && (TELLS_USER.has(kind) || db.objectsOf(trigger).some((o) => o.object === it.record?.object))
        return answers ? { ...it, replyTo: trigger } : { ...it, cause: trigger }
      })
    } catch (e) {
      this.d.log(`[来源追溯] 没能确定触发者：${e instanceof Error ? e.message : String(e)}`)
      return items
    }
  }
}
