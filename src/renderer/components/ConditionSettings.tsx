import { useState } from 'react'
import { CONDITION_USAGE_MAX, DEFAULT_CONDITION_INTERVAL_SEC, type ConditionInput, type ConditionCheckResult, type ConditionView } from '@shared/conditionResources'
import { formatHM } from '@shared/resources'
import { errMsg } from '../newProjectLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'

/**
 * 设置 → 资源里的条件资源（D-136，docs/requirements/condition-resources.md §5）：新建、编辑、删除、试运行、立即检查，
 * 批准或拒绝 Architect 提交的脚本。
 */
export function ConditionSettings(): React.JSX.Element {
  const conditions = useResources((s) => s.snapshot?.conditions ?? [])
  const [creating, setCreating] = useState(false)
  return (
    <div className="mutex-settings" data-testid="condition-settings">
      <div className="mutex-head">
        <h4>条件资源</h4>
        {creating ? null : (
          <button type="button" className="btn" onClick={() => setCreating(true)} data-testid="condition-new">
            + 新建条件资源
          </button>
        )}
      </div>
      <div className="mutex-note">由检查脚本判断现在能不能用的外部条件（例如 VPN）。不可用时，依赖它且还没开工的任务自动挂起，恢复后自动继续。本机所有项目共用。</div>
      {creating ? <CreateCard onClose={() => setCreating(false)} /> : null}
      {conditions.length === 0 && !creating ? <div className="mutex-note" data-testid="condition-empty">还没有条件资源。</div> : null}
      {conditions.map((v) => (
        <ConditionCard key={v.id} v={v} />
      ))}
    </div>
  )
}

interface Form {
  name: string
  script: string
  intervalSec: string
  usage: string
}

const formOf = (v: ConditionView): Form => ({ name: v.name, script: v.script ?? '', intervalSec: String(v.intervalSec), usage: v.usage ?? '' })

/** 定义变了：用户没改过的项跟着刷新，改过的保留 */
function follow(form: Form, seen: Form, next: Form): Form {
  const out = { ...next }
  for (const k of Object.keys(next) as (keyof Form)[]) if (form[k] !== seen[k]) out[k] = form[k]
  return out
}

function inputOf(f: Form): (ConditionInput & { script: string }) | string {
  const intervalSec = Number(f.intervalSec)
  if (!f.name.trim()) return '请填写名称'
  if (!f.script.trim()) return '请填写检查脚本'
  if (!Number.isInteger(intervalSec) || intervalSec < 10 || intervalSec > 3600) return '检查间隔应为 10–3600 秒的整数'
  return { name: f.name.trim(), script: f.script.trim(), intervalSec, usage: f.usage }
}

const resultText = (r: ConditionCheckResult): string => `${r.ok ? '可用' : r.failed ? '脚本无法执行' : '不可用'}${r.detail ? `：${r.detail}` : ''}`

