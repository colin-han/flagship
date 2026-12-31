import { setTaskStatus } from '../store/taskStatus'
import { answeredForms, CONFIRM_QUESTION_ID, entryFormKey, formatMinute, isTaskClosed, parentStepOf, parseAnswer, parseDiscussionBody, parseForm, renderFormBlock, subtasksOf, type DiscussionEntry, type FormQuestion } from '@flagship/board-core'
import type { Discussion, Rejection, Task } from '../../shared/types'
import type { GitResult } from '../artifacts/artifactGit'
import { parseNumstat } from '../git/taskChanges'
import { worktreeBranches } from '../git/reviewLanding'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/**
 * 父任务与子任务（docs/requirements/subtasks.md）里由 app 做的两件事：
 * - 派单门槛：派出子任务或验收前，父任务分支必须含主工作分支的最新提交；合不进来的交给接手的 worker；
 * - 尝试性父任务的确认：建话题问用户，只认用户自己提交的表单答案。
 *
 * 两件事都只看看板、话题和 git 的当前状态，不另记进度：重启或漏了事件，下一次检查接着做。
 */

export interface ParentTasksDeps {
  board: BoardStore
  events: EventLog
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  repo: () => { path: string; mainBranch: string }
  requestSync: (parentId: string) => void
  /** 现在同步不了（合并停下了、资源被独占……） */
  syncBlocked: (parentId: string) => boolean
  /** 用户确认合回：合并队列可以处理它了 */
  onConfirmed: () => void
  architect: () => string | undefined
  notifyArchitect: (key: string, text: string) => void
  appActor: string
  now: () => number
  log: (m: string) => void
}

/** 派单要等的原因；skip = 短时间内不会好，worker 先去做别的。 */
export interface DispatchHold {
  reason: string
  skip: boolean
}

/** 确认话题里最多列这么多改动的文件。 */
const MAX_FILES = 40

const DECISION = CONFIRM_QUESTION_ID
const CHOICES = ['land', 'rework', 'abandon'] as const
type Choice = (typeof CHOICES)[number]

const QUESTIONS: FormQuestion[] = [
  { id: DECISION, prompt: '这个父任务怎么处理？', type: 'single', options: ['合回主工作分支', '还要改', '放弃（分支保留）'], allowOther: false },
  { id: 'note', prompt: '补充说明（选「还要改」时写要改什么）', type: 'text', optional: true }
]

const isConfirmForm = (e: DiscussionEntry, appActor: string): boolean => e.author === appActor && (parseForm(e.body)?.some((q) => q.id === DECISION) ?? false)

/** 用户对确认表单的答案；只认 app 发的表单和用户自己的回复。 */
export function confirmDecision(entries: readonly DiscussionEntry[], appActor: string): { choice: Choice; note: string } | undefined {
  const answers = answeredForms(entries)
  for (const [i, e] of entries.entries()) {
    const a = isConfirmForm(e, appActor) ? answers.get(entryFormKey(i)) : undefined
    const choice = CHOICES[a?.[DECISION]?.picked[0] ?? -1]
    if (choice === undefined) continue
    const extra = entries.findLast((x) => x.author === 'user' && parseAnswer(x.body)?.form === entryFormKey(i))
    const added = /\n\n补充：([\s\S]*?)\n\n<!--/.exec(extra?.body ?? '')?.[1]
    return { choice, note: [a?.['note']?.text.trim(), added?.trim()].filter(Boolean).join('\n') }
  }
  return undefined
}

/** 验收人写的最后一条进展。 */
export function verifyNote(t: Pick<Task, 'body' | 'assignee'>): string | undefined {
  if (t.assignee === undefined) return undefined
  const head = `${t.assignee}：`
  return t.body
    .split(/\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · /)
    .slice(1)
    .findLast((x) => x.startsWith(head))
    ?.slice(head.length)
    .trim()
}

const confirmTitle = (t: Pick<Task, 'id' | 'title'>): string => `${t.id}《${t.title}》要不要合回主工作分支？`

export class ParentTasks {
  private running: Promise<void> = Promise.resolve()

  constructor(private readonly d: ParentTasksDeps) {}

  // ---------- 派单门槛 ----------

