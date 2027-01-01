import { useState } from 'react'
import { availabilityOf, formatHM, LOCAL_COMPUTE, queueOf, stoppedText, type ExclusiveRequest, type ResourceDef } from '@shared/resources'
import { grantOf } from '@shared/resourceGrants'
import { jointLabel, queuedRequestText } from '@shared/taskWait'
import { errMsg } from '../newProjectLogic'
import { buildResourcePatch, formOfDef, moveInQueue, queueHint, REQUEST_STATUS_LABEL, statusBarView, windowText, type ResourceForm } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useNow } from '../useNow'
import { useStore } from '../store'
import { MutexSettings } from './MutexSettings'
import { ConditionSettings } from './ConditionSettings'
import { AvailabilitySelect } from './AvailabilitySelect'
import { GrantLog, GrantNowButton, OpenCoordinatorButton } from './GrantControls'

/**
 * 设置 → 资源（TK-493，docs/requirements/resources.md §7）：资源列表、可独占期（可编辑，支持跨零点）、让出宽限与到期提醒、
 * 独占队列（取消 / 调整顺序）、最近 30 条历史、「立即结束独占」（二次确认）。数据来自主进程推送的快照，修改立即生效，不走底部保存栏。
 */
export function ResourceSettings(): React.JSX.Element {
  const snap = useResources((s) => s.snapshot)
  const now = useNow(15_000)
  if (!snap) return <div className="empty-hint">正在读取资源状态…</div>
  return (
    <div className="resource-settings" data-testid="resource-settings">
      {snap.grants?.active ? (
        <div className="resource-grant-bar" data-testid="resource-coordinator-bar">
          <span>独占和互斥资源由协调者决定什么时候给、先给谁。</span>
          <OpenCoordinatorButton />
        </div>
      ) : null}
      {snap.resources.map((def) => (
        <ResourceCard key={def.id} def={def} />
      ))}
      {snap.grants?.active ? <GrantLog log={snap.grants.log} now={now} /> : null}
      <History now={now} />
      <MutexSettings />
      <ConditionSettings />
    </div>
  )
}

function ResourceCard({ def }: { def: ResourceDef }): React.JSX.Element {
  const snap = useResources((s) => s.snapshot)
  const now = useNow(15_000)
  const projects = useStore((s) => s.projects)
  const nameOf = (slug: string): string => projects.find((p) => p.slug === slug)?.name ?? slug
  const state = snap?.states.find((s) => s.resource === def.id)
  const bar = statusBarView(snap, now, def.id)
  const hint = queueHint(snap, now, def.id)
  const queue = snap ? queueOf(snap.requests, def.id) : []
  const running = snap?.requests.find((r) => r.id === state?.request && state?.phase !== 'shared')

  return (
    <section className="settings-card resource-card" data-testid="resource-card" data-resource={def.id}>
      <header className="resource-card-head">
        <h4>{def.name}</h4>
        <span className="mono resource-id">{def.id}</span>
        <span className="resource-phase" data-testid="resource-phase" data-phase={state?.phase ?? 'shared'}>
          {state?.phase === 'exclusive' ? '独占中' : state?.phase === 'yielding' ? '让出中' : '共享'}
        </span>
      </header>
      {bar ? (
        <div className="resource-now" data-testid="resource-now">
          {bar.text}
        </div>
      ) : (
        <div className="resource-now dim">没有独占活动：任务按共享访问正常派单、合并与跑 e2e。</div>
      )}
      {hint ? (
        <div className="resource-hint" data-testid="resource-queue-hint">
          {hint}
        </div>
      ) : null}
      {running ? (
        <div className="dim">
          {state?.phase === 'exclusive' ? '持有者' : '让出给'}：{nameOf(running.project)} {running.task}（{running.id}）
        </div>
      ) : null}
      <DefForm def={def} />
      <Queue resource={def.id} queue={queue} nameOf={nameOf} />
      <EndNow resource={def.id} active={!!state && state.phase !== 'shared'} always={availabilityOf(def) === 'always'} />
    </section>
  )
}

