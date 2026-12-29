import { DEFAULT_RUN_MODE, TIERS } from '@shared/dispatchRules'
import { MAX_WORKERS_PER_TIER, parseWorkerCounts, workerCountsWarning, type WorkerCountsInput } from '@shared/workerCounts'
import { useStore } from '../store'

/** 新建项目时各档 worker 的数量（TK-619），手动表单与建项目助手共用。 */
export function WorkerCountsField({ value, onChange, disabled }: { value: WorkerCountsInput; onChange: (v: WorkerCountsInput) => void; disabled?: boolean }): React.JSX.Element {
  const mode = useStore((s) => s.settings?.settings.runMode) ?? DEFAULT_RUN_MODE
  const parsed = parseWorkerCounts(value)
  const warning = parsed.ok ? workerCountsWarning(parsed.value, mode) : undefined
  return (
    <div className="field worker-counts" data-testid="worker-counts">
      <span className="field-head">Worker 数量</span>
      <div className="row">
        {TIERS.map((t) => (
          <label key={t} className="worker-count">
            <span>{t} 档</span>
            <input type="number" min={0} max={MAX_WORKERS_PER_TIER} step={1} value={value[t]} onChange={(e) => onChange({ ...value, [t]: e.target.value })} disabled={disabled} data-testid={`worker-count-${t}`} />
          </label>
        ))}
      </div>
      <em className="hint">H 做最难的任务，M 做中等的，L 做小改动；每档最多 {MAX_WORKERS_PER_TIER} 个。建好后可以随时在项目里增删 worker。</em>
      {!parsed.ok && <em className="field-error">{parsed.error}</em>}
      {warning && (
        <em className="hint worker-counts-warning" role="status" data-testid="worker-counts-warning">
          {warning}
        </em>
      )}
    </div>
  )
}
