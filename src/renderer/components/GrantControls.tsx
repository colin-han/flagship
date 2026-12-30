import { useState } from 'react'
import { canGrantNow, grantLogRows, type GrantEntry, type GrantLogEntry } from '@shared/resourceGrants'
import { formatHM, LOCAL_COMPUTE, type ResourceSnapshot } from '@shared/resources'
import { mutexNames } from '@shared/taskWait'
import { useCoordinator } from '../coordinatorStore'
import { errMsg } from '../newProjectLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'

/** 「由协调者安排资源」打开后资源面板里的操作与记录（D-147）。 */
export function OpenCoordinatorButton(): React.JSX.Element {
  return (
    <button type="button" className="btn small" onClick={() => useCoordinator.getState().focusInput()} data-testid="resource-open-coordinator">
      打开协调者对话
    </button>
  )
}

function confirmText(e: GrantEntry, snap: ResourceSnapshot | null): string {
  if (e.kind !== 'exclusive') return `现在就把 ${mutexNames(e.resources, snap)} 给 ${e.task}？`
  const what = e.joint ? `本机独占和${mutexNames(e.resources.filter((id) => id !== LOCAL_COMPUTE), snap)}一起给 ${e.task}` : `独占给 ${e.task}`
  return `现在就把${what}？本机其他任务会停下。`
}

export function GrantNowButton({ entry }: { entry: GrantEntry | undefined }): React.JSX.Element | null {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const snap = useResources((s) => s.snapshot)
  if (!entry || !canGrantNow(entry)) return null
  const give = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.resourceGrantNow(entry.key)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }
  return (
    <>
      {confirming ? (
        <span className="resource-grant-confirm" role="alertdialog" data-testid="resource-grant-confirm">
          <span>{confirmText(entry, snap)}</span>
          <button type="button" className="btn small primary" disabled={busy} onClick={() => void give()} data-testid="resource-grant-yes">
            确认
          </button>
          <button type="button" className="btn small" disabled={busy} onClick={() => setConfirming(false)}>
            取消
          </button>
        </span>
      ) : (
        <button type="button" className="btn" onClick={() => setConfirming(true)} data-testid="resource-grant-now">
          现在就给
        </button>
      )}
      {error ? (
        <span className="form-error" role="alert" data-testid="resource-grant-error">
          {error}
        </span>
      ) : null}
    </>
  )
}

export function GrantLog({ log, now }: { log: readonly GrantLogEntry[]; now: number }): React.JSX.Element {
  const projects = useStore((s) => s.projects)
  const rows = grantLogRows(log)
  const time = (iso: string): string => {
    const d = new Date(iso)
    const hm = formatHM(d.getTime())
    return d.toDateString() === new Date(now).toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
  }
  return (
    <section className="settings-card resource-history" data-testid="resource-grant-log">
      <h4>最近的决定</h4>
      {rows.length === 0 ? (
        <div className="dim">还没有记录。</div>
      ) : (
        <table className="resource-grant-log">
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.at}-${i}`} data-testid="resource-grant-row">
                <td className="mono dim">{time(r.at)}</td>
                <td>
                  {projects.find((p) => p.slug === r.project)?.name ?? r.project} {r.task}
                </td>
                <td>{r.result}</td>
                <td className="dim">{r.reason}</td>
                <td className="dim">{r.by}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
