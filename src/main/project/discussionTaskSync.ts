import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Discussion, Task } from '../../shared/types'
import { conclusionOfHtml, isOpenTask, markdownConclusion, replySyncNote, settledSyncNote, tasksLinkedTo } from '@flagship/board-core'

/**
 * 讨论 → 任务的自动同步（D-95 A + B，TK-468）：
 * - 用户在讨论里回复（含表单作答）：关联的未收尾任务各追加一条「用户在 D-n 回复：…」；
 * - 讨论定论（进入 settled）：追加「D-n 已定论，结论：…」。
 * 有负责人的任务由 app 通知负责人（休眠先唤醒，忙碌时排队）；review 中的任务另外提醒 reviewer 合并前核对。
 * 取代 architect 手工抄写用户补充（TK-154 的教训）。
 */
export interface DiscussionTaskSyncDeps {
  board: {
    listTasks(): Promise<Task[]>
    updateTask(id: string, actor: string, patch: { note: string }): Promise<Task>
  }
  /** 写进展记录用的 actor（app 事件 actor） */
  appActor: string
  /** reviewer 的会话名（没有 reviewer 返回 undefined） */
  reviewer: () => string | undefined
  /** 唤醒休眠会话（醒着时无事发生） */
  wake: (session: string) => void
  /** 投递一条 app 事件：忙碌时排队到空闲再写，同 key 排队中不重复 */
  enqueue: (session: string, key: string, text: string) => void
  log: (msg: string) => void
}

/**
 * 讨论当前主题里的结论段：md 取 `## 结论` 段；html 读主文件取 `<h2>结论</h2>` 之后的文字。没有或为空返回 undefined。
 * text 主题（本机看板 D-7 / TK-36）没有结论段（主题是文件原文，定论不要求 `## 结论`）：恒为 undefined，定论那条回复就是结论（见 textConclusion）。
 */
export async function discussionConclusion(
  board: { topicInfo(id: string): Promise<{ dir: string; main: string } | undefined> },
  d: Pick<Discussion, 'id' | 'body' | 'topicFormat'>
): Promise<string | undefined> {
  if (d.topicFormat === 'text') return undefined
  if (d.topicFormat !== 'html') return markdownConclusion(d)
  const info = await board.topicInfo(d.id)
  if (!info) return undefined
  const html = await readFile(join(info.dir, info.main), 'utf8').catch(() => '')
  return conclusionOfHtml(html)
}

export type SyncKind = 'reply' | 'settled'

/** text 主题的讨论定论（本机看板 D-7）：主题里没有结论段，结论就是定论那条回复；只改状态定论（没有回复）时为 undefined。 */
export function textConclusion(d: Pick<Discussion, 'topicFormat'>, reply: string): string | undefined {
  if (d.topicFormat !== 'text') return undefined
  const text = reply.trim()
  return text === '' ? undefined : `定论回复：${text}`
}

let counter = 0
const nextKey = (kind: SyncKind, discussionId: string, taskId: string): string => `discussion-sync:${kind}:${discussionId}:${taskId}:${++counter}`

const what = (kind: SyncKind, d: Pick<Discussion, 'id' | 'title'>): string => (kind === 'reply' ? `用户在 ${d.id}《${d.title}》有新回复` : `${d.id}《${d.title}》已定论`)

/** 给负责人的通知。 */
export const assigneeSyncMessage = (kind: SyncKind, d: Pick<Discussion, 'id' | 'title'>, taskId: string): string =>
  `[flagship-event] ${what(kind, d)}，已记入你负责的 ${taskId} 的进展记录。请 task_get(${taskId}) 读最新进展，以用户原话为准核对实现（需要时 discussion_get(${d.id})）。`

/** 给 reviewer 的提醒（任务在 review 中）。 */
export const reviewerSyncMessage = (kind: SyncKind, d: Pick<Discussion, 'id' | 'title'>, taskId: string): string =>
  `[flagship-event] ${taskId} 正在 review：关联的${what(kind, d)}（已记入进展记录）。合并前请核对实现是否符合，明确违背时打回。`

export class DiscussionTaskSync {
  constructor(private readonly deps: DiscussionTaskSyncDeps) {}

  /** 用户回复了讨论（body 是回复原文；表单作答为组装好的逐题答案）。返回同步到的任务号。 */
  onUserReply(d: Pick<Discussion, 'id' | 'title'>, body: string): Promise<string[]> {
    return this.sync('reply', d, replySyncNote(d, body))
  }

  /** 讨论进入 settled：conclusion 为主题里的结论段（没有则 undefined）。返回同步到的任务号。 */
  onSettled(d: Pick<Discussion, 'id' | 'title' | 'topicFormat'>, conclusion: string | undefined): Promise<string[]> {
    const note = conclusion ? settledSyncNote(d, conclusion) : d.topicFormat === 'text' ? `${d.id} 已定论（文本主题不带「结论」段，详见讨论记录）` : settledSyncNote(d, undefined)
    return this.sync('settled', d, note)
  }

  private async sync(kind: SyncKind, d: Pick<Discussion, 'id' | 'title'>, note: string): Promise<string[]> {
    const targets = tasksLinkedTo(d.id, await this.deps.board.listTasks()).filter((t) => isOpenTask(t.status))
    const done: string[] = []
    for (const t of targets) {
      try {
        await this.deps.board.updateTask(t.id, this.deps.appActor, { note })
      } catch (e) {
        this.deps.log(`[讨论同步] ${d.id} → ${t.id} 写进展记录失败：${e instanceof Error ? e.message : String(e)}`)
        continue
      }
      done.push(t.id)
      if (t.assignee) this.notify(t.assignee, nextKey(kind, d.id, t.id), assigneeSyncMessage(kind, d, t.id))
      const reviewer = t.status === 'review' ? this.deps.reviewer() : undefined
      if (reviewer && reviewer !== t.assignee) this.notify(reviewer, nextKey(kind, d.id, `${t.id}-review`), reviewerSyncMessage(kind, d, t.id))
    }
    if (done.length > 0) this.deps.log(`[讨论同步] ${d.id}（${kind === 'reply' ? '用户回复' : '定论'}）→ ${done.join('、')}`)
    return done
  }

  private notify(session: string, key: string, text: string): void {
    this.deps.wake(session)
    this.deps.enqueue(session, key, text)
  }
}
