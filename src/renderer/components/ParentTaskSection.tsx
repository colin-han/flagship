import { useMemo, useState } from 'react'
import { PARENT_STEP_LABEL, parentStepOf, parseDiscussionBody, questionComments, subtaskProgress } from '@flagship/board-core'
import type { Task } from '@shared/types'
import { effectiveReleaseBranch } from '@shared/release'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { useWaitOf } from '../useWait'
import { childrenOf, taskStatusText } from '../mainView'
import { errMsg } from '../newProjectLogic'
import { useHumanize } from '../useNames'
import { DiscussionForm } from './DiscussionForm'
import { Markdown } from './Markdown'

/** 打开另一个任务 / 话题的链接。 */
function RefLink({ id, children }: { id: string; children?: React.ReactNode }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  return (
    <a
      href={`#${id}`}
      data-ref={id}
      onClick={(e) => {
        e.preventDefault()
        openDetail(id)
      }}
    >
      <span className="mono">{id}</span>
      {children}
    </a>
  )
}

/** 子任务详情顶部：跳回父任务。 */
export function ParentTaskLine({ t }: { t: Task }): React.JSX.Element | null {
  const parent = useStore((s) => (t.parentId === undefined ? undefined : s.tasks.find((x) => x.id === t.parentId)))
  if (t.parentId === undefined) return null
  return (
    <div className="task-summary-line" data-testid="task-parent">
      <span className="field-label">父任务</span>
      <RefLink id={t.parentId}> {parent?.title}</RefLink>
      {parent?.status === 'cancelled' ? <span className="hint">（已取消，改动没有进主工作分支）</span> : null}
    </div>
  )
}

/** 父任务详情顶部：步骤、完成数、尝试性开关。 */
export function ParentTaskStatusLine({ t }: { t: Task }): React.JSX.Element | null {
  const tasks = useStore((s) => s.tasks)
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [error, setError] = useState<string | null>(null)
  const step = parentStepOf(t, tasks)
  if (!t.main || step === undefined) return null
  const { finished, total } = subtaskProgress(t.id, tasks)
  const fixed = step === 'merged' || step === 'cancelled' || step === 'landing'
  return (
    <div className="task-summary-line" data-testid="task-parent-summary">
      <span className="field-label">父任务</span>
      <span data-testid="task-parent-step">
        {total === 0 ? '还没有子任务' : `${PARENT_STEP_LABEL[step]} · 子任务 ${finished}/${total}`}
      </span>
      <label className="task-parent-tentative" title="尝试性的父任务验收通过后，要你确认才合回主工作分支">
        <input
          type="checkbox"
          data-testid="task-parent-tentative"
          checked={t.main.tentative}
          disabled={fixed}
          onChange={(e) => {
            setError(null)
            window.flagship
              .updateTaskDispatch(t.id, { tentative: e.target.checked })
              .then(() => refreshBoard())
              .catch((err: unknown) => setError(`修改尝试性标记失败：${errMsg(err)}`))
          }}
        />
        尝试性（合回前要我确认）
      </label>
      {error ? <span className="field-error">{error}</span> : null}
    </div>
  )
}

/** 父任务详情：子任务清单。 */
export function SubtaskList({ t }: { t: Task }): React.JSX.Element | null {
  const tasks = useStore((s) => s.tasks)
  const hasRelease = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)) !== undefined)
  const waitOf = useWaitOf(useNow())
  const children = childrenOf(t.id, tasks)
  if (children.length === 0) return null
  return (
    <div className="subtask-list" data-testid="subtask-list">
      <div className="field-label">子任务</div>
      <ul>
        {children.map((c) => (
          <li key={c.id} data-testid={`subtask-${c.id}`}>
            <RefLink id={c.id}> {c.title}</RefLink>
            <span className="tag tag-neutral">{taskStatusText(c, tasks, hasRelease, waitOf(c))}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 尝试性父任务等确认时：验收结果、整体改动和三个选择（与确认话题里是同一张表单）。 */
export function ParentConfirmCard({ t }: { t: Task }): React.JSX.Element | null {
  const tasks = useStore((s) => s.tasks)
  const discussion = useStore((s) => (t.main?.confirm === undefined ? undefined : s.discussions.find((d) => d.id === t.main?.confirm)))
  const humanize = useHumanize()
  const parsed = useMemo(() => (discussion ? { topic: parseDiscussionBody(discussion.body)?.topic, form: questionComments(discussion.body).find((c) => !c.answered) } : undefined), [discussion])
  if (parentStepOf(t, tasks) !== 'confirm' || !discussion || !parsed) return null
  return (
    <div className="main-confirm" data-testid="main-confirm">
      <div className="main-confirm-head">
        <span className="tag tag-needs-user">等你确认</span>
        <span>
          确认话题 <RefLink id={discussion.id} />
        </span>
      </div>
      {parsed.topic ? <Markdown>{humanize(parsed.topic)}</Markdown> : null}
      {parsed.form ? <DiscussionForm discussionId={discussion.id} formKey={parsed.form.key} questions={parsed.form.questions} /> : <div className="hint">已提交选择，正在处理…</div>}
    </div>
  )
}
