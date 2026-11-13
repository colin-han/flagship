import { useEffect, useState } from 'react'
import { CUSTOM_MODEL, MODEL_PRESETS, modelChoiceOf, resolveModel } from '../workerForm'

/** 模型（haiku / sonnet / opus / 自定义）与 env profile 的编辑控件，新增与修改 worker 共用。 */
export interface WorkerConfigValue {
  model: string
  envProfile: string
}

export function useEnvProfiles(): string[] {
  const [profiles, setProfiles] = useState<string[]>([])
  useEffect(() => {
    let alive = true
    window.flagship
      .listEnvProfiles()
      .then((p) => alive && setProfiles(p))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])
  return profiles
}

interface Props {
  initial: WorkerConfigValue
  submitLabel: string
  busy: boolean
  /** 值未变化时禁用提交（修改场景） */
  requireChange?: boolean
  onSubmit(value: WorkerConfigValue): void
}

export function WorkerConfigForm({ initial, submitLabel, busy, requireChange, onSubmit }: Props): React.JSX.Element {
  const profiles = useEnvProfiles()
  const init = modelChoiceOf(initial.model)
  const [choice, setChoice] = useState(init.choice)
  const [custom, setCustom] = useState(init.custom)
  const [envProfile, setEnvProfile] = useState(initial.envProfile)
  const model = resolveModel(choice, custom)
  const options = profiles.includes(envProfile) || envProfile === '' ? profiles : [envProfile, ...profiles]
  const changed = model !== initial.model || envProfile !== initial.envProfile
  const disabled = busy || model === undefined || envProfile === '' || (requireChange === true && !changed)

  return (
    <div className="worker-form">
      <label>
        <span>模型</span>
        <select value={choice} onChange={(e) => setChoice(e.target.value)}>
          {MODEL_PRESETS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          <option value={CUSTOM_MODEL}>自定义…</option>
        </select>
      </label>
      {choice === CUSTOM_MODEL ? (
        <label>
          <span>自定义模型名</span>
          <input value={custom} placeholder="如 claude-opus-4-5" aria-invalid={model === undefined} onChange={(e) => setCustom(e.target.value)} />
        </label>
      ) : null}
      <label>
        <span>env profile</span>
        <select value={envProfile} onChange={(e) => setEnvProfile(e.target.value)}>
          {envProfile === '' ? <option value="">选择…</option> : null}
          {options.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn primary"
        disabled={disabled}
        onClick={() => model !== undefined && onSubmit({ model, envProfile })}
      >
        {busy ? '处理中…' : submitLabel}
      </button>
    </div>
  )
}