function DefForm({ def }: { def: ResourceDef }): React.JSX.Element {
  const [form, setForm] = useState<ResourceForm>(() => formOfDef(def))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const coordinated = useResources((s) => s.snapshot?.grants?.active === true)
  // 定义在别处变了（另一个窗口保存、主进程更新）：表单没有未保存修改时跟着刷新（渲染期同步，不用 effect）
  const defKey = JSON.stringify(formOfDef(def))
  const [seenKey, setSeenKey] = useState(defKey)
  if (defKey !== seenKey) {
    setSeenKey(defKey)
    if (JSON.stringify(form) === seenKey || JSON.stringify(form) === defKey) setForm(formOfDef(def))
  }
  const built = buildResourcePatch(def, form)
  const dirty = 'patch' in built && Object.keys(built.patch).length > 0

  const setWindow = (i: number, patch: Partial<{ start: string; end: string }>): void => {
    setSaved(false)
    setForm((f) => ({ ...f, windows: f.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) }))
  }
  const save = async (): Promise<void> => {
    if (!('patch' in built)) return setError(built.error)
    setBusy(true)
    setError(null)
    try {
      await window.flagship.resourceUpdateDef(def.id, built.patch)
      setSaved(true)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="resource-form" data-testid="resource-form">
      {def.id === LOCAL_COMPUTE ? (
        <div className="resource-field">
          <span className="settings-label">独占时段</span>
          <AvailabilitySelect testId="resource-availability" />
          <span className="dim">随时：已批准的申请立刻排队执行；禁止：一直等到解除；固定时段：按下面的可独占期。修改立即生效，所有项目共用。</span>
          {coordinated ? (
            <span className="dim" data-testid="resource-hard-limit">
              独占时段是硬限制，协调者只能在时段内发放，不能越过。
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="resource-field">
        <span className="settings-label">可独占期</span>
        <div className="resource-windows">
          {form.windows.map((w, i) => (
            <div className="resource-window" key={i} data-testid="resource-window">
              <input type="time" value={w.start} onChange={(e) => setWindow(i, { start: e.target.value })} aria-label="开始时间" data-testid="resource-window-start" />
              <span>–</span>
              <input type="time" value={w.end} onChange={(e) => setWindow(i, { end: e.target.value })} aria-label="结束时间" data-testid="resource-window-end" />
              <span className="dim">{w.end && w.start ? windowText(w) : ''}</span>
              {form.windows.length > 1 ? (
                <button type="button" className="btn" onClick={() => setForm((f) => ({ ...f, windows: f.windows.filter((_, j) => j !== i) }))} aria-label="删除这个可独占期">
                  删除
                </button>
              ) : null}
            </div>
          ))}
          <button type="button" className="btn" onClick={() => setForm((f) => ({ ...f, windows: [...f.windows, { start: '22:00', end: '06:00' }] }))}>
            + 添加可独占期
          </button>
        </div>
        {availabilityOf(def) !== 'window' ? <span className="dim" data-testid="resource-windows-inactive">当前独占时段不是「固定时段」，下面的可独占期暂不生效。</span> : null}
        <span className="dim">结束时间不晚于开始时间表示跨零点（如 20:00–次日 08:00）；可独占期之外不会授权独占。</span>
      </div>
      <label className="resource-field">
        <span className="settings-label">让出宽限（分钟）</span>
        <input value={form.preemptGraceMin} inputMode="numeric" onChange={(e) => (setSaved(false), setForm((f) => ({ ...f, preemptGraceMin: e.target.value })))} data-testid="resource-grace" />
        <span className="dim">进入让出后最多等这么久，仍没停下的会话会被中断当前一轮（不结束进程）。</span>
      </label>
      <label className="resource-field">
        <span className="settings-label">到期提醒（分钟）</span>
        <input value={form.expiryWarnMin} inputMode="numeric" onChange={(e) => (setSaved(false), setForm((f) => ({ ...f, expiryWarnMin: e.target.value })))} data-testid="resource-expiry" />
        <span className="dim">可独占期结束前这么久，提醒持有独占锁的 worker 收尾。</span>
      </label>
      {'error' in built ? <div className="form-error" data-testid="resource-form-error">{built.error}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      <div className="resource-form-actions">
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()} data-testid="resource-save">
          保存
        </button>
        {saved ? <span className="dim" data-testid="resource-saved">已保存，立即生效</span> : null}
      </div>
    </div>
  )
}

function Queue({ resource, queue, nameOf }: { resource: string; queue: readonly ExclusiveRequest[]; nameOf: (slug: string) => string }): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const run = (fn: () => Promise<unknown>): void => {
    setError(null)
    fn().catch((e: unknown) => setError(errMsg(e)))
  }
  const ids = queue.map((r) => r.id)
  const snap = useResources((s) => s.snapshot)
  const now = useNow(15_000)
  const active = snap?.grants?.active === true
  // 由协调者安排时，待批准和已发放的申请也列出来（不能调整顺序）
  const others = active ? (snap?.requests ?? []).filter((r) => r.resource === resource && (r.status === 'pending' || r.status === 'running')) : []
  const statusOf = (r: ExclusiveRequest): string =>
    snap && (active || stoppedText(snap, r.project)) ? queuedRequestText(r, snap, now) : `${REQUEST_STATUS_LABEL[r.status]}${r.notBefore ? `（${new Date(r.notBefore).toLocaleDateString()} 起）` : ''}`
  return (
    <div className="resource-queue" data-testid="resource-queue">
      <span className="settings-label">独占队列</span>
      {others.length > 0 ? (
        <ul className="resource-queue-list">
          {others.map((r) => (
            <li key={r.id} data-testid="resource-grant-item" data-request={r.id}>
              <span className="mono">{r.id}</span>
              <span>
                {nameOf(r.project)} {r.task}
              </span>
              <span className="dim">{r.status === 'pending' ? '等你批准' : r.handback ? '释放中，之后一起申请' : '已发放'}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {queue.length === 0 ? (
        <div className="dim">队列是空的。独占申请经用户批准后在这里排队，按批准时间执行。</div>
      ) : (
        <ol className="resource-queue-list">
          {queue.map((r, i) => (
            <li key={r.id} data-testid="resource-queue-item" data-request={r.id}>
              <span className="mono">{r.id}</span>
              <span>
                {nameOf(r.project)} {r.task}
              </span>
              {snap && r.joint ? <span data-testid="resource-queue-joint">联合申请：{jointLabel(r, snap)}</span> : null}
              <span className="dim" data-testid="resource-queue-status">
                {statusOf(r)}
              </span>
              <span className="resource-queue-actions">
                <GrantNowButton entry={grantOf(snap?.grants, r.id)} />
                <button type="button" className="btn" disabled={i === 0} onClick={() => run(() => window.flagship.resourceReorder(resource, moveInQueue(ids, r.id, -1)))} aria-label={`上移 ${r.id}`}>
                  ↑
                </button>
                <button type="button" className="btn" disabled={i === queue.length - 1} onClick={() => run(() => window.flagship.resourceReorder(resource, moveInQueue(ids, r.id, 1)))} aria-label={`下移 ${r.id}`}>
                  ↓
                </button>
                <button type="button" className="btn" onClick={() => run(() => window.flagship.resourceCancel(r.id))} data-testid="resource-queue-cancel">
                  取消申请
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
    </div>
  )
}

function EndNow({ resource, active, always }: { resource: string; active: boolean; always: boolean }): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const end = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.resourceEndNow(resource)
      setConfirming(false)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="resource-endnow">
      {confirming ? (
        <div className="resource-endnow-confirm" role="alertdialog" data-testid="resource-endnow-confirm">
          <span>
            确定立即结束独占？持有独占锁的任务会被中断，{always ? '独占时段会自动切到「禁止」' : '队列顺延到下一个可独占期'}，其他任务恢复共享。
          </span>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void end()} data-testid="resource-endnow-yes">
            确认结束
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
            取消
          </button>
        </div>
      ) : (
        <button type="button" className="btn danger" disabled={!active} onClick={() => setConfirming(true)} data-testid="resource-endnow">
          立即结束独占
        </button>
      )}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
    </div>
  )
}

function History({ now }: { now: number }): React.JSX.Element {
  const history = useResources((s) => s.snapshot?.history ?? [])
  const rows = history.filter((h) => h.resource === LOCAL_COMPUTE).slice().reverse()
  return (
    <section className="settings-card resource-history" data-testid="resource-history">
      <h4>最近历史</h4>
      {rows.length === 0 ? (
        <div className="dim">还没有记录。</div>
      ) : (
        <ul>
          {rows.slice(0, 30).map((h, i) => (
            <li key={`${h.at}-${i}`}>
              <span className="mono dim">{historyTime(h.at, now)}</span> {h.text}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function historyTime(iso: string, now: number): string {
  const ms = Date.parse(iso)
  const d = new Date(ms)
  const sameDay = new Date(now).toDateString() === d.toDateString()
  return sameDay ? formatHM(ms) : `${d.getMonth() + 1}/${d.getDate()} ${formatHM(ms)}`
}