  /** 现在能不能派出这个任务；普通任务总是可以。 */
  async gate(task: Pick<Task, 'id'>): Promise<DispatchHold | undefined> {
    const t = await this.d.board.getTask(task.id)
    const parentId = t.parentId ?? (t.main ? t.id : undefined)
    if (parentId === undefined) return undefined
    const m = await this.d.board.getTask(parentId)
    const { mainBranch } = this.d.repo()
    const tip = await this.tip(mainBranch)
    if (tip === undefined) return { reason: `主工作分支 ${mainBranch} 不存在`, skip: true }
    if (m.branch !== undefined && (await this.contains(m.branch, tip))) {
      if (m.main?.sync) await this.d.board.editTask(parentId, this.d.appActor, undefined, (x) => void delete x.main?.sync)
      if (t.syncFix) await this.d.board.editTask(t.id, this.d.appActor, undefined, (x) => void delete x.syncFix)
      if (t.main) await this.release(m.branch)
      return undefined
    }
    if (t.syncFix) return undefined
    const holder = t.main ? undefined : subtasksOf(parentId, await this.d.board.listTasks()).find((x) => x.syncFix && !isTaskClosed(x) && x.status !== 'blocked')
    if (holder) return { reason: `等 ${holder.id} 先解决主工作分支与父任务分支的冲突`, skip: true }
    const problem = m.main?.sync
    if (problem?.main === tip && m.branch !== undefined) {
      if (t.main) await this.release(m.branch)
      else await this.d.board.editTask(t.id, this.d.appActor, '主工作分支没能自动同步进父任务分支，由这个子任务先解决', (x) => void (x.syncFix = problem))
      return undefined
    }
    const skip = this.d.syncBlocked(parentId)
    this.d.requestSync(parentId)
    return { reason: `正在把主工作分支同步进父任务 ${parentId} 的分支`, skip }
  }

