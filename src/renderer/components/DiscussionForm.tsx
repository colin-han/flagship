import { useId, useState } from 'react'
import { CONFIRM_ABANDON_PICK, CONFIRM_QUESTION_ID, isTaskClosed, assembleAnswer, hasOther, initialAnswers, isFormComplete, isQuestionAnswered, otherIndex, setOtherText, togglePick, type FormAnswer, type FormAnswers, type FormQuestion } from '@flagship/board-core'
import { composerKeyAction, composerKeyOf, isMacPlatform, sendButtonTitle, sendKeyHint } from '../composerLogic'
import { errMsg } from '../newProjectLogic'
import { useStore } from '../store'
import { childrenOf } from '../mainView'
import type { Task } from '@shared/types'
import { MultilineHint, useMultilineHint } from './MultilineHint'

/**
 * 表单题目的纯展示（TK-223）：受控，不碰 store / IPC，便于测试。
 * readOnly = 已作答：按 answers 只读回显所选项。
 */
export function FormFields({ questions, answers, readOnly, onChange }: { questions: readonly FormQuestion[]; answers: FormAnswers; readOnly: boolean; onChange?: (id: string, next: FormAnswer) => void }): React.JSX.Element {
  // radio 的 name 在整个页面里要唯一：只用题号（q1）时，同一页面的多张表单（主入口的多张提问卡片、卡片与详情同时显示）
  // 会落进同一个浏览器 radio 组，浏览器只保留其中一个选中，建议项预选就被清掉（TK-249）。
  const groupId = useId()
  return (
    <div className="dform-fields">
      {questions.map((q, i) => {
        const a = answers[q.id] ?? { picked: [], text: '' }
        const set = (next: FormAnswer): void => onChange?.(q.id, next)
        const missing = !readOnly && !q.optional && !isQuestionAnswered(q, a)
        return (
          <fieldset key={q.id} className="dform-q" data-testid="form-question" data-missing={missing || undefined} disabled={readOnly}>
            <legend>
              {i + 1}. {q.prompt}
              {q.optional ? <span className="dform-kind">（选填）</span> : null}
              {q.type === 'multi' ? <span className="dform-kind">（可多选）</span> : null}
            </legend>
            {q.type === 'text' ? (
              <textarea className="dform-text" rows={2} value={a.text} placeholder="文字回答" onChange={(e) => set({ ...a, text: e.target.value })} />
            ) : (
              <>
                {(q.options ?? []).map((o, k) => (
                  <label key={k} className="dform-opt">
                    <input type={q.type === 'multi' ? 'checkbox' : 'radio'} name={`form-${groupId}-${q.id}`} checked={a.picked.includes(k)} onChange={() => set(togglePick(q, a, k))} />
                    <span>{o}</span>
                    {q.recommended?.includes(k) ? <span className="dform-rec">建议</span> : null}
                  </label>
                ))}
                {/* 「其他」与普通选项一样是一行带选择框的选项（TK-279）：选中状态存 picked 的虚拟下标，输入文字即自动选中 */}
                {q.allowOther !== false && (!readOnly || a.text.trim() !== '' || hasOther(q, a)) ? (
                  <label className="dform-opt dform-other-row">
                    <input
                      type={q.type === 'multi' ? 'checkbox' : 'radio'}
                      name={`form-${groupId}-${q.id}`}
                      checked={hasOther(q, a) || (readOnly && a.text.trim() !== '')}
                      onChange={() => set(togglePick(q, a, otherIndex(q)))}
                    />
                    <input className="dform-other" type="text" value={a.text} placeholder="其他（自由输入）" onChange={(e) => set(setOtherText(q, a, e.target.value))} />
                  </label>
                ) : null}
              </>
            )}
          </fieldset>
        )
      })}
    </div>
  )
}

