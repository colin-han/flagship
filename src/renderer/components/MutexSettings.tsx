import { useState } from 'react'
import { formatDuration, waiterKey, type MutexCheckResult, type MutexView } from '@shared/mutexResources'
import { formatHM } from '@shared/resources'
import { errMsg } from '../newProjectLogic'
import { buildMutexInput, checkResultText, emptyMutexForm, formOfMutex, mutexDeleteBlockReason, mutexFormDirty, type MutexForm } from '../mutexLogic'
import { moveInQueue } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useNow } from '../useNow'
import { useStore } from '../store'
import { grantOf, grantText } from '@shared/resourceGrants'
import { NOT_RUNNING_QUEUE_TEXT } from '@shared/resources'
import { GrantNowButton } from './GrantControls'

/**
 * 设置 → 资源里的互斥资源（D-119，TK-545，docs/requirements/mutex-resources.md §5）：新建、编辑、删除，
 * 占用检查命令与试运行，当前使用者、等待队列（可调整顺序）、最近记录、强制释放（二次确认）。修改立即生效。
 */
export function MutexSettings(): React.JSX.Element {
  const mutexes = useResources((s) => s.snapshot?.mutexes ?? [])
  const [creating, setCreating] = useState(false)
  return (
    <div className="mutex-settings" data-testid="mutex-settings">
      <div className="mutex-head">
        <h4>互斥资源</h4>
        {creating ? null : (
          <button type="button" className="btn" onClick={() => setCreating(true)} data-testid="mutex-new">
            + 新建互斥资源
          </button>
        )}
      </div>
      <div className="mutex-note">同一时间只能有一个任务使用的东西（例如一整套本地服务）。本机所有项目共用，使用时不需要批准。</div>
      {creating ? <CreateCard onClose={() => setCreating(false)} /> : null}
      {mutexes.length === 0 && !creating ? <div className="mutex-note" data-testid="mutex-empty">还没有互斥资源。</div> : null}
      {mutexes.map((v) => (
        <MutexCard key={v.id} v={v} />
      ))}
    </div>
  )
}

function CreateCard({ onClose }: { onClose: () => void }): React.JSX.Element {
  const [form, setForm] = useState<MutexForm>(emptyMutexForm)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const create = async (): Promise<void> => {
    const built = buildMutexInput(form)
    if ('error' in built) return setError(built.error)
    setBusy(true)
    setError(null)
    try {
      await window.flagship.mutexCreate(built.input)
      onClose()
    } catch (e) {
      setError(errMsg(e))
      setBusy(false)
    }
  }
  return (
    <section className="settings-card resource-card" data-testid="mutex-create">
      <h4>新建互斥资源</h4>
      <Fields
        form={form}
        onChange={(f) => {
          setError(null)
          setForm(f)
        }}
      />
      {error ? <div className="form-error" role="alert" data-testid="mutex-error">{error}</div> : null}
      <div className="resource-form-actions">
        <button type="button" className="btn primary" disabled={busy} onClick={() => void create()} data-testid="mutex-create-save">
          创建
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          取消
        </button>
      </div>
    </section>
  )
}

function Fields({ form, onChange }: { form: MutexForm; onChange: (f: MutexForm) => void }): React.JSX.Element {
  const [result, setResult] = useState<{ command: string; value: MutexCheckResult } | null>(null)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const command = form.checkCommand.trim()
  const test = async (): Promise<void> => {
    setTesting(true)
    setError(null)
    setResult(null)
    try {
      setResult({ command, value: await window.flagship.mutexTestCheck(command) })
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setTesting(false)
    }
  }
  const set = (patch: Partial<MutexForm>): void => onChange({ ...form, ...patch })
  return (
    <div className="mutex-fields">
      <label className="resource-field">
        <span className="settings-label">名称</span>
        <input value={form.name} maxLength={40} onChange={(e) => set({ name: e.target.value })} data-testid="mutex-name" />
      </label>
      <label className="resource-field">
        <span className="settings-label">使用说明</span>
        <textarea value={form.usage} rows={3} maxLength={4000} onChange={(e) => set({ usage: e.target.value })} data-testid="mutex-usage" />
        <span className="dim">怎么启动、怎么关闭；授予时原样发给 worker。</span>
      </label>
      <label className="resource-field">
        <span className="settings-label">占用提醒时长（分钟）</span>
        <input value={form.remindAfterMin} inputMode="numeric" onChange={(e) => set({ remindAfterMin: e.target.value })} data-testid="mutex-remind" />
        <span className="dim">占用超过这么久提醒 worker，再过 1 小时仍未释放就通知你。</span>
      </label>
      <div className="resource-field">
        <span className="settings-label">占用检查命令（选填）</span>
        <textarea className="mono" value={form.checkCommand} rows={2} maxLength={2000} spellCheck={false} onChange={(e) => set({ checkCommand: e.target.value })} aria-label="占用检查命令" data-testid="mutex-command" />
        <span className="dim">授予前在本机运行。退出码 0 = 空闲；1 = 占用（输出的第一行作为说明）；其他退出码或超过 10 秒 = 检查失败。</span>
        <div className="resource-form-actions">
          <button type="button" className="btn" disabled={!command || testing} onClick={() => void test()} data-testid="mutex-test">
            {testing ? '运行中…' : '试运行'}
          </button>
          {result && result.command === command ? (
            <span className="mutex-test-result" data-status={result.value.status} role="status" data-testid="mutex-test-result">
              {checkResultText(result.value)}
            </span>
          ) : null}
        </div>
        {error ? <div className="form-error" role="alert">{error}</div> : null}
      </div>
    </div>
  )
}

