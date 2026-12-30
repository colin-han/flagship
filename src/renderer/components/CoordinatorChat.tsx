import { memo, useEffect, useRef, useState } from 'react'
import { COORDINATOR_NAME, DEFAULT_COORDINATOR_SLOT, type CoordinatorMessage } from '@shared/coordinator'
import type { MemoryView } from '@shared/ipc'
import { MODEL_SLOTS, SLOT_LABEL, type ModelSlot } from '@shared/modelProfiles'
import { loadMemoryDraft, saveMemoryDraft, useCoordinator } from '../coordinatorStore'
import { MEMORY_MAX_BYTES, memoryBytes, memorySizeProblem } from '../memoryLogic'
import { Markdown } from './Markdown'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
/** 一次显示的条数，再往前要点「显示更早的」 */
const PAGE = 50
const EXAMPLES = ['有什么在等我处理？', '各个项目现在进展如何？', '额度还剩多少，谁在占用资源？']

const Message = memo(function Message({ m, slugs }: { m: CoordinatorMessage; slugs: ReadonlySet<string> }): React.JSX.Element {
  return (
    <>
      <div className={`setup-msg ${m.role}`} data-testid={`coordinator-msg-${m.role}`} title={new Date(m.at).toLocaleString()}>
        {m.role === 'assistant' ? <Markdown coordinatorSlugs={slugs}>{m.text}</Markdown> : <p>{m.text}</p>}
      </div>
      {m.state === 'queued' ? <p className="coordinator-note">排队中</p> : null}
      {m.state === 'failed' ? (
        <p className="coordinator-note field-error" data-testid="coordinator-failed">
          没有答成：{m.error}
          <button type="button" className="btn small" onClick={() => useCoordinator.getState().retry(m.id)}>
            重试
          </button>
        </p>
      ) : null}
    </>
  )
})

