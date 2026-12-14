import { useState } from 'react'
import type { Task } from '@shared/types'
import { LEVEL_HINT, type TaskLevel } from '@shared/dispatchRules'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { buildDispatchPatch, canEditDispatch, formOfDispatch, LEVELS, levelTiersText, type TaskDispatchForm } from '../taskDispatchLogic'
import { waitReasonOf } from '../taskRowLogic'
import { useNow } from '../useNow'

/**
 * 任务详情里的“难度级别”编辑（D-40，最小实现，界面由后续任务完善）：显示可接档位；待派单的任务显示完整的等待原因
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
  const runMode = useStore((s) => s.settings?.settings.runMode)
  const wait = waitReasonOf(t, waits, tasks, now, phases)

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
        <span>级别</span>
        <select value={form.level} disabled={!editable || saving} onChange={(e) => setForm({ ...form, level: Number(e.target.value) as TaskLevel })} data-testid="dispatch-level">
          {LEVELS.map((l) => (
            <option key={l} value={l}>
              {l} 级：{LEVEL_HINT[l]}
            </option>
          ))}
        </select>
      </label>
      <label className="timing-row" title="合并时不跑压力段；合并后进入待跑清单，reviewer 空闲时在主工作分支顶端补跑（D-89）">
        <span>需要压力段</span>
        <input type="checkbox" checked={form.stressCheck} disabled={!editable || saving} onChange={(e) => setForm({ ...form, stressCheck: e.target.checked })} data-testid="dispatch-stress-check" />
      </label>
      {t.stressPending ? (
        <div className="hint" data-testid="dispatch-stress-pending">
          已合并，压力段待跑（reviewer 空闲时补跑）
        </div>
      ) : null}
      {t.stressFix ? (
        <div className="hint" data-testid="dispatch-stress-fix">
          压力段 #{t.stressFix.run} 失败的修复任务：{t.stressFix.failedTests.join('；')}
        </div>
      ) : null}
      <div className="hint" data-testid="dispatch-min-tier">
        可接档位：{levelTiersText(form, runMode)}（1 级最难；用户在等的任务直接定为 P0）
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
