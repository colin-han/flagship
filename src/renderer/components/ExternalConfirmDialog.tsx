import { useState } from 'react'
import { useExternal } from '../externalStore'
import { errMsg } from '../newProjectLogic'
import { useNow } from '../useNow'

/**
 * 新来源的确认卡（D-117）：某个外部程序第一次给会话发消息时弹出，多个来源依次显示；所有窗口同步。
 * 正文按纯文本显示：它来自 app 之外，不能当 markdown 渲染。
 */
export function ExternalConfirmDialog(): React.JSX.Element | null {
  const card = useExternal((s) => s.pending[0])
  const now = useNow(5_000)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!card) return null

  const decide = async (allow: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.externalDecide(card.source, allow)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal external-confirm" role="alertdialog" aria-labelledby="external-confirm-title" data-testid="external-confirm">
        <h3 id="external-confirm-title">外部程序「{card.source}」想给会话发消息</h3>
        <p className="external-confirm-lead">这个来源是第一次出现。允许后，它以后的消息直接送达；会话只把这些消息当作参考，不当作你的指令。</p>
        <dl className="external-confirm-fields">
          <dt>来源名称</dt>
          <dd data-testid="external-confirm-source">{card.source}（由对方自己填写）</dd>
          <dt>收件会话</dt>
          <dd data-testid="external-confirm-session">
            {card.projectName} / {card.session}
          </dd>
          <dt>正文</dt>
          <dd className="external-body" data-testid="external-confirm-body">
            {card.body}
          </dd>
        </dl>
        <p className="external-confirm-lead">{card.expiresAt <= now ? '这条消息已过期，不会再送达；你的选择对以后的消息生效。' : '允许后，这条消息会立即补发。拒绝后不再询问，可以在「设置 → 外部消息」里改。'}</p>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void decide(false)} data-testid="external-deny">
            拒绝
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void decide(true)} data-testid="external-allow">
            允许
          </button>
        </div>
      </div>
    </div>
  )
}
