import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { Who } from '../useNames'
import { answeredForms, parseDiscussionBody, parseForm, QUESTION_FORM_KEY, shortTime, stripForm } from '@flagship/board-core'
import type { TopicSource } from '@shared/discussionRepo'
import { topicChanges } from '../topicDiff'
import { useTopicVersions } from '../useTopicVersions'
import { MarkedMarkdown } from './MarkedMarkdown'
import { OldVersionBanner, TopicBaselineSelect, TopicCompare, TopicVersionBody, TopicVersionCopy } from './TopicVersionViews'
import { DiscussionForm } from './DiscussionForm'
import { Markdown } from './Markdown'
import { useStore } from '../store'
import { discussionTopicItems } from '../boardMenu'
import { quoteInto } from '../quoteInto'
import { MenuZone } from './BoardMenu'

/** 「查看改动」：对比基准设为 before 那一版，滚到第一处改动 */
export interface TopicHandle {
  openRevision(before: number): void
}

interface Props {
  id: string
  body: string
  questionVersion?: number
  /** html 主题（D-73）：主题由 topicSlot / 钉在顶部的组件渲染，这里不再画「主题」卡片 */
  htmlTopic?: boolean
  /** 讨论记录之前插入的内容（流式 html 主题块与历史面板） */
  topicSlot?: React.ReactNode
  /** 主题与讨论记录之间的内容（审查讨论的改动区） */
  afterTopic?: React.ReactNode
  /** 当前主题版本的来源（D-74，绑定仓库文件的讨论）：版本列表里标出来自仓库提交 / 草稿 / 已入库 */
  topicSource?: TopicSource
  /** html / 文本主题下点「查看改动」：主题不在本组件里渲染，由详情面板处理 */
  onShowChange?(baseline: number): void
}

/** 讨论的主题：正文、版本与改动对比，以及主题里的选择题。讨论记录见 timeline/DetailTimeline。 */
export const DiscussionTopic = forwardRef<TopicHandle, Props>(function DiscussionTopic({
  id,
  body,
  questionVersion = 1,
  htmlTopic,
  topicSlot,
  afterTopic,
  topicSource,
  onShowChange
}, ref) {
  const parsed = parseDiscussionBody(body)
  // 主题的版本、对比基准（TK-131 / TK-297 / TK-570）
  const d = useStore((st) => st.discussions.find((x) => x.id === id))
  const topic = useTopicVersions(id, questionVersion, 'md', parsed?.question ?? '', topicSource)
  const [jump, setJump] = useState(0)
  const questionRef = useRef<HTMLElement>(null)
  const shownOf = (question: string): string => stripForm(question) || '（无问题陈述）'
  const shown = shownOf(parsed?.question ?? '')
  const before = topic.baseline !== null && topic.formatOf(topic.baseline) === 'md' ? topic.history.find((h) => h.version === topic.baseline)?.question : undefined
  const changes = useMemo(() => (htmlTopic || before === undefined ? undefined : topicChanges(shownOf(before), shown)), [htmlTopic, before, shown])
  const latest = topic.revisions.at(-1)
  /** 讨论记录里的「查看改动」：基准设为那次修改之前的版本，滚到第一处标记 */
  const openRevision = (before: number): void => {
    topic.setBaseline(before)
    topic.setViewing(null)
    topic.setComparing(true)
    if (htmlTopic) return onShowChange?.(before)
    setJump((v) => v + 1)
    questionRef.current?.scrollIntoView({ block: 'start' })
  }

  useImperativeHandle(ref, () => ({ openRevision }))

  if (!parsed) return <Markdown>{body}</Markdown>
  const answered = answeredForms(parsed.entries)
  /** 该位置带表单时渲染表单（已作答则只读回显），否则不渲染 */
  const formOf = (formKey: string, text: string): React.JSX.Element | null => {
    const questions = parseForm(text)
    if (!questions) return null
    return <DiscussionForm key={`${id}:${formKey}`} discussionId={id} formKey={formKey} questions={questions} answered={answered.get(formKey)} />
  }

  return (
    <>
      {topicSlot}
      {htmlTopic ? null : <MenuZone
        build={() => discussionTopicItems({ body: parsed.question, edited: questionVersion > 1 })}
        extra={(a) => (a.type === 'quote' ? (quoteInto(id, id, a.text), true) : a.type === 'history' ? (topic.setMenuOpen(true), true) : false)}
      >
      <section ref={questionRef} className="dcard dcard-question" data-testid="question-card">
        <header className="dcard-head">
          <span className="dcard-author">主题</span>
          <button type="button" className="topic-version" data-testid="topic-version" disabled={questionVersion <= 1} title={questionVersion > 1 ? '查看历史版本与对比' : '还没有历史版本'} aria-expanded={topic.menuOpen} onClick={() => topic.setMenuOpen(true)}>
            v{questionVersion}
          </button>
          {latest ? <time className="dcard-time" title={latest.editedAt}>{shortTime(latest.editedAt)}</time> : null}
          <span className="topic-spacer" />
          {d ? <TopicBaselineSelect d={d} topic={topic} /> : null}
          {d ? <TopicVersionCopy d={d} topic={topic} version={topic.viewing ?? questionVersion} currentMd={parsed.question} label="复制主题" /> : null}
        </header>
        {questionVersion > 1 ? (
          <div className="qedited" data-testid="question-edited">
            <span className="qedited-text">
              主题已更新 {questionVersion - 1} 次
              {latest ? (
                <>
                  {' · 最近：'}
                  {shortTime(latest.editedAt)} <Who name={latest.editedBy} plain />：{latest.reason}
                </>
              ) : null}
            </span>
          </div>
        ) : null}
        {topic.viewing !== null ? <OldVersionBanner version={topic.viewing} onBack={() => topic.setViewing(null)} /> : null}
        <div className="dcard-body">
          {topic.viewing !== null ? (
            <div data-testid="old-version-body">
              {topic.formatOf(topic.viewing) === 'md' ? (
                <Markdown>{shownOf(topic.history.find((h) => h.version === topic.viewing)?.question ?? '')}</Markdown>
              ) : d ? (
                <TopicVersionBody d={d} topic={topic} version={topic.viewing} />
              ) : null}
            </div>
          ) : (
            <>
              <MarkedMarkdown text={shown} changes={changes} jump={jump} />
              {formOf(QUESTION_FORM_KEY, parsed.question)}
            </>
          )}
        </div>
        {d ? <TopicCompare d={d} topic={topic} currentMd={parsed.question} /> : null}
      </section>
      </MenuZone>}
      {afterTopic}
    </>
  )
})