/** 跨项目协调者的面板：对话，以及它的 memory 与模型。总览窗口与项目窗口共用。 */
export function CoordinatorChat({ onClose }: { onClose(): void }): React.JSX.Element {
  const view = useCoordinator((s) => s.view)
  const error = useCoordinator((s) => s.error)
  const draft = useCoordinator((s) => s.draft)
  const slugs = useCoordinator((s) => s.slugs)
  const tab = useCoordinator((s) => s.tab)
  const focusSeq = useCoordinator((s) => s.focusSeq)
  const { setDraft, setTab, send, stop } = useCoordinator.getState()
  const [shown, setShown] = useState(PAGE)
  const listRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const messages = view?.messages ?? []
  const last = messages.at(-1)
  const status = view?.status ?? 'dormant'

  // 新消息、流式文字到来时跟到底部；用户往上翻看时不打扰
  useEffect(() => {
    const el = listRef.current
    if (el && atBottom.current) el.scrollTop = el.scrollHeight
  }, [messages.length, last?.text, status, tab])

  const inputRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (focusSeq > 0) inputRef.current?.focus()
  }, [focusSeq])

  const submit = (): void => {
    atBottom.current = true
    void send()
  }

  return (
    <section className="coordinator" data-testid="coordinator" aria-label={COORDINATOR_NAME}>
      <header className="coordinator-head">
        <h3>{COORDINATOR_NAME}</h3>
        <span className="spacer" />
        <button type="button" className="btn small" aria-pressed={tab === 'config'} onClick={() => setTab(tab === 'chat' ? 'config' : 'chat')} data-testid="coordinator-config-toggle">
          {tab === 'chat' ? 'memory 与模型' : '返回对话'}
        </button>
        <button type="button" className="btn small" aria-label="收起协调者" title="收起" onClick={onClose} data-testid="coordinator-close">
          ✕
        </button>
      </header>
      {tab === 'config' ? (
        <CoordinatorConfig />
      ) : (
        <>
          <div
            className="setup-chat-list"
            ref={listRef}
            onScroll={(e) => {
              const el = e.currentTarget
              atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
            }}
          >
            {messages.length === 0 ? (
              <div className="setup-msg assistant intro">
                <p>我能看到所有项目的任务、讨论、会话、资源和额度，但不能改动任何项目，也看不到代码。要改项目或了解代码，请找那个项目的 Architect。</p>
                <div className="setup-examples">
                  {EXAMPLES.map((x) => (
                    <button key={x} type="button" className="btn small setup-example" onClick={() => setDraft(x)}>
                      {x}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {messages.length > shown ? (
              <button type="button" className="btn small" onClick={() => setShown(shown + PAGE)}>
                显示更早的
              </button>
            ) : null}
            {messages.slice(-shown).map((m) => (
              <Message key={m.id} m={m} slugs={slugs} />
            ))}
            {status === 'busy' ? (
              <p className="setup-status" data-testid="coordinator-status">
                <span className="setup-dots" aria-hidden="true" />
                {view?.activity ?? '正在思考…'}
                <button type="button" className="btn small" onClick={stop} data-testid="coordinator-stop">
                  停止
                </button>
              </p>
            ) : null}
            {status === 'awaiting-network' ? <p className="setup-status">智能 Profile 还没确认当前网络，确认后会继续回答</p> : null}
          </div>
          {error ? (
            <p className="field-error coordinator-error" role="alert" data-testid="coordinator-error">
              {error}
            </p>
          ) : null}
          <div className="setup-input">
            <textarea
              ref={inputRef}
              rows={3}
              value={draft}
              placeholder="问问各项目的情况…（Enter 发送，Shift+Enter 换行）"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  submit()
                }
              }}
              data-testid="coordinator-input"
            />
            <button type="button" className="btn primary" disabled={draft.trim() === ''} onClick={submit} data-testid="coordinator-send">
              发送
            </button>
          </div>
        </>
      )}
    </section>
  )
}

function CoordinatorConfig(): React.JSX.Element {
  const slot = useCoordinator((s) => s.slot)
  const rev = useCoordinator((s) => s.memoryRev)
  const storeError = useCoordinator((s) => s.error)
  const [memory, setMemory] = useState<MemoryView | null>(null)
  const [draft, setDraft] = useState(loadMemoryDraft)
  const [conflict, setConflict] = useState<MemoryView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    window.flagship
      .coordinatorMemory()
      .then((m) => alive && setMemory(m))
      .catch((e: unknown) => alive && setError(`读取 memory 失败：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [rev])

  const edit = (d: { text: string; version: string } | null): void => {
    saveMemoryDraft(d)
    setDraft(d)
  }
  const save = async (): Promise<void> => {
    if (!draft) return
    const problem = memorySizeProblem(draft.text)
    if (problem) return setError(problem)
    setBusy(true)
    try {
      const r = await window.flagship.coordinatorSaveMemory(draft.text, draft.version)
      setError(null)
      if (r.ok) {
        setMemory(r.memory)
        setConflict(null)
        edit(null)
      } else setConflict(r.current)
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="coordinator-config" data-testid="coordinator-config">
      <label>
        模型
        <select className="ui-select" value={slot} onChange={(e) => useCoordinator.getState().setSlot(e.target.value as ModelSlot)} data-testid="coordinator-slot">
          {MODEL_SLOTS.map((s) => (
            <option key={s} value={s}>
              与 {SLOT_LABEL[s]} 相同{s === DEFAULT_COORDINATOR_SLOT ? '（默认）' : ''}
            </option>
          ))}
        </select>
      </label>
      <p className="hint">按系统默认 Model Profile 里对应的模型运行，下一条消息起生效。</p>
      <h4>memory</h4>
      <p className="hint">
        它一直遵守的规则与偏好，你可以直接改，也可以在对话里让它改。{memory ? `${memoryBytes(draft?.text ?? memory.content)} / ${MEMORY_MAX_BYTES} 字节` : ''}
      </p>
      {conflict && draft ? (
        <div className="memory-conflict" role="alert" data-testid="coordinator-memory-conflict">
          <div>你编辑期间协调者更新过 memory。最新内容：</div>
          <pre className="memory-current">{conflict.content === '' ? '（空）' : conflict.content}</pre>
          <div className="memory-conflict-bar">
            <button type="button" className="btn small primary" onClick={() => (edit({ text: conflict.content, version: conflict.version }), setConflict(null))}>
              载入最新内容（放弃我的修改）
            </button>
            <button type="button" className="btn small" onClick={() => (edit({ text: draft.text, version: conflict.version }), setConflict(null))}>
              保留我的内容（再次保存将覆盖）
            </button>
          </div>
        </div>
      ) : null}
      {draft ? (
        <textarea className="memory-editor" rows={14} value={draft.text} onChange={(e) => edit({ ...draft, text: e.target.value })} aria-label="协调者的 memory" data-testid="coordinator-memory-editor" />
      ) : memory === null ? (
        <p className="empty-hint">加载中…</p>
      ) : (
        <div className="coordinator-memory" data-testid="coordinator-memory">
          {memory.content === '' ? <p className="empty-hint">还是空的</p> : <Markdown>{memory.content}</Markdown>}
        </div>
      )}
      {(error ?? storeError) ? <p className="field-error">{error ?? storeError}</p> : null}
      <div className="coordinator-config-bar">
        {draft ? (
          <>
            <button type="button" className="btn small" disabled={busy} onClick={() => (edit(null), setConflict(null), setError(null))}>
              取消
            </button>
            <button type="button" className="btn small primary" disabled={busy} onClick={() => void save()} data-testid="coordinator-memory-save">
              保存
            </button>
          </>
        ) : (
          <button type="button" className="btn small" disabled={memory === null} onClick={() => memory && edit({ text: memory.content, version: memory.version })} data-testid="coordinator-memory-edit">
            编辑
          </button>
        )}
      </div>
    </div>
  )
}

/** 项目窗口：盖在中栏上，不打开总览（总览会在项目窗口获得焦点时自动关闭）。 */
export function CoordinatorPane(): React.JSX.Element | null {
  const open = useCoordinator((s) => s.enabled && s.paneOpen)
  if (!open) return null
  return (
    <div className="coordinator-pane" data-testid="coordinator-pane">
      <CoordinatorChat onClose={() => useCoordinator.getState().setPane(false)} />
    </div>
  )
}