  private async tip(branch: string): Promise<string | undefined> {
    const r = await this.d.git(this.d.repo().path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }

  private async contains(branch: string, commit: string): Promise<boolean> {
    return (await this.d.git(this.d.repo().path, ['merge-base', '--is-ancestor', commit, `refs/heads/${branch}`])).code === 0
  }

  /** 一个分支只能检出在一处：上一个验收人的 worktree 还停在父任务分支上时，干净就让出来。仓库目录（列表第一项）是用户自己的，不动。 */
  private async release(branch: string): Promise<void> {
    const list = await worktreeBranches({ git: this.d.git, exists: async () => false, now: this.d.now }, this.d.repo().path)
    const dir = list.slice(1).find((w) => w.branch === branch)?.dir
    if (dir === undefined) return
    const st = await this.d.git(dir, ['status', '--porcelain', '--untracked-files=no'])
    if (st.code === 0 && st.stdout.trim() === '') await this.d.git(dir, ['switch', '--quiet', '--detach'])
  }

  // ---------- 用户确认 ----------

  /** 检查所有父任务的确认（幂等，串行）。 */
  check(): Promise<void> {
    const next = this.running.then(() => this.checkAll())
    this.running = next.catch((e: unknown) => this.d.log(`[父任务] 检查确认失败：${e instanceof Error ? e.message : String(e)}`))
    return this.running
  }

  private async checkAll(): Promise<void> {
    const all = await this.d.board.listTasks()
    for (const t of all) {
      if (!t.main) continue
      if (parentStepOf(t, all) === 'confirm') await this.confirm(t)
      else if (t.main.confirm !== undefined) await this.withdraw(t, t.main.confirm)
    }
  }

  /** 不用再确认了（加了子任务、改回普通、取消）：关掉还开着的话题。 */
  private async withdraw(t: Task, id: string): Promise<void> {
    const d = await this.d.board.getDiscussion(id)
    if (d.status !== 'settled' && d.status !== 'closed') await this.d.board.replyDiscussion(id, this.d.appActor, `${t.id} 现在不需要确认了（状态已变），需要时会重新问`, 'closed')
    await this.d.board.editTask(t.id, this.d.appActor, undefined, (x) => void delete x.main?.confirm)
  }

  private async confirm(t: Task): Promise<void> {
    const { board, appActor } = this.d
    const id = t.main?.confirm ?? (await this.ask(t))
    const d = await board.getDiscussion(id)
    const entries = parseDiscussionBody(d.body)?.entries ?? []
    const decision = confirmDecision(entries, appActor)
    if (!decision) return this.askAgain(d, entries)
    const label = QUESTIONS[0]?.options?.[CHOICES.indexOf(decision.choice)] ?? ''
    if (d.status !== 'settled') {
      const topic = d.body.slice(0, d.body.indexOf('\n## 讨论记录')).replace(/\n*^## 结论[ \t]*$[\s\S]*/m, '').trimEnd()
      if (!/^## 结论/m.test(d.body)) await board.updateTopic(id, appActor, { format: 'md', content: `${topic}\n\n## 结论\n\n用户选择：${label}${decision.note ? `\n\n${decision.note}` : ''}` }, '用户已确认，写入结论')
      await board.replyDiscussion(id, appActor, `按你的选择处理：${label}`, 'settled')
    }
    await this.apply(t, id, decision)
  }

  private async apply(t: Task, discussion: string, { choice, note }: { choice: Choice; note: string }): Promise<void> {
    const at = new Date(this.d.now()).toISOString()
    const said = note ? `：${note}` : ''
    let applied = false
    const text = choice === 'land' ? `用户在 ${discussion} 确认合回${said}` : choice === 'rework' ? `用户在 ${discussion} 选择「还要改」${said}` : `用户在 ${discussion} 选择「放弃」${said}；分支保留`
    await this.d.board.editTask(t.id, this.d.appActor, text, (x, all) => {
      if (!x.main || parentStepOf(x, all) !== 'confirm') return false
      delete x.main.confirm
      if (choice === 'land') x.main.confirmed = { at, discussion }
      else if (choice === 'rework') {
        setTaskStatus(x, 'rejected', new Date(at))
        x.lastRejection = { reason: 'other', at, note: text } satisfies Rejection
      } else setTaskStatus(x, 'cancelled', new Date(at))
      applied = true
      return true
    })
    if (!applied) return
    if (choice === 'land') return this.d.onConfirmed()
    if (choice === 'rework') await this.d.events.append({ actor: this.d.appActor, kind: 'merge_result', ref: t.id, text: `合并 ${t.id} 被打回：${text}`, action: { type: 'merge', result: 'rejected' } })
    this.d.notifyArchitect(
      `main-confirm:${t.id}:${discussion}`,
      choice === 'rework'
        ? `${FLAGSHIP_EVENT} ${t.id}《${t.title}》：${text}。小问题由验收的 worker 直接在父任务分支上改；需要另外开发的，用 task_create(parent="${t.id}") 加子任务，完成后会重新验收、重新问用户`
        : `${FLAGSHIP_EVENT} ${t.id}《${t.title}》：${text}。父任务和没完成的子任务已取消`
    )
  }

  /** 建确认话题；建好还没来得及记下就重启的，按标题找回来。 */
  private async ask(t: Task): Promise<string> {
    const { board, events, appActor } = this.d
    const title = confirmTitle(t)
    const open = (await board.listDiscussions()).find((d) => d.createdBy === appActor && d.title === title && d.status !== 'settled' && d.status !== 'closed')
    let id = open?.id
    if (id === undefined) {
      const d = await board.createDiscussion({ title, body: await this.topic(t), needsUser: true, createdBy: appActor, questionEntry: renderFormBlock(QUESTIONS) })
      id = d.id
      await events.append({ actor: appActor, kind: 'question_to_user', ref: id, text: title })
    }
    const architect = this.d.architect()
    if (architect !== undefined) await board.subscribe(id, architect)
    const confirm = id
    await board.editTask(t.id, appActor, `验收通过，等用户在 ${id} 确认是否合回`, (x) => {
      if (!x.main) return false
      x.main.confirm = confirm
      return true
    })
    return id
  }

  /** 话题被别人结束了、或 Architect 答复了用户的追问：把确认题重新贴出来。用户刚说完话时先等 Architect 答复。 */
  private async askAgain(d: Discussion, entries: readonly DiscussionEntry[]): Promise<void> {
    const last = entries.at(-1)
    const asked = entries.findLastIndex((e) => isConfirmForm(e, this.d.appActor))
    const over = d.status === 'settled' || d.status === 'closed'
    if (!over && (last?.author === 'user' || !entries.slice(asked + 1).some((e) => e.author === 'user'))) return
    await this.d.board.replyDiscussion(d.id, this.d.appActor, `还需要你选一下，选之前不会合回。\n\n${renderFormBlock(QUESTIONS)}`, 'needs-user')
  }

  private async topic(t: Task): Promise<string> {
    const { path, mainBranch } = this.d.repo()
    const subs = subtasksOf(t.id, await this.d.board.listTasks()).filter((x) => x.status !== 'cancelled')
    const files = t.branch === undefined ? [] : parseNumstat((await this.d.git(path, ['-c', 'core.quotePath=false', 'diff', '--numstat', '--no-renames', `${mainBranch}...${t.branch}`])).stdout)
    const shown = files.slice(0, MAX_FILES).map((f) => `- \`${f.path}\`${f.added === null ? '' : `（+${f.added} −${f.removed ?? 0}）`}`)
    if (files.length > MAX_FILES) shown.push(`- 另有 ${files.length - MAX_FILES} 个文件`)
    return [
      `${t.id}《${t.title}》是尝试性的父任务，已经验收通过。全部改动还在它自己的分支 \`${t.branch ?? ''}\` 上，你选「合回」之前不会进入主工作分支。`,
      `## 验收结果\n\n${verifyNote(t) ?? '验收人没有写说明'}`,
      `## 整体改动\n\n${subs.map((x) => `- ${x.id} ${x.title}`).join('\n')}\n\n改动 ${files.length} 个文件：\n\n${shown.join('\n')}`,
      `> 截至 ${formatMinute(new Date(this.d.now()))}。选「合回」后主工作分支如果又有新改动，会自动同步并重新检查，不用再确认。`
    ].join('\n\n')
  }
}
