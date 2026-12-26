import { useState } from 'react'
import { createPortal } from 'react-dom'
import { AVAILABILITIES, AVAILABILITY_LABEL, availabilityOf, LOCAL_COMPUTE, type AlwaysPreview, type Availability } from '@shared/resources'
import { errMsg } from '../newProjectLogic'
import { windowText } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'

/**
 * 本机计算资源的独占时段（随时 / 禁止 / 固定时段，TK-583）：左栏底部与设置页共用，修改立即生效、所有项目共用。
 * 切到「随时」会马上让出本机时先确认。
 */
export function AvailabilitySelect({ testId, className }: { testId: string; className?: string }): React.JSX.Element | null {
  const def = useResources((s) => s.snapshot?.resources.find((d) => d.id === LOCAL_COMPUTE))
  const projects = useStore((s) => s.projects)
  const reportError = useStore((s) => s.reportError)
  const [preview, setPreview] = useState<AlwaysPreview | null>(null)
  if (!def) return null
  const mode = availabilityOf(def)
  const windows = def.exclusiveWindows.map(windowText).join('、')
  const nameOf = (slug: string): string => projects.find((p) => p.slug === slug)?.name ?? slug

  const fail = (e: unknown): void => reportError(`切换独占时段失败：${errMsg(e)}`)
  const apply = (availability: Availability): void => {
    setPreview(null)
    window.flagship.resourceUpdateDef(LOCAL_COMPUTE, { availability }).catch(fail)
  }
  const choose = (next: Availability): void => {
    if (next !== 'always') return apply(next)
    window.flagship
      .resourcePreviewAlways()
      .then((p) => (p.head ? setPreview(p) : apply(next)))
      .catch(fail)
  }

  return (
    <>
      <select
        className={`ui-select ${className ?? ''}`}
        aria-label="本机独占时段"
        title={`本机计算资源的独占时段（所有项目共用）\n随时：已批准的独占申请立刻排队执行\n禁止：已批准的独占申请一直等到解除禁止\n固定时段：只在可独占期内执行${mode === 'window' ? `（${windows}）` : ''}`}
        value={mode}
        onChange={(e) => choose(e.target.value as Availability)}
        data-testid={testId}
      >
        {AVAILABILITIES.map((m) => (
          <option key={m} value={m}>
            {AVAILABILITY_LABEL[m]}
          </option>
        ))}
      </select>
      {preview?.head
        ? createPortal(
            <div className="modal-backdrop" role="presentation">
              <div className="modal availability-confirm" role="alertdialog" aria-label="确认切到随时" data-testid="availability-confirm">
                <h3>切到「随时」会马上让出本机</h3>
                <p>
                  队首任务：{nameOf(preview.head.project)} {preview.head.task}（{preview.head.id}）。将挂起 {preview.suspended} 个正在执行的任务。
                </p>
                <div className="modal-actions">
                  <button type="button" className="btn" onClick={() => setPreview(null)} data-testid="availability-cancel">
                    取消
                  </button>
                  <button type="button" className="btn primary" onClick={() => apply('always')} data-testid="availability-yes">
                    切到随时
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  )
}
