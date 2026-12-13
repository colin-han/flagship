import { useCallback, useEffect, useState, type CSSProperties, type ReactElement } from 'react'
import { hasOther, initialAnswers, isFormComplete, otherIndex, setOtherText, togglePick, type FormAnswers, type FormQuestion } from '@flagship/board-core'
import type { DiscussionDetail, DiscussionSummary } from '../api'
import { boardApi, type Scope } from './api'

// 右侧栏「讨论」tab（D-108 M1）：列表 + 详情 + 提问表单作答 + 回复 / 定论 / 关闭。样式只用 DSH 的设计变量，跟随主题。

const v = (name: string, fallback: string): string => `var(${name}, ${fallback})`
const C = {
  text: v('--dsw-alias-label-primary', 'inherit'),
  sub: v('--dsw-alias-label-secondary', '#666'),
  faint: v('--dsw-alias-label-tertiary', '#999'),
  border: v('--dsw-alias-border-l2', 'rgba(127,127,127,.25)'),
  layer: v('--dsw-alias-bg-layer-1', 'rgba(127,127,127,.06)'),
  hover: v('--dsw-alias-interactive-bg-hover', 'rgba(127,127,127,.12)'),
  accent: v('--dsw-alias-state-business-primary', '#3b82f6'),
  error: v('--dsw-alias-state-error-primary', '#d33'),
  radius: v('--dsw-radius-md', '8px')
}

const S: Record<string, CSSProperties> = {
  root: { height: '100%', overflow: 'auto', padding: '10px 12px', fontSize: 13, color: C.text, boxSizing: 'border-box' },
  row: { display: 'flex', alignItems: 'center', gap: 6 },
  item: { padding: '8px 10px', borderRadius: C.radius, cursor: 'pointer', border: `1px solid ${C.border}`, marginBottom: 6 },
  badge: { fontSize: 11, padding: '1px 6px', borderRadius: 999, border: `1px solid ${C.border}`, color: C.sub, whiteSpace: 'nowrap' },
  card: { border: `1px solid ${C.border}`, borderRadius: C.radius, padding: '8px 10px', marginTop: 8, background: C.layer },
  pre: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, fontFamily: 'inherit', lineHeight: 1.55 },
  btn: { border: `1px solid ${C.border}`, background: 'transparent', color: C.text, borderRadius: C.radius, padding: '3px 10px', cursor: 'pointer', fontSize: 12 },
  primary: { border: `1px solid ${C.accent}`, background: C.accent, color: '#fff', borderRadius: C.radius, padding: '3px 12px', cursor: 'pointer', fontSize: 12 },
  input: { width: '100%', boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: C.radius, background: 'transparent', color: C.text, padding: '5px 8px', fontSize: 12, fontFamily: 'inherit' },
  muted: { color: C.faint, fontSize: 12 }
}

const STATUS_LABEL: Record<string, string> = { 'needs-user': '待你回答', answered: '已回答', discussing: '讨论中', settled: '已定论', closed: '已关闭' }
const ARCHIVED = new Set(['settled', 'closed'])
const shortAuthor = (a: string): string => (a === 'user' ? '你' : a.startsWith('session-') ? `会话 ${a.slice(8, 14)}` : a)

