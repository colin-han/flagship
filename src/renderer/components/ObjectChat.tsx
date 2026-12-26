import { useMemo, useRef, useState } from 'react'
import type { ConfigTarget } from '@shared/types'
import { composerKeyAction, composerKeyOf, isMacPlatform, sendButtonTitle, sendKeyHint } from '../composerLogic'
import { quoteInto } from '../quoteInto'
import { useStore } from '../store'
import { useDetailAttachments } from '../useDetailAttachments'
import { useFocusRequest } from '../useFocusRequest'
import { useLabel } from '../useNames'
import { useRestartBlocker } from '../useRestartBlocker'
import { useTypingPing } from '../useTypingPing'
import { AttachmentStrip } from './Attachments'
import { MultilineHint, useMultilineHint } from './MultilineHint'
import { DetailTimeline } from './timeline/DetailTimeline'

/** 计划任务、Monitor 详情里的讨论区：消息由 Architect 处理，和在主入口 @ 它们一样。draftKey = 详情引用。 */
export function ObjectChat({ kind, object, draftKey }: { kind: ConfigTarget['kind']; object: string; draftKey: string }): React.JSX.Element {
  const draft = useStore((s) => s.drafts[draftKey] ?? '')
  const setDraftFor = useStore((s) => s.setDraft)
  const labelOf = useLabel()
  const architect = useStore((s) => s.sessions.find((x) => x.role === 'architect')?.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const blockingProps = useRestartBlocker(`object-message:${draftKey}`, draft.trim() !== '' || busy)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const hint = useMultilineHint()
  useTypingPing(draft)
  useFocusRequest(draftKey, input)
  const att = useDetailAttachments(draftKey, draft, (t) => setDraftFor(draftKey, t), input)
  const query = useMemo(() => ({ of: object }), [object])

  const send = async (): Promise<void> => {
    if (draft.trim() === '' || busy) return
    setBusy(true)
    setError(null)
    try {
      await window.flagship.sendToObject(kind, object, att.build())
      att.done()
      setDraftFor(draftKey, '')
    } catch (e) {
      setError(`发送失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="drawer-scroll" ref={scrollerRef}>
        <DetailTimeline scrollerRef={scrollerRef} scope={object} query={query} onReply={(text) => quoteInto(draftKey, draftKey, text)} empty={<div className="empty-hint">还没有消息</div>} />
      </div>
      <div className="drawer-reply">
        <AttachmentStrip images={att.images} onRemove={att.remove} />
        <div className="composer-field">
          <MultilineHint hint={hint} />
          <textarea
            {...blockingProps}
            {...att.handlers}
            ref={input}
            rows={3}
            value={draft}
            data-testid="object-message-input"
            placeholder={`发消息，由 ${architect ? labelOf(architect).text : 'Architect'} 处理（可粘贴图片，Enter 发送，Shift+Enter 换行）`}
            onChange={(e) => att.onTextChange(e.target.value)}
            onKeyDown={(e) => {
              hint.noteKey(composerKeyOf(e), draft)
              const action = composerKeyAction(composerKeyOf(e), false, draft)
              if (action === 'send' || action === 'swallow') e.preventDefault()
              if (action === 'send') void send()
            }}
          />
        </div>
        <div className="drawer-reply-bar">
          {error || att.error ? <span className="composer-error">{error ?? att.error}</span> : <span />}
          <button type="button" className="btn primary" title={sendButtonTitle(draft, isMacPlatform())} disabled={busy || draft.trim() === ''} onClick={() => void send()}>
            发送 <span className="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
          </button>
        </div>
      </div>
    </>
  )
}
