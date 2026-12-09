import { useEffect, useState } from 'react'
import { DIRTY_KIND_LABEL, QUARANTINE_KEEP, type IntegrationDirtyView, type QuarantineBatch } from '@shared/integrationDirty'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'

const sizeText = (n: number | undefined): string => (n === undefined ? '—' : n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1024 / 1024).toFixed(1)}MB`)
const timeText = (iso: string | undefined): string => (iso ? iso.replace('T', ' ').slice(0, 19) : '—')

/**
 * 集成目录隔离区（TK-487 / D-102）：显示不干净的文件明细；有未跟踪文件时可「移到隔离区」（先确认，列出将移动的文件）；
 * 隔离区的批次可「恢复」（原处已有同名文件则报错，不覆盖）。已跟踪文件的改动、正在合并、不在主工作分支时只显示明细与建议。
 */
export function QuarantineDialog(): React.JSX.Element | null {
  const open = useStore((s) => s.quarantineDialog)
  return open ? <QuarantineBody /> : null
}

function QuarantineBody(): React.JSX.Element {
  const close = useStore((s) => s.closeQuarantineDialog)
  const [view, setView] = useState<IntegrationDirtyView | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)

  const load = async (): Promise<void> => {
    try {
      setView(await window.flagship.integrationDirtyView())
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }

  useEffect(() => {
    window.flagship.integrationDirtyView().then(setView).catch((e: unknown) => setError(errMsg(e)))
  }, [])

  const detail = view?.detail

  const move = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.integrationQuarantine()
      setInfo(`已移到隔离区（批次 ${r.batch.id}，${r.batch.entries.length} 个文件）${r.clean ? '；集成目录已干净，已通知 reviewer 继续合并' : '；集成目录仍有其他改动'}`)
      setConfirming(false)
      await load()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const restore = async (b: QuarantineBatch): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.integrationRestore(b.id)
      setInfo(`已恢复批次 ${r.id} 的 ${r.entries.length} 个文件`)
      await load()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal quarantine-dialog" role="dialog" aria-label="集成目录隔离区" data-testid="quarantine-dialog">
        <h3>集成目录隔离区</h3>
        {!view && !error ? <p className="hint">读取中…</p> : null}
        {view && !detail ? <p className="hint" data-testid="quarantine-clean">集成目录是干净的。</p> : null}
        {detail ? (
          <>
            <p className="hint mono">
              {detail.dir}（分支 {detail.branch || '游离 HEAD'}）共 {detail.total} 项：未跟踪 {detail.untrackedCount}、已跟踪的改动 {detail.trackedCount}
            </p>
            <table className="quarantine-items" data-testid="quarantine-items">
              <thead>
                <tr>
                  <th>路径</th>
                  <th>状态</th>
                  <th>大小</th>
                  <th>修改时间</th>
                </tr>
              </thead>
              <tbody>
                {detail.items.map((it) => (
                  <tr key={`${it.kind}:${it.path}`} data-testid="quarantine-item">
                    <td className="mono">{it.from ? `${it.from} → ${it.path}` : it.path}</td>
                    <td>{DIRTY_KIND_LABEL[it.kind]}</td>
                    <td>{sizeText(it.size)}</td>
                    <td>{timeText(it.mtime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {detail.extra > 0 ? <p className="hint">还有 {detail.extra} 项</p> : null}
            {detail.advice ? <p className="hint" data-testid="quarantine-advice">{detail.advice}</p> : null}
            {confirming ? (
              <div className="quarantine-confirm" data-testid="quarantine-confirm-box">
                <p>将把以下 {detail.untracked.length} 个未跟踪文件移到隔离区（可在这里恢复；已跟踪文件的改动不会动）：</p>
                <ul className="mono">
                  {detail.untracked.slice(0, 50).map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                  {detail.untracked.length > 50 ? <li>… 还有 {detail.untracked.length - 50} 个</li> : null}
                </ul>
                <div className="row actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
                    取消
                  </button>
                  <button type="button" className="btn primary" disabled={busy} data-testid="quarantine-confirm" onClick={() => void move()}>
                    确认移到隔离区
                  </button>
                </div>
              </div>
            ) : detail.canQuarantine ? (
              <div className="row actions">
                <button type="button" className="btn" disabled={busy} data-testid="quarantine-move" onClick={() => setConfirming(true)}>
                  移到隔离区…
                </button>
              </div>
            ) : null}
          </>
        ) : null}
        {view ? (
          <>
            <h4>隔离区批次（只保留最近 {QUARANTINE_KEEP} 批）</h4>
            {view.batches.length === 0 ? <p className="hint">（空）</p> : null}
            <ul className="quarantine-batches" data-testid="quarantine-batches">
              {view.batches.map((b) => (
                <li key={b.id} data-testid="quarantine-batch">
                  <span className="mono">{b.id}</span> · {b.entries.length} 个文件 · {timeText(b.movedAt)}
                  <span className="hint">（{b.entries.slice(0, 3).map((e) => e.path).join('、')}{b.entries.length > 3 ? ' 等' : ''}）</span>
                  <button type="button" className="btn" disabled={busy} data-testid={`quarantine-restore-${b.id}`} onClick={() => void restore(b)}>
                    恢复
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {info ? <div className="hint" data-testid="quarantine-info">{info}</div> : null}
        {error ? <div className="form-error" data-testid="quarantine-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" onClick={close} data-testid="quarantine-close">
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
