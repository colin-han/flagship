import { useState } from 'react'
import type { Task } from '@shared/types'
import { CLARITY_LABEL, COMPLEXITY_LABEL } from '@shared/dispatchRules'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { buildDispatchPatch, canEditDispatch, CLARITIES, COMPLEXITIES, fastLaneText, formOfDispatch, minTierText, type TaskDispatchForm } from '../taskDispatchLogic'
import { waitReasonOf } from '../taskRowLogic'
import { useNow } from '../useNow'

/**
 * 任务详情里的“复杂度 / 确定性 / 用户在等”编辑（D-32）：由前两项推出最低档位；待派单的任务显示完整的等待原因
 * （与右栏同一来源：派单引擎的计划）。修改由后端写进展与事件并触发一轮派单。
 */
export function TaskDispatchEditor({ t }: { t: Task }): React.JSX.Element {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const now = useNow()
  const tasks = useStore((s) => s.tasks)
  const phases = useStore((s) => s.phases)
  const waits = useStore((s) => (s.currentSlug === null ? undefined : s.dispatchWaits[s.currentSlug]))
  const [form, setForm] = useState<TaskDispatchForm>(() => formOfDispatch(t))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const editable = canEditDispatch(t)
  const patch = buildDispatchPatch(t, form)
  const dirty = Object.keys(patch).length > 0
  const wait = waitReasonOf(t, waits, tasks, now, phases)
  const lane = fastLaneText(t.priority, form)

  const save = (): void => {
    setError(null)
    setSaving(true)
    window.flagship
      .updateTaskDispatch(t.id, patch)
      .then(() => refreshBoard())
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="task-dispatch" data-testid="task-dispatch">
      <div className="field-label">派单要求</div>
      <label className="timing-row">
        <span>复杂度</span>
        <select value={form.complexity} disabled={!editable || saving} onChange={(e) => setForm({ ...form, complexity: e.target.value as TaskDispatchForm['complexity'] })} data-testid="dispatch-complexity">
          {COMPLEXITIES.map((c) => (
            <option key={c} value={c}>
              {COMPLEXITY_LABEL[c]}
            </option>
          ))}
        </select>
      </label>
      <label className="timing-row">
        <span>确定性</span>
        <select value={form.clarity} disabled={!editable || saving} onChange={(e) => setForm({ ...form, clarity: e.target.value as TaskDispatchForm['clarity'] })} data-testid="dispatch-clarity">
          {CLARITIES.map((c) => (
            <option key={c} value={c}>
              {CLARITY_LABEL[c]}
            </option>
          ))}
        </select>
      </label>
      <label className="timing-row">
        <span>用户在等</span>
        <input type="checkbox" checked={form.expedite} disabled={!editable || saving} onChange={(e) => setForm({ ...form, expedite: e.target.checked })} data-testid="dispatch-expedite" />
        <span className="hint">⚡ 想尽快看到效果的小改动</span>
      </label>
      <div className="hint" data-testid="dispatch-min-tier">
        最低档位：{minTierText(form)}（复杂度 × 确定性）{lane ? ` · ${lane}` : ''}
      </div>
      {wait ? (
        <div className="hint dispatch-wait" data-testid="dispatch-wait">
          等待原因：{wait}
        </div>
      ) : null}
      {editable ? (
        <div className="row actions">
          <button type="button" className="btn small" disabled={!dirty || saving} onClick={save} data-testid="dispatch-save">
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      ) : (
        <div className="hint">任务已收尾，不能再修改。</div>
      )}
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}
