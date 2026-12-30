import { useEffect, useMemo, useState } from 'react'
import type { MemoryView } from '@shared/ipc'
import { useStore } from '../store'
import { describeUpdater, lastMemoryChange, MEMORY_MAX_BYTES, memoryBytes, memorySizeProblem } from '../memoryLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { Markdown } from './Markdown'
import { ClaudeMemorySection } from './ClaudeMemorySection'
import { VERIFY_MEMORY } from '@shared/verify'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 某个会话角色的 memory：渲染 markdown，可切到编辑保存（保存带 version，冲突时不覆盖）。 */
export function MemoryPanel({ role }: { role: string }): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug)
  const events = useStore((s) => s.events)
  const setDraft = useStore((s) => s.setDraft)
  const draftId = `memory:${role}`
  // 面板收起后重新打开：恢复未保存的编辑（TK-27 的草稿机制）。
  const [restored] = useState(() => useStore.getState().drafts[draftId])
  const [memory, setMemory] = useState<MemoryView | null>(null)
  const [editing, setEditing] = useState(restored !== undefined)
  const [text, setText] = useState(restored ?? '')
  const [conflict, setConflict] = useState<MemoryView | null>(null)
  /** 当前 memory 对应的最近变化事件编号；事件流里出现更新的变化说明 agent / 另一个窗口改过 */
  const [loadedChange, setLoadedChange] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const change = useMemo(() => lastMemoryChange(events, role), [events, role])
  const stale = memory !== null && editing && loadedChange !== null && change !== loadedChange
  const dirty = memory !== null && editing && text !== memory.content
  useRestartBlocker(`memory-save:${role}`, busy)

  // 编辑内容与已保存内容不同时登记为草稿（计入"未提交内容"，自动重启会等待）。
  useEffect(() => {
    if (memory) setDraft(draftId, dirty ? text : '')
  }, [dirty, text, memory, draftId, setDraft])
  useEffect(() => () => setDraft(draftId, ''), [draftId, setDraft]) // 卸载时清除（真正的草稿由上面的 effect 在编辑中维护）

  useEffect(() => {
    // 首次加载；agent 或用户（另一个窗口）改了 memory 时，不在编辑就自动刷新（编辑中只提示，保存时再判冲突）。
    if (memory !== null && (editing || change === loadedChange)) return
    let alive = true
    window.flagship
      .getMemory(role)
      .then((m) => {
        if (!alive) return
        setMemory(m)
        setLoadedChange(change)
        setError(null)
        if (restored !== undefined && memory === null && !editing) setText(m.content)
      })
      .catch((e: unknown) => alive && setError(`读取 memory 失败：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [role, change, memory, editing, loadedChange, restored])

  const startEdit = (): void => {
    if (!memory) return
    setText(memory.content)
    setConflict(null)
    setEditing(true)
  }
  const cancel = (): void => {
    setEditing(false)
    setConflict(null)
    setError(null)
    setDraft(draftId, '')
  }
  const save = async (): Promise<void> => {
    if (!memory || busy) return
    const problem = memorySizeProblem(text)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.saveMemory(role, text, memory.version)
      if (r.ok) {
        setMemory(r.memory)
        setEditing(false)
        setConflict(null)
        setLoadedChange(change)
        setDraft(draftId, '')
      } else {
        setConflict(r.current)
      }
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  if (!memory) return <div className="drawer-scroll">{error ? <div className="composer-error">{error}</div> : <div className="empty-hint">加载中…</div>}</div>
  const updater = describeUpdater(memory.updatedBy, memory.updatedAt, slug)
  const bytes = memoryBytes(editing ? text : memory.content)

  return (
    <>
      <div className="drawer-meta">
        <div className="field">
          <span className="field-label">最后修改</span>
          <span className="field-value">{updater ?? '从未修改'}</span>
        </div>
        <div className="field">
          <span className="field-label">大小</span>
          <span className={`field-value${bytes > MEMORY_MAX_BYTES ? ' over-limit' : ''}`}>
            {bytes} / {MEMORY_MAX_BYTES} 字节
          </span>
        </div>
      </div>
      <div className="drawer-scroll">
        {editing ? (
          <>
            {stale && !conflict ? <div className="memory-conflict">agent 刚更新过这份 memory；保存时会提示冲突，可先取消再重新打开。</div> : null}
            {conflict ? (
              <div className="memory-conflict" role="alert" data-testid="memory-conflict">
                <div>agent 刚更新过，请刷新后再改。对方的最新内容：</div>
                <pre className="memory-current">{conflict.content === '' ? '（空）' : conflict.content}</pre>
                <div className="memory-conflict-bar">
                  <button
                    type="button"
                    className="btn small primary"
                    onClick={() => {
                      setMemory(conflict)
                      setText(conflict.content)
                      setConflict(null)
                    }}
                  >
                    载入最新内容（放弃我的修改）
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      setMemory(conflict) // 以最新 version 为基础，保留我的内容：再次保存即有意覆盖
                      setConflict(null)
                    }}
                  >
                    保留我的内容（再次保存将覆盖）
                  </button>
                </div>
              </div>
            ) : null}
            <textarea className="memory-editor" rows={16} value={text} onChange={(e) => setText(e.target.value)} aria-label="memory 内容" />
          </>
        ) : memory.content === '' ? (
          <div className="empty-hint">{role === VERIFY_MEMORY ? 'memory 还是空的。在这里写选测试的规律，验证 agent 每次都会先读，例如「改了快捷键列表，要跑快捷键弹层的布局测试」。' : 'memory 还是空的。agent 会把收到的持久性指令记在这里，你也可以直接编辑。'}</div>
        ) : (
          <Markdown>{memory.content}</Markdown>
        )}
        {role === VERIFY_MEMORY ? null : <ClaudeMemorySection role={role} />}
      </div>
      <div className="drawer-reply">
        {error ? <div className="composer-error">{error}</div> : null}
        <div className="drawer-reply-bar">
          <span />
          {editing ? (
            <span className="update-banner-actions">
              <button type="button" className="btn small" disabled={busy} onClick={cancel}>
                取消
              </button>
              <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
                {busy ? '保存中…' : '保存'}
              </button>
            </span>
          ) : (
            <button type="button" className="btn primary" onClick={startEdit}>
              编辑
            </button>
          )}
        </div>
      </div>
    </>
  )
}
