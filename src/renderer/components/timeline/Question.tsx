import { useState } from 'react'
import { questionComments, stripForm, type QuestionComment } from '@flagship/board-core'
import { entryBody, type TimelineEntry } from '@shared/timeline'
import { useStore } from '../../store'
import { Who } from '../../useNames'
import { DiscussionForm } from '../DiscussionForm'
import { DISCUSSION_STATUS_LABEL } from '../labels'
import { Markdown } from '../Markdown'
import { Clamp } from './Clamp'
import { useTimelineView } from './context'

/** 这条消息在讨论里的题目（没有选择题的消息返回 undefined）。 */
export function useQuestion(e: TimelineEntry): { discussionId: string; question: QuestionComment } | undefined {
  const own = e.objects?.find((o) => o.no !== undefined && o.object.startsWith('D-'))
  const body = useStore((s) => (own ? s.discussions.find((d) => d.id === own.object)?.body : undefined))
  if (!own || body === undefined || !e.message) return undefined
  const question = questionComments(body).find((c) => c.index === (own.no as number) - 1)
  return question && { discussionId: own.object, question }
}

const SUMMARY = { replied: '已在后续回复中答复', superseded: '已被新的提问取代' } as const

/** 讨论里带选择题的一条：待回答时直接作答；已回答的收成一行，点开只读回显。 */
export function QuestionBody({ event, discussionId, question }: { event: TimelineEntry; discussionId: string; question: QuestionComment }): React.JSX.Element {
  const { hold } = useTimelineView()
  const [open, setOpen] = useState(false)
  const text = stripForm(entryBody(event))
  const full = !question.answered || open
  const summary = question.resolution === 'answered' ? `✓ 已回答 ${question.questions.length} 题：${question.summary ?? ''}` : question.resolution ? SUMMARY[question.resolution] : ''
  return (
    <>
      {question.answered ? (
        <button
          type="button"
          className="question-summary"
          aria-expanded={open}
          onClick={() => {
            hold()
            setOpen(!open)
          }}
        >
          <span aria-hidden>{open ? '▾' : '▸'}</span> <span data-testid="question-comment-summary">{summary}</span>
        </button>
      ) : null}
      {full ? (
        <>
          {text ? (
            <Clamp>
              <Markdown>{text}</Markdown>
            </Clamp>
          ) : null}
          <DiscussionForm discussionId={discussionId} formKey={question.key} questions={question.questions} answered={question.answers} />
        </>
      ) : null}
    </>
  )
}

/** 提问卡片：标题、提问者、讨论状态；待回答时可「去回答」（打开讨论详情），第一组题目直接在这里作答。 */
export function QuestionCard({ event }: { event: TimelineEntry }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const discussion = useStore((s) => s.discussions.find((d) => d.id === event.ref))
  const status = discussion?.status
  const answered = status !== undefined && status !== 'needs-user'
  // 之后追加的提问是讨论里另外的消息，各自带题目；卡片只管新建讨论时的那组（旧讨论的题目在主题里）
  const first = discussion ? questionComments(discussion.body).find((c) => c.index <= 0) : undefined
  return (
    <div className={`question-card${answered ? ' answered' : ''}`} data-testid="question-card">
      <div className="question-title">{event.text}</div>
      <div className="question-meta">
        <span>提问者：<Who name={event.actor} /></span>
        <span className={`tag tag-${status ?? 'needs-user'}`}>{DISCUSSION_STATUS_LABEL[status ?? 'needs-user']}</span>
        {event.ref && !answered ? (
          <button type="button" className="btn small primary" onClick={() => openDetail(event.ref as string)}>
            去回答
          </button>
        ) : null}
      </div>
      {first && !first.answered && discussion && !answered ? <DiscussionForm discussionId={discussion.id} formKey={first.key} questions={first.questions} /> : null}
    </div>
  )
}