function useAction(): { busy: boolean; error: string | null; setError: (e: string | null) => void; run: (fn: () => Promise<unknown>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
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
  return { busy, error, setError, run }
}

function Fields({ form, onChange }: { form: Form; onChange: (f: Form) => void }): React.JSX.Element {
  const [result, setResult] = useState<{ script: string; value: ConditionCheckResult } | null>(null)
  const { busy, error, run } = useAction()
  const script = form.script.trim()
  const set = (patch: Partial<Form>): void => onChange({ ...form, ...patch })
  return (
    <div className="mutex-fields">
      <label className="resource-field">
        <span className="settings-label">名称</span>
        <input value={form.name} maxLength={40} onChange={(e) => set({ name: e.target.value })} data-testid="condition-name" />
      </label>
      <label className="resource-field">
        <span className="settings-label">检查间隔（秒）</span>
        <input value={form.intervalSec} inputMode="numeric" onChange={(e) => set({ intervalSec: e.target.value })} data-testid="condition-interval" />
        <span className="dim">只在有未完成的任务依赖它时检查；连续 2 次结果相同才切换状态。</span>
      </label>
      <label className="resource-field">
        <span className="settings-label">什么任务需要它（选填）</span>
        <textarea value={form.usage} rows={2} maxLength={CONDITION_USAGE_MAX} placeholder="没有填写" onChange={(e) => set({ usage: e.target.value })} data-testid="condition-usage" />
        <span className="dim">建任务和开工时展示给会话看，提醒它们声明依赖。只改这里不用重新批准脚本。</span>
      </label>
      <div className="resource-field">
        <span className="settings-label">检查脚本</span>
        <textarea className="mono" value={form.script} rows={3} maxLength={8000} spellCheck={false} onChange={(e) => set({ script: e.target.value })} aria-label="检查脚本" data-testid="condition-script" />
        <span className="dim">在本机用 bash 运行。退出码 0 = 可用，其他或超过 10 秒 = 不可用；输出的第一行作为说明。用的是 app 的环境变量，代理设置可能与会话不同。</span>
        <div className="resource-form-actions">
          <button type="button" className="btn" disabled={!script || busy} onClick={() => void run(async () => setResult({ script, value: await window.flagship.conditionTest(script) }))} data-testid="condition-test">
            {busy ? '运行中…' : '试运行'}
          </button>
          {result && result.script === script ? (
            <span className="mutex-test-result" role="status" data-testid="condition-test-result">
              {resultText(result.value)}
            </span>
          ) : null}
        </div>
        {error ? <div className="form-error" role="alert">{error}</div> : null}
      </div>
    </div>
  )
}

function CreateCard({ onClose }: { onClose: () => void }): React.JSX.Element {
  const [form, setForm] = useState<Form>({ name: '', script: '', intervalSec: String(DEFAULT_CONDITION_INTERVAL_SEC), usage: '' })
  const { busy, error, setError, run } = useAction()
  const create = async (): Promise<void> => {
    const input = inputOf(form)
    if (typeof input === 'string') return setError(input)
    if (await run(() => window.flagship.conditionCreate(input))) onClose()
  }
  return (
    <section className="settings-card resource-card" data-testid="condition-create">
      <h4>新建条件资源</h4>
      <Fields form={form} onChange={setForm} />
      {error ? <div className="form-error" role="alert" data-testid="condition-error">{error}</div> : null}
      <div className="resource-form-actions">
        <button type="button" className="btn primary" disabled={busy} onClick={() => void create()} data-testid="condition-create-save">
          创建
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          取消
        </button>
      </div>
    </section>
  )
}

const STATUS = { unknown: '未检查', available: '可用', unavailable: '不可用' } as const

const timeText = (iso: string): string => `${new Date(iso).toLocaleDateString()} ${formatHM(Date.parse(iso))}`

function ConditionCard({ v }: { v: ConditionView }): React.JSX.Element {
  const [form, setForm] = useState<Form>(() => formOf(v))
  const [deleting, setDeleting] = useState(false)
  const { busy, error, setError, run } = useAction()
  const projects = useStore((s) => s.projects)
  const history = useResources((s) => s.snapshot?.history ?? []).filter((h) => h.resource === v.id).slice(-10).reverse()
  // 定义在别处变了（批准了新脚本）：没有未保存修改时跟着刷新
  const defKey = JSON.stringify(formOf(v))
  const [seenKey, setSeenKey] = useState(defKey)
  if (defKey !== seenKey) {
    setSeenKey(defKey)
    setForm(follow(form, JSON.parse(seenKey) as Form, formOf(v)))
  }
  const dirty = JSON.stringify(form) !== defKey
  const save = async (): Promise<void> => {
    // 只改了说明时只传说明：还没批准脚本的资源也能补写
    const onlyUsage = JSON.stringify({ ...form, usage: '' }) === JSON.stringify({ ...formOf(v), usage: '' })
    const input = onlyUsage ? { usage: form.usage } : inputOf(form)
    if (typeof input === 'string') return setError(input)
    await run(() => window.flagship.conditionUpdate(v.id, input))
  }
  const pending = v.pending

  return (
    <section className="settings-card resource-card" data-testid="condition-card" data-resource={v.id}>
      <header className="resource-card-head">
        <h4>{v.name}</h4>
        <span className="mono resource-id">{v.id}</span>
        <span className="resource-phase" data-testid="condition-status" data-phase={v.status === 'unavailable' ? 'exclusive' : 'shared'}>
          {STATUS[v.status]}
        </span>
      </header>
      {v.checkedAt ? (
        <div className="mutex-note" data-testid="condition-last-check">
          上次检查 {timeText(v.checkedAt)}
          {v.detail ? `：${v.detail}` : ''}
          {v.checking ? '' : '（没有任务依赖，已停止定期检查）'}
        </div>
      ) : null}
      {v.waiting.length > 0 ? <div className="mutex-note" data-testid="condition-waiting">依赖它的任务：{v.waiting.map((w) => `${projects.find((p) => p.slug === w.project)?.name ?? w.project} ${w.task}`).join('、')}</div> : null}
      {pending ? (
        <div className="card-sub" data-testid="condition-pending">
          <strong>Architect 提交了{v.script === undefined ? '检查脚本' : '脚本修改'}，批准后才运行</strong>
          <div className="mutex-note">
            名称「{pending.name}」，每 {pending.intervalSec} 秒检查一次。脚本会以你的身份在本机定期执行，请看完全文再批准。
          </div>
          <pre className="mono" data-testid="condition-pending-script">{pending.script}</pre>
          <div className="resource-form-actions">
            <button type="button" className="btn primary" disabled={busy} onClick={() => void run(() => window.flagship.conditionApprove(v.id, { script: pending.script, name: pending.name, intervalSec: pending.intervalSec }))} data-testid="condition-approve">
              批准
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => window.flagship.conditionReject(v.id, { script: pending.script, name: pending.name, intervalSec: pending.intervalSec }))} data-testid="condition-reject">
              拒绝
            </button>
          </div>
        </div>
      ) : null}
      <Fields
        form={form}
        onChange={(f) => {
          setError(null)
          setForm(f)
        }}
      />
      {error ? <div className="form-error" role="alert" data-testid="condition-error">{error}</div> : null}
      <div className="resource-form-actions">
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()} data-testid="condition-save">
          保存
        </button>
        <button type="button" className="btn" disabled={busy || v.script === undefined} onClick={() => void run(() => window.flagship.conditionCheckNow(v.id))} data-testid="condition-check-now">
          立即检查
        </button>
        <span className="mutex-spacer" />
        {deleting ? (
          <span className="resource-endnow-confirm" role="alertdialog">
            <span>确定删除「{v.name}」？</span>
            <button type="button" className="btn danger" disabled={busy} onClick={() => void run(() => window.flagship.conditionRemove(v.id))} data-testid="condition-delete-yes">
              确认删除
            </button>
            <button type="button" className="btn" onClick={() => setDeleting(false)}>
              取消
            </button>
          </span>
        ) : (
          <button type="button" className="btn danger" onClick={() => setDeleting(true)} data-testid="condition-delete">
            删除
          </button>
        )}
      </div>
      {history.length > 0 ? (
        <details className="card-sub resource-history">
          <summary>最近的状态变化（{history.length}）</summary>
          <ul>
            {history.map((h, i) => (
              <li key={`${h.at}-${i}`}>
                <span className="mono dim">{timeText(h.at)}</span> {h.text}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  )
}
