import { Fragment, useMemo } from 'react'
import type { Discussion, Task } from '@shared/types'
import { conclusionOfMarkdown, linkedDiscussionIds, splitDiscussionBody, tasksLinkedTo } from '@flagship/board-core'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { useWaitOf } from '../useWait'
import { Who, useHumanize } from '../useNames'
import { Markdown } from './Markdown'
import { discussionStatusLabel } from './labels'
import { taskStatusText } from '../mainView'
import { effectiveReleaseBranch } from '@shared/release'

/**
 * 话题 ↔ 任务双向关联与结论区（D-95 A + B，TK-468）：
 * - 话题详情：「关联任务」（任务号、标题、状态、负责人，点击跳转）与结论卡片（正文里的 `## 结论` 段高亮）；
 * - 任务详情：「关联话题」（话题号与状态，点击跳转）。
 */

function RefLink({ id }: { id: string }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  return (
    <a
      href={`#${id}`}
      className="mono"
      data-ref={id}
      onClick={(e) => {
        e.preventDefault()
        openDetail(id)
      }}
    >
      {id}
    </a>
  )
}

/** 话题详情里的关联任务列表；没有关联任务不显示。 */
export function DiscussionLinkedTasks({ d }: { d: Pick<Discussion, 'id'> }): React.JSX.Element | null {
  const tasks = useStore((s) => s.tasks)
  const hasRelease = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)) !== undefined)
  const waitOf = useWaitOf(useNow())
  const linked = useMemo(() => tasksLinkedTo(d.id, tasks), [d.id, tasks])
  if (linked.length === 0) return null
  return (
    <div className="discussion-linked-tasks" data-testid="discussion-linked-tasks">
      <span className="field-label">关联任务</span>
      <ul>
        {linked.map((t: Task) => (
          <li key={t.id} data-testid={`linked-task-${t.id}`}>
            <RefLink id={t.id} /> <span className="linked-title">{t.title}</span>
            <span className="tag tag-neutral">{taskStatusText(t, tasks, hasRelease, waitOf(t))}</span>
            {t.assignee ? (
              <span className="linked-who">
                <Who name={t.assignee} />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 结论卡片：md 正文里的 `## 结论` 段放在话题顶部高亮显示；没有结论段不显示。 */
export function ConclusionCard({ d }: { d: Pick<Discussion, 'body' | 'topicFormat' | 'status'> }): React.JSX.Element | null {
  const humanize = useHumanize()
  // html / text 正文没有「## 结论」段（html 在 iframe 里；text 是源代码原文）：都不显示结论卡（TK-37）
  const conclusion = useMemo(() => (d.topicFormat === 'html' || d.topicFormat === 'text' ? undefined : conclusionOfMarkdown(splitDiscussionBody(d.body)?.question ?? '')), [d.body, d.topicFormat])
  if (!conclusion) return null
  return (
    <div className={`discussion-conclusion${d.status === 'settled' ? ' settled' : ''}`} data-testid="discussion-conclusion">
      <div className="field-label">{d.status === 'settled' ? '✓ 结论' : '结论（草拟，尚未定论）'}</div>
      <Markdown>{humanize(conclusion)}</Markdown>
    </div>
  )
}

/** 任务详情里的关联话题（discussions 字段 + 正在等的话题）；没有不显示。 */
export function TaskLinkedDiscussions({ t }: { t: Pick<Task, 'discussions' | 'blockedOn'> }): React.JSX.Element | null {
  const discussions = useStore((s) => s.discussions)
  const ids = linkedDiscussionIds(t)
  if (ids.length === 0) return null
  return (
    <div className="task-summary-line" data-testid="task-discussions">
      <span className="field-label">💬 关联话题</span>
      {ids.map((id, n) => {
        const d = discussions.find((x) => x.id === id)
        return (
          <Fragment key={id}>
            {n > 0 ? '、' : ''}
            <span data-testid={`linked-discussion-${id}`} title={d?.title}>
              <RefLink id={id} />（{d ? discussionStatusLabel(d) : '不存在'}）
            </span>
          </Fragment>
        )
      })}
    </div>
  )
}