function MutexCard({ v }: { v: MutexView }): React.JSX.Element {
  const [form, setForm] = useState<MutexForm>(() => formOfMutex(v))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // 定义在别处变了：表单没有未保存修改时跟着刷新（渲染期同步，不用 effect）
  const defKey = JSON.stringify(formOfMutex(v))
  const [seenKey, setSeenKey] = useState(defKey)
  if (defKey !== seenKey) {
    setSeenKey(defKey)
    if (JSON.stringify(form) === seenKey) setForm(formOfMutex(v))
  }
  const blocked = mutexDeleteBlockReason(v)
  const dirty = mutexFormDirty(v, form)

  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      return true
    } catch (e) {
      setError(errMsg(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const save = async (): Promise<void> => {
    const built = buildMutexInput(form)
    if ('error' in built) return setError(built.error)
    if (await run(() => window.flagship.mutexUpdate(v.id, built.input))) {
      setForm({ ...built.input, remindAfterMin: String(built.input.remindAfterMin) })
      setSaved(true)
    }
  }

  return (
    <section className="settings-card resource-card" data-testid="mutex-card" data-resource={v.id}>
      <header className="resource-card-head">
        <h4>{v.name}</h4>
        <span className="mono resource-id">{v.id}</span>
        <span className="resource-phase" data-testid="mutex-status" data-phase={v.holder ? 'exclusive' : 'shared'}>
          {v.holder ? '使用中' : '空闲'}
        </span>
      </header>
      <Holder v={v} />
      <Queue v={v} />
      <Fields
        form={form}
        onChange={(f) => {
          setSaved(false)
          setError(null)
          setForm(f)
        }}
      />
      {error ? <div className="form-error" role="alert" data-testid="mutex-error">{error}</div> : null}
      <div className="resource-form-actions">
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()} data-testid="mutex-save">
          保存
        </button>
        {saved && !dirty ? <span className="dim">已保存，立即生效</span> : null}
        <span className="mutex-spacer" />
        {deleting && !blocked ? (
          <span className="resource-endnow-confirm" role="alertdialog">
            <span>确定删除「{v.name}」？</span>
            <button type="button" className="btn danger" disabled={busy} onClick={() => void run(() => window.flagship.mutexRemove(v.id))} data-testid="mutex-delete-yes">
              确认删除
            </button>
            <button type="button" className="btn" onClick={() => setDeleting(false)}>
              取消
            </button>
          </span>
        ) : (
          <button type="button" className="btn danger" disabled={!!blocked} title={blocked ?? undefined} onClick={() => setDeleting(true)} data-testid="mutex-delete">
            删除
          </button>
        )}
      </div>
      {blocked ? <div className="mutex-note" data-testid="mutex-delete-blocked">不能删除：{blocked}</div> : null}
      <Recent resource={v.id} />
    </section>
  )
}

function useProjectName(): (slug: string) => string {
  const projects = useStore((s) => s.projects)
  return (slug) => projects.find((p) => p.slug === slug)?.name ?? slug
}

function Holder({ v }: { v: MutexView }): React.JSX.Element {
  const now = useNow(15_000)
  const nameOf = useProjectName()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const force = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.mutexForceRelease(v.id)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }
  const h = v.holder
  return (
    <div className="mutex-holder">
      {h ? (
        <div className="resource-now" data-testid="mutex-holder">
          {nameOf(h.project)} {h.task} 正在使用（{h.worker}），已用 {formatDuration(now - Date.parse(h.acquiredAt))}
        </div>
      ) : (
        <div className="mutex-note">现在没有任务使用。</div>
      )}
      {v.lastCheck && v.lastCheck.status !== 'idle' ? (
        <div className="resource-hint" data-testid="mutex-last-check">
          最近一次占用检查（{formatHM(Date.parse(v.lastCheck.at))}）：{checkResultText(v.lastCheck)}
        </div>
      ) : null}
      {h && !confirming ? (
        <button type="button" className="btn danger mutex-force" onClick={() => setConfirming(true)} data-testid="mutex-force">
          强制释放
        </button>
      ) : null}
      {h && confirming ? (
        <div className="resource-endnow-confirm" role="alertdialog" data-testid="mutex-force-confirm">
          <span>确定强制释放？只是收回使用权，不会关掉正在运行的服务，需要时请自行停止。</span>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void force()} data-testid="mutex-force-yes">
            确认释放
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
            取消
          </button>
        </div>
      ) : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
    </div>
  )
}

