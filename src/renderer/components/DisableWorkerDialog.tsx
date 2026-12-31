import { occupiesWorker } from '@flagship/board-core'
import { useState } from 'react'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { disablePresets, parseCustomUntil, toLocalInput, type DisablePreset } from '../workerDisableLogic'

/**
 * 临时禁用 worker 对话框（TK-215）：可填原因与自动恢复时间；禁用后不再接受派单，手上的任务做完后下线（没有任务则立即下线）。
 */
export function DisableWorkerDialog(): React.JSX.Element | null {
  const role = useStore((s) => s.disableDialog)
  const close = useStore((s) => s.closeDisableDialog)
  const tasks = useStore((s) => s.tasks)
  const sessions = useStore((s) => s.sessions)
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [presetKey, setPresetKey] = useState<DisablePreset['key']>('none')
  const [custom, setCustom] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!role) return null
  const name = sessions.find((s) => s.role === role)?.name ?? role
  const own = tasks.filter((t) => t.assignee === name && occupiesWorker(t)).map((t) => t.id)
  const now = new Date()
  const presets = disablePresets(now)

  const submit = async (): Promise<void> => {
    let until: string | undefined
    if (presetKey === 'custom') {
      const r = parseCustomUntil(custom, now)
      if ('error' in r) return setError(r.error)
      until = r.until
    } else until = presets.find((p) => p.key === presetKey)?.until
    setBusy(true)
    setError(null)
    try {
      await window.flagship.setWorkerDisabled(role, { disabled: true, ...(until ? { until } : {}), ...(reason.trim() ? { reason: reason.trim() } : {}) })
      await refreshBoard()
      close()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label={`临时禁用 ${name}`} data-testid="disable-worker-dialog">
        <h3>临时禁用 {name}</h3>
        <p className="hint">
          禁用后立即不再接受派单；{own.length > 0 ? `它手上的任务（${own.join('、')}）做完后再下线` : '它手上没有任务，会立即下线'}。期间不会被自动拉起。
        </p>
        <label className="form-field">
          自动恢复时间
          <select value={presetKey} onChange={(e) => setPresetKey(e.target.value as DisablePreset['key'])} aria-label="自动恢复时间">
            {presets.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        {presetKey === 'custom' ? <input type="datetime-local" value={custom} min={toLocalInput(now)} onChange={(e) => setCustom(e.target.value)} aria-label="自定义恢复时间" /> : null}
        <label className="form-field">
          原因（可选）
          <input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="例如：额度不够 / 换模型调试" aria-label="禁用原因" />
        </label>
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>
            禁用
          </button>
          <button type="button" className="btn" disabled={busy} onClick={close}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
