import { useEffect, useState } from 'react'
import type { NetworkStateView, SettingsView } from '@shared/ipc'
import { errMsg } from '../newProjectLogic'
import { confirmTitle, initialChoice, modeOf, slotPreview } from '../networkConfirmLogic'

/**
 * 智能 Profile 的网络确认框（TK-333）：app 级模态，每个智能 Profile 一个，多个时依次弹出（所有窗口同步）。
 * - 已有映射：显示网关、映射到的静态 Profile 与 6 个槽位，「使用此 Profile 继续」/「改选其他 Profile」/「取消并退出」；
 * - 没有映射：显示网关，下拉选择静态 Profile 并预览槽位，确认后保存映射；
 * - 取消：终止全部 agent 并退出 app，下次启动时再次确认。
 */
export function NetworkConfirmDialog(): React.JSX.Element | null {
  const [state, setState] = useState<NetworkStateView | null>(null)
  const [view, setView] = useState<SettingsView | null>(null)
  const [changing, setChanging] = useState(false)
  const [choice, setChoice] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void window.flagship.networkState().then((s) => alive && setState(s))
    void window.flagship.getSettings().then((v) => alive && setView(v))
    const offs = [window.flagship.onNetworkState((s) => setState(s)), window.flagship.onSettingsChanged((v) => setView(v))]
    // 浏览器的网络在线状态变化：让主进程立即检测一次（TK-333 检测时机之一）
    const hint = (e: Event): void => void window.flagship.networkHint(e.type === 'online' ? '网络恢复在线' : '网络离线').catch(() => undefined)
    window.addEventListener('online', hint)
    window.addEventListener('offline', hint)
    return () => {
      alive = false
      offs.forEach((off) => off())
      window.removeEventListener('online', hint)
      window.removeEventListener('offline', hint)
    }
  }, [])

  const prompt = state?.pending[0]
  const staticNames = Object.keys(view?.settings.modelProfiles ?? {})
  const key = prompt ? `${prompt.smart}@${prompt.gateway.ip}/${prompt.gateway.mac ?? ''}` : ''
  // 换了一个确认框（或网络又变了）：重置选择（渲染期调整 state，避免 effect 里 setState）
  const [seenKey, setSeenKey] = useState('')
  if (key !== seenKey) {
    setSeenKey(key)
    setChanging(false)
    setError(null)
    if (prompt) setChoice(initialChoice(prompt, staticNames))
  }

  if (!prompt || !view) return null
  const mode = modeOf(prompt, changing)
  const target = mode === 'mapped' ? prompt.mapped : choice
  const defaults = { profile: view.settings.defaultModelProfile, provider: view.settings.defaultModelProvider }
  const rows = slotPreview(view.settings.modelProfiles, target, defaults)
  const rest = (state?.pending.length ?? 1) - 1

  const confirm = async (): Promise<void> => {
    if (!target) return setError('请选择一个静态 Profile')
    setBusy(true)
    setError(null)
    try {
      setState(await window.flagship.networkConfirm(prompt.smart, target))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const cancel = async (): Promise<void> => {
    if (!window.confirm('取消将立即终止所有项目的全部 agent 并退出 Flagship，下次启动时会再次确认网络。确定？')) return
    setBusy(true)
    try {
      await window.flagship.networkCancel()
    } catch (e) {
      setError(errMsg(e))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop network-confirm-backdrop" role="presentation">
      <div className="modal network-confirm" role="dialog" aria-modal="true" aria-label={confirmTitle(prompt)} data-testid="network-confirm" data-mode={mode}>
        <h3>{confirmTitle(prompt)}</h3>
        <dl className="network-gateway" data-testid="network-gateway">
          <dt>网关 IP</dt>
          <dd className="mono">{prompt.gateway.ip}</dd>
          <dt>网关 MAC</dt>
          <dd className="mono">{prompt.gateway.mac ?? <span className="hint">未取到 MAC（只按 IP 识别）</span>}</dd>
          {prompt.gateway.interface ? (
            <>
              <dt>网卡</dt>
              <dd className="mono">{prompt.gateway.interface}</dd>
            </>
          ) : null}
          {prompt.previous ? (
            <>
              <dt>之前使用</dt>
              <dd>{prompt.previous}</dd>
            </>
          ) : null}
        </dl>
        <p className="hint">
          {prompt.paused.length > 0 ? `已暂停使用智能 Profile ${prompt.smart} 的 ${prompt.paused.length} 个会话（${prompt.paused.join('、')}），确认后恢复。` : `使用智能 Profile ${prompt.smart} 的会话在确认前不会启动。`}
          {rest > 0 ? ` 之后还有 ${rest} 个智能 Profile 待确认。` : ''}
        </p>
        {mode === 'choose' ? (
          <label className="form-field">
            {prompt.mapped === undefined ? '这个网络还没有映射，选择要使用的静态 Profile（确认后保存映射）' : '改选静态 Profile（确认后更新映射）'}
            <select value={choice} onChange={(e) => setChoice(e.target.value)} disabled={busy} aria-label="静态 Profile" data-testid="network-choice">
              {staticNames.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {rows.length > 0 ? (
          <table className="slot-table" data-testid="network-slots">
            <thead>
              <tr>
                <th>槽位</th>
                <th>用于</th>
                <th>模型</th>
                <th>Provider</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.slot}>
                  <td className="mono">{r.slot}</td>
                  <td className="hint">{r.usedBy}</td>
                  <td className="mono">{r.model}</td>
                  <td className="mono">
                    {r.provider}
                    {r.viaDefault ? <span className="hint">（默认）</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={busy || !target} onClick={() => void confirm()} data-testid="network-confirm-ok">
            {mode === 'mapped' ? '使用此 Profile 继续' : '确认并继续'}
          </button>
          {mode === 'mapped' ? (
            <button type="button" className="btn" disabled={busy} onClick={() => setChanging(true)} data-testid="network-change">
              改选其他 Profile
            </button>
          ) : null}
          <button type="button" className="btn danger" disabled={busy} onClick={() => void cancel()} data-testid="network-cancel">
            取消并退出
          </button>
        </div>
      </div>
    </div>
  )
}