function Queue({ v }: { v: MutexView }): React.JSX.Element | null {
  const nameOf = useProjectName()
  const [error, setError] = useState<string | null>(null)
  const grants = useResources((s) => s.snapshot?.grants)
  const requests = useResources((s) => s.snapshot?.requests)
  const stopped = useResources((s) => s.snapshot?.stopped)
  const jointOf = (w: { project: string; task: string }): string | undefined =>
    requests?.find((r) => r.project === w.project && r.task === w.task && r.joint?.mutexes.includes(v.id) && (r.status === 'approved' || r.status === 'suspended' || r.handback))?.id
  if (v.queue.length === 0) return null
  const keys = v.queue.map(waiterKey)
  const move = (key: string, delta: -1 | 1): void => {
    setError(null)
    window.flagship.mutexReorder(v.id, moveInQueue(keys, key, delta)).catch((e: unknown) => setError(errMsg(e)))
  }
  return (
    <div className="resource-queue" data-testid="mutex-queue">
      <span className="settings-label">等待队列</span>
      <ol className="resource-queue-list">
        {v.queue.map((w, i) => (
          <li key={waiterKey(w)} data-testid="mutex-queue-item">
            <span>
              {nameOf(w.project)} {w.task}
            </span>
            <span className="dim">{w.priority}</span>
            {jointOf(w) ? (
              <span className="dim" data-testid="mutex-queue-joint">
                和本机独占一起申请（{jointOf(w)}）
              </span>
            ) : null}
            {stopped?.includes(w.project) ? (
              <span className="dim" data-testid="mutex-queue-status">
                {NOT_RUNNING_QUEUE_TEXT}
              </span>
            ) : grantOf(grants, waiterKey(w)) ? (
              <span className="dim" data-testid="mutex-queue-status">
                {grantText(grantOf(grants, waiterKey(w))) ?? '已同意，等发放'}
              </span>
            ) : null}
            <span className="resource-queue-actions">
              <GrantNowButton entry={grantOf(grants, waiterKey(w))} />
              <button type="button" className="btn" disabled={i === 0} onClick={() => move(waiterKey(w), -1)} aria-label={`上移 ${w.task}`}>
                ↑
              </button>
              <button type="button" className="btn" disabled={i === v.queue.length - 1} onClick={() => move(waiterKey(w), 1)} aria-label={`下移 ${w.task}`}>
                ↓
              </button>
            </span>
          </li>
        ))}
      </ol>
      {error ? <div className="form-error" role="alert">{error}</div> : null}
    </div>
  )
}

function Recent({ resource }: { resource: string }): React.JSX.Element {
  const history = useResources((s) => s.snapshot?.history ?? [])
  const rows = history.filter((h) => h.resource === resource).slice(-30).reverse()
  return (
    <details className="card-sub resource-history" data-testid="mutex-history">
      <summary>最近记录（{rows.length}）</summary>
      {rows.length === 0 ? (
        <div className="dim">还没有记录。</div>
      ) : (
        <ul>
          {rows.map((h, i) => (
            <li key={`${h.at}-${i}`}>
              <span className="mono dim">{new Date(h.at).toLocaleDateString()} {formatHM(Date.parse(h.at))}</span> {h.text}
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}
