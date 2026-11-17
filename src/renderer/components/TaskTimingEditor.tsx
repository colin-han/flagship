import { useState } from 'react'
import type { Task } from '@shared/types'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { buildTimingPatch, canEditNotBefore, canEditSchedule, formOfTask, type TaskTimingForm } from '../taskTimingLogic'

/**
 * 任务详情里的"执行时段 / 不早于"编辑（TK-106）：用户在界面上改不受角色限制，也是 MCP 工具参数过期时的兜底。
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
      <div className="field-label">执行时段与调度</div>
      <label className="timing-row">
        <span>执行时段</span>
        <input value={form.window} onChange={(e) => patchForm({ window: e.target.value })} placeholder="18:00-09:00（可跨午夜；留空 = 不限）" data-testid="timing-window" />
      </label>
      <label className="timing-row">
        <span>时区</span>
        <input value={form.tz} onChange={(e) => patchForm({ tz: e.target.value })} placeholder="留空 = 本机时区；如 Asia/Shanghai" data-testid="timing-tz" />
      </label>
      {canEditNotBefore(t) ? (
        <label className="timing-row">
          <span>不早于</span>
          <input type="datetime-local" value={form.notBefore} onChange={(e) => patchForm({ notBefore: e.target.value })} data-testid="timing-notbefore" />
        </label>
      ) : null}
      <div className="hint">执行时段：只在每天该窗口内派单与执行，窗口结束时会通知负责人暂停。清空输入框并保存 = 清除。{canEditNotBefore(t) ? '不早于：此时间之前不派单。' : '"不早于"只有待认领（todo）的任务可改。'}</div>
      <div className="row actions">
        <button type="button" className="btn small" disabled={!dirty || saving} onClick={save} data-testid="timing-save">
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}
