import { useState } from 'react'
import type { Task } from '@shared/types'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { buildTimingPatch, canEditNotBefore, canEditSchedule, formOfTask, notBeforeReadOnly, timingModeOptions, type TaskTimingForm, type TimingMode } from '../taskTimingLogic'

const MODE_LABEL: Record<TimingMode, string> = { none: '不限', after: '某个时间之后', daily: '每天某时段', both: '两个都要' }

/**
 * 任务详情里「等到某时间」的设置（TK-106、D-150）：用户在界面上改不受角色限制，也是 MCP 工具参数过期时的兜底。
 * 修改由后端写进展与事件。
 */
export function TaskTimingEditor({ t }: { t: Task }): React.JSX.Element | null {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [form, setForm] = useState<TaskTimingForm>(() => formOfTask(t))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  if (!canEditSchedule(t)) return null
  const patchForm = (p: Partial<TaskTimingForm>): void => setForm((f) => ({ ...f, ...p }))
  const result = buildTimingPatch(t, form)
  const dirty = result.ok && Object.keys(result.patch).length > 0

  const save = (): void => {
    if (!result.ok) return setError(result.error)
    setError(null)
    setSaving(true)
    window.flagship
      .updateTaskTiming(t.id, result.patch)
      .then(() => refreshBoard())
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="task-timing" data-testid="task-timing">
      <label className="timing-row">
        <span>等到某时间</span>
        <select value={form.mode} onChange={(e) => patchForm({ mode: e.target.value as TimingMode })} data-testid="timing-mode">
          {timingModeOptions(t).map((m) => (
            <option key={m} value={m}>
              {MODE_LABEL[m]}
            </option>
          ))}
        </select>
      </label>
      {(form.mode === 'after' || form.mode === 'both') && (canEditNotBefore(t) || t.notBefore) ? (
        <label className="timing-row">
          <span>时间</span>
          <input type="datetime-local" value={form.notBefore} disabled={!canEditNotBefore(t)} onChange={(e) => patchForm({ notBefore: e.target.value })} data-testid="timing-notbefore" />
        </label>
      ) : null}
      {form.mode === 'daily' || form.mode === 'both' ? (
        <>
          <label className="timing-row">
            <span>时段</span>
            <input value={form.window} onChange={(e) => patchForm({ window: e.target.value })} placeholder="18:00-09:00（可跨午夜）" data-testid="timing-window" />
          </label>
          <label className="timing-row">
            <span>时区</span>
            <input value={form.tz} onChange={(e) => patchForm({ tz: e.target.value })} placeholder="留空 = 本机时区；如 Asia/Shanghai" data-testid="timing-tz" />
          </label>
        </>
      ) : null}
      <div className="hint">到了时间才派单。每天某时段：只在该时段内派单与执行，时段结束时会通知负责人暂停。{canEditNotBefore(t) ? '' : notBeforeReadOnly(t) ? '「某个时间之后」已不能修改（任务已开工），保存时保留。' : '「某个时间之后」只有还没开工的任务可设。'}</div>
      <div className="row actions">
        <button type="button" className="btn small" disabled={!dirty || saving} onClick={save} data-testid="timing-save">
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}
