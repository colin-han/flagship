import type { Task } from '../../shared/types'
import { parseTaskLog } from './zombieTasks'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** 执行中任务的负责人闲置 / 休眠达到这么久，催办一次（TK-308）。 */
export const IDLE_NUDGE_MS = 15 * 60_000
/** 催办之后仍无变化，再过这么久通知 Architect（同一轮停摆只升级一次）。 */
export const IDLE_ESCALATE_MS = 30 * 60_000

/** 催办：注入给负责人，告诉它名下任务在空转，该怎么处理。 */
export function nudgeMessage(t: Pick<Task, 'id'>, minutes: number): string {
  return (
    `${FLAGSHIP_EVENT} 你名下 ${t.id}（执行中）已闲置 ${minutes} 分钟。请继续推进；` +
    `如果在等前置任务或待拍板的话题，用 task_update(id="${t.id}", status="blocked", waitFor=…)；` +
    `如果在等某个时间，用 task_update(id="${t.id}", status="todo", notBefore=…)；` +
    `如果做不下去，用 task_escalate 或联系 Architect。不要在任务仍为执行中时结束本轮等待。`
  )
}

/** 升级：通知 Architect，附任务号、负责人与最后一条进展摘要。 */
export function escalateMessage(t: Pick<Task, 'id' | 'title' | 'body' | 'status'>, owner: string, idleMinutes: number): string {
  const last = parseTaskLog(t.body).at(-1)
  const summary = last ? `${last.actor}：${last.text.slice(0, 120)}` : '（没有进展记录）'
  return (
    `${FLAGSHIP_EVENT} ${t.id}《${t.title}》（${t.status === 'rejected' ? '被打回' : '执行中'}）停摆：负责人 ${owner} 闲置已超过 ${idleMinutes} 分钟，` +
    `催办后仍没有进展。最后一条进展记录——${summary}。请判断：是在等某个外部条件（改为 blocked + waitFor / 释放为 todo + notBefore）、需要换人，还是需要你介入。`
  )
}