function QuestionForm(props: { questions: FormQuestion[]; busy: boolean; onSubmit: (a: FormAnswers, note: string) => void }): ReactElement {
  const [answers, setAnswers] = useState<FormAnswers>(() => initialAnswers(props.questions))
  const [note, setNote] = useState('')
  const set = (id: string, a: FormAnswers[string]): void => setAnswers((prev) => ({ ...prev, [id]: a }))
  const complete = isFormComplete(props.questions, answers)
  return (
    <div style={S.card} data-testid="flagship-form">
      {props.questions.map((q, i) => {
        const a = answers[q.id] ?? { picked: [], text: '' }
        const oi = otherIndex(q)
        return (
          <div key={q.id} style={{ marginBottom: 10 }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              {i + 1}. {q.prompt}
              {q.optional ? <span style={S.muted}>（选填）</span> : null}
            </div>
            {q.type === 'text' ? (
              <textarea style={S.input} rows={2} value={a.text} onChange={(e) => set(q.id, { ...a, text: e.target.value })} />
            ) : (
              <>
                {(q.options ?? []).map((o, k) => (
                  <label key={k} style={{ ...S.row, padding: '2px 0', cursor: 'pointer' }}>
                    <input type={q.type === 'multi' ? 'checkbox' : 'radio'} checked={a.picked.includes(k)} onChange={() => set(q.id, togglePick(q, a, k))} />
                    <span>
                      {o}
                      {q.recommended?.includes(k) ? <span style={{ ...S.muted, marginLeft: 4 }}>建议</span> : null}
                    </span>
                  </label>
                ))}
                {q.allowOther !== false ? (
                  <label style={{ ...S.row, padding: '2px 0' }}>
                    <input type={q.type === 'multi' ? 'checkbox' : 'radio'} checked={hasOther(q, a)} onChange={() => set(q.id, togglePick(q, a, oi))} />
                    <input style={{ ...S.input, flex: 1 }} placeholder="其他" value={a.text} onChange={(e) => set(q.id, setOtherText(q, a, e.target.value))} />
                  </label>
                ) : null}
              </>
            )}
          </div>
        )
      })}
      <textarea style={S.input} rows={2} placeholder="补充说明（选填）" value={note} onChange={(e) => setNote(e.target.value)} />
      <div style={{ ...S.row, justifyContent: 'flex-end', marginTop: 6 }}>
        <button type="button" style={complete && !props.busy ? S.primary : { ...S.primary, opacity: 0.5 }} disabled={!complete || props.busy} onClick={() => props.onSubmit(answers, note)}>
          提交答复
        </button>
      </div>
    </div>
  )
}

function Detail(props: { scope: Scope; id: string; version: number; onBack: () => void }): ReactElement {
  const { scope, id } = props
  const [d, setD] = useState<DiscussionDetail | undefined>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [reply, setReply] = useState('')
  const [mode, setMode] = useState<'none' | 'settle' | 'close'>('none')
  const [extra, setExtra] = useState('')

  const load = useCallback(() => {
    boardApi.get(scope, id).then(setD, (e: unknown) => setError(String(e instanceof Error ? e.message : e)))
  }, [scope, id])
  useEffect(load, [load, props.version])

  const act = async (fn: () => Promise<{ status: string; delivery?: { delivered: string; reason?: string } }>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const r = await fn()
      const dl = r.delivery
      setNotice(dl?.delivered === 'in-window' ? '答案已送回会话。' : dl?.delivered === 'late' ? '提问已超时，答案作为一条新消息送回会话。' : dl?.delivered === 'failed' ? `答案已记进讨论，但没能送回会话：${dl.reason ?? ''}` : '')
      setReply('')
      setExtra('')
      setMode('none')
      load()
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e))
    } finally {
      setBusy(false)
    }
  }

  if (!d) return <div style={S.root}>{error ? <div style={{ color: C.error }}>{error}</div> : <div style={S.muted}>加载中…</div>}</div>
  const formByIndex = new Map(d.forms.map((f) => [f.index, f]))
  const open = !ARCHIVED.has(d.status)
  const hasConclusion = /^## 结论\s*$/m.test(d.topic)
  return (
    <div style={S.root} data-testid="flagship-discussion-detail">
      <div style={S.row}>
        <button type="button" style={S.btn} onClick={props.onBack}>
          ← 列表
        </button>
        <span style={S.badge}>{STATUS_LABEL[d.status] ?? d.status}</span>
        <span style={S.badge}>{d.kind}</span>
      </div>
      <h3 style={{ margin: '10px 0 4px', fontSize: 15 }}>
        {d.id} {d.title}
      </h3>
      <div style={S.muted}>
        发起：{shortAuthor(d.createdBy)} · 主题 v{d.questionVersion}
      </div>
      <div style={S.card}>
        <pre style={S.pre}>{d.topic}</pre>
      </div>
      {d.entries.map((e) => {
        const form = formByIndex.get(e.index)
        return (
          <div key={e.index} style={{ marginTop: 10 }}>
            <div style={S.muted}>
              {shortAuthor(e.author)} · {e.at}
              {form?.answered ? ` · 已回答${form.summary ? `：${form.summary}` : ''}` : ''}
            </div>
            {e.text ? <pre style={{ ...S.pre, marginTop: 2 }}>{e.text}</pre> : null}
            {form && !form.answered ? <QuestionForm questions={form.questions as FormQuestion[]} busy={busy} onSubmit={(a, note) => void act(() => boardApi.answer(scope, d.id, form.key, a, note))} /> : null}
          </div>
        )
      })}
      {notice ? <div style={{ ...S.card, color: C.sub }}>{notice}</div> : null}
      {error ? <div style={{ color: C.error, marginTop: 8 }}>{error}</div> : null}
      <div style={{ marginTop: 14, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
        <textarea style={S.input} rows={3} placeholder="回复讨论…" value={reply} onChange={(e) => setReply(e.target.value)} />
        <div style={{ ...S.row, justifyContent: 'space-between', marginTop: 6 }}>
          <div style={S.row}>
            {open ? (
              <>
                <button type="button" style={S.btn} onClick={() => setMode(mode === 'settle' ? 'none' : 'settle')}>
                  定论
                </button>
                <button type="button" style={S.btn} onClick={() => setMode(mode === 'close' ? 'none' : 'close')}>
                  关闭
                </button>
              </>
            ) : null}
          </div>
          <button type="button" style={reply.trim() && !busy ? S.primary : { ...S.primary, opacity: 0.5 }} disabled={!reply.trim() || busy} onClick={() => void act(() => boardApi.reply(scope, d.id, reply))}>
            发送
          </button>
        </div>
        {mode !== 'none' ? (
          <div style={S.card}>
            <textarea
              style={S.input}
              rows={3}
              placeholder={mode === 'close' ? '关闭原因（必填）' : hasConclusion ? '主题里已有结论，可直接定论' : '结论（必填：会写进主题末尾的「## 结论」）'}
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
            />
            <div style={{ ...S.row, justifyContent: 'flex-end', marginTop: 6 }}>
              <button
                type="button"
                style={S.primary}
                disabled={busy || (mode === 'close' || !hasConclusion ? !extra.trim() : false)}
                onClick={() => void act(() => (mode === 'close' ? boardApi.close(scope, d.id, extra) : boardApi.settle(scope, d.id, extra)))}
              >
                {mode === 'close' ? '确认关闭' : '确认定论'}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function DiscussionPane(props: { sessionId: string }): ReactElement {
  const [scope, setScope] = useState<(Scope & { title: string }) | undefined>()
  const [list, setList] = useState<DiscussionSummary[]>([])
  const [selected, setSelected] = useState<string | undefined>()
  const [archived, setArchived] = useState(false)
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)

  useEffect(() => {
    boardApi.context(props.sessionId).then(
      (c) => setScope({ workspaceId: c.workspaceId, sessionId: props.sessionId, title: c.title }),
      (e: unknown) => setError(String(e instanceof Error ? e.message : e))
    )
  }, [props.sessionId])

  useEffect(() => {
    if (!scope) return
    boardApi.list(scope).then(
      (r) => setList(r.discussions),
      (e: unknown) => setError(String(e instanceof Error ? e.message : e))
    )
  }, [scope, version])

  // 讨论变化：SSE 推送，收到就刷新列表与当前详情
  useEffect(() => {
    if (!scope) return
    const es = new EventSource(boardApi.eventsUrl(scope), { withCredentials: true })
    es.addEventListener('change', () => setVersion((n) => n + 1))
    return () => es.close()
  }, [scope])

  if (!scope) return <div style={S.root}>{error ? <div style={{ color: C.error }}>{error}</div> : <div style={S.muted}>加载中…</div>}</div>
  if (selected) return <Detail scope={scope} id={selected} version={version} onBack={() => setSelected(undefined)} />
  const shown = list.filter((d) => ARCHIVED.has(d.status) === archived).sort((a, b) => (a.status === 'needs-user' ? 0 : 1) - (b.status === 'needs-user' ? 0 : 1) || b.updatedAt.localeCompare(a.updatedAt))
  return (
    <div style={S.root} data-testid="flagship-discussion-list">
      <div style={{ ...S.row, justifyContent: 'space-between', marginBottom: 8 }}>
        <strong>讨论 · {scope.title}</strong>
        <button type="button" style={S.btn} onClick={() => setArchived(!archived)}>
          {archived ? '看进行中' : '看已归档'}
        </button>
      </div>
      {error ? <div style={{ color: C.error }}>{error}</div> : null}
      {shown.length === 0 ? <div style={S.muted}>{archived ? '没有已归档的讨论' : '还没有讨论。会话调用 discussion_create 或 ask_user_question 时会出现在这里。'}</div> : null}
      {shown.map((d) => (
        <div key={d.id} style={S.item} role="button" tabIndex={0} onClick={() => setSelected(d.id)} onKeyDown={(e) => e.key === 'Enter' && setSelected(d.id)}>
          <div style={{ ...S.row, justifyContent: 'space-between' }}>
            <span style={{ fontWeight: 600 }}>
              {d.id} {d.title}
            </span>
            <span style={d.status === 'needs-user' ? { ...S.badge, color: C.accent, borderColor: C.accent } : S.badge}>{STATUS_LABEL[d.status] ?? d.status}</span>
          </div>
          <div style={S.muted}>
            {d.kind}
            {d.pendingQuestions ? ` · 待回答 ${d.pendingQuestions} 题` : ''}
          </div>
        </div>
      ))}
    </div>
  )
}