function AbandonWarning({ main, busy, onConfirm, onCancel }: { main: Task; busy: boolean; onConfirm(): void; onCancel(): void }): React.JSX.Element {
  const tasks = useStore((s) => s.tasks)
  const open = childrenOf(main.id, tasks).filter((c) => !isTaskClosed(c))
  return (
    <div className="dform-abandon" role="alert" data-testid="abandon-confirm">
      <div>
        放弃后 {main.id}《{main.title}》会取消{open.length > 0 ? '，下面没完成的子任务一起取消：' : '，没有未完成的子任务。'}
      </div>
      {open.length > 0 ? (
        <ul>
          {open.map((c) => (
            <li key={c.id}>
              {c.id} {c.title}
            </li>
          ))}
        </ul>
      ) : null}
      <div>所有分支都保留，主工作分支不受影响。</div>
      <div className="dform-actions">
        <button type="button" className="btn small danger" disabled={busy} data-testid="abandon-confirm-yes" onClick={onConfirm}>
          确认放弃
        </button>
        <button type="button" className="btn small" onClick={onCancel}>
          再想想
        </button>
      </div>
    </div>
  )
}

/**
 * 讨论里的一张表单：未作答可点选并提交（组装成普通讨论回复）；已作答只读回显（answered 为所选内容）。
 * formKey 标识表单所在位置（问题陈述 / 第 i 条记录），写入答复末尾的 answer 注释。
 */
export function DiscussionForm({ discussionId, formKey, questions, answered }: { discussionId: string; formKey: string; questions: readonly FormQuestion[]; answered?: FormAnswers }): React.JSX.Element {
  const reportError = useStore((s) => s.reportError)
  // 主时间线和讨论详情里是同一张表单：没提交的答案放在 store 里，两边一致，重新排版也不会丢
  const key = `${discussionId}:${formKey}`
  const draft = useStore((s) => s.formDrafts[key])
  const setDraft = useStore((s) => s.setFormDraft)
  const { answers, note } = draft ?? { answers: initialAnswers(questions), note: '' }
  const hint = useMultilineHint()
  const [busy, setBusy] = useState(false)
  const readOnly = answered !== undefined
  const complete = isFormComplete(questions, answers)
  // 尝试性主任务的确认：选了「放弃」要再确认一次，写明会取消什么
  const main = useStore((s) => (readOnly ? undefined : s.tasks.find((t) => t.main?.confirm === discussionId)))
  const abandoning = main !== undefined && answers[CONFIRM_QUESTION_ID]?.picked[0] === CONFIRM_ABANDON_PICK
  const [armed, setArmed] = useState(false)
  if (armed && !abandoning) setArmed(false)
  const submit = (): void => {
    if (abandoning && !armed) return setArmed(true)
    setBusy(true)
    window.flagship
      .replyDiscussion(discussionId, assembleAnswer(formKey, questions, answers, note))
      .then(() => setDraft(key, undefined))
      .catch((e: unknown) => reportError(`提交答复失败：${errMsg(e)}`))
      .finally(() => setBusy(false))
  }
  return (
    <div className={`dform${readOnly ? ' dform-done' : ''}`} data-testid="discussion-form" data-answered={readOnly}>
      <FormFields questions={questions} answers={readOnly ? answered : answers} readOnly={readOnly} onChange={(id, next) => setDraft(key, { answers: { ...answers, [id]: next }, note })} />
      {readOnly ? (
        <div className="hint">已作答</div>
      ) : (
        <>
          <div className="composer-field">
            <MultilineHint hint={hint} />
            <textarea
              className="dform-note"
              rows={2}
              value={note}
              placeholder="补充说明（可选，Enter 提交答复，Shift+Enter 换行）"
              onChange={(e) => setDraft(key, { answers, note: e.target.value })}
              onKeyDown={(e) => {
                hint.noteKey(composerKeyOf(e), note)
                // 单行 Enter 提交（题目没答完 / 提交中时只吞掉回车；补充说明为空时 Enter 不提交）；多行 ⌘/Ctrl+Enter 提交（TK-255）
                const action = composerKeyAction(composerKeyOf(e), false, note)
                if (action === 'send' || action === 'swallow') e.preventDefault()
                if (action === 'send' && complete && !busy) submit()
              }}
            />
          </div>
          {armed && main ? <AbandonWarning main={main} busy={busy} onConfirm={submit} onCancel={() => setArmed(false)} /> : null}
          <div className="dform-actions">
            <button type="button" className="btn small primary" disabled={!complete || busy} title={complete ? sendButtonTitle(note, isMacPlatform(), '提交答复') : '还有必答题没答'} onClick={submit}>
              提交答复 <span className="send-hint">{sendKeyHint(note, isMacPlatform())}</span>
            </button>
            {!complete ? <span className="hint">必答题都答完才能提交</span> : null}
          </div>
        </>
      )}
    </div>
  )
}
