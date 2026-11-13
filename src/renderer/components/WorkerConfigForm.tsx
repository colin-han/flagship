import { useEffect, useState } from 'react'
import { validateWorkerName } from '@shared/roles'
import { RestartHint, useRestartBlocker } from '../useRestartBlocker'
import { CUSTOM_MODEL, MODEL_PRESETS, modelChoiceOf, resolveModel } from '../workerForm'

/** 模型（haiku / sonnet / opus / 自定义）与 env profile 的编辑控件，新增与修改 worker 共用。 */
export interface WorkerConfigValue {
  model: string
  envProfile: string
  /** 取任务过滤说明（markdown）；空 = 通用 worker */
  taskFilter: string
  /** 新增时的名字（选填，缺省分配 worker-N）；编辑时不可改 */
  name?: string
}

export const TASK_FILTER_EXAMPLE = '只做 src/renderer/ 下的界面调整：样式、布局、文案、交互；不做 main 进程和存储逻辑'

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
  /** 新增模式：显示名字输入框，并按已有角色校验 */
  nameMode?: { existingRoles: string[] }
  /** 非 worker 角色（如 architect）没有取任务过滤 */
  hideTaskFilter?: boolean
  onSubmit(value: WorkerConfigValue): void
}

export function WorkerConfigForm({ initial, submitLabel, busy, requireChange, nameMode, hideTaskFilter, onSubmit }: Props): React.JSX.Element {
  const profiles = useEnvProfiles()
  const init = modelChoiceOf(initial.model)
  const [choice, setChoice] = useState(init.choice)
  const [custom, setCustom] = useState(init.custom)
  const [envProfile, setEnvProfile] = useState(initial.envProfile)
  const [taskFilter, setTaskFilter] = useState(initial.taskFilter)
  const [name, setName] = useState('')
  const trimmedName = name.trim()
  const nameError = nameMode && trimmedName !== '' ? validateWorkerName(trimmedName, nameMode.existingRoles) : undefined
  const model = resolveModel(choice, custom)
  const options = profiles.includes(envProfile) || envProfile === '' ? profiles : [envProfile, ...profiles]
  const changed = model !== initial.model || envProfile !== initial.envProfile || taskFilter.trim() !== initial.taskFilter.trim()
  // 有未提交的修改或进行中的提交：新版本安装后的自动重启会等待。
  const dirty = nameMode ? trimmedName !== '' || taskFilter.trim() !== '' || changed : changed
  useRestartBlocker(nameMode ? 'worker-form:new' : `worker-form:edit`, dirty || busy)
  const disabled = busy || model === undefined || envProfile === '' || nameError !== undefined || (requireChange === true && !changed)

  return (
    <div className="worker-form">
      <RestartHint active={dirty || busy} />
      {nameMode ? (
        <label>
          <span>名字（选填，如 ui-worker；不填则分配下一个 worker-N，创建后不可改名）</span>
          <input value={name} placeholder="worker-N" aria-invalid={nameError !== undefined} onChange={(e) => setName(e.target.value)} />
          {nameError ? <em className="field-error">{nameError}</em> : null}
        </label>
      ) : null}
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
      {hideTaskFilter ? null : (
      <label>
        <span>取任务过滤（选填，markdown；留空 = 通用 worker）</span>
        <textarea rows={4} value={taskFilter} placeholder={`如：${TASK_FILTER_EXAMPLE}`} onChange={(e) => setTaskFilter(e.target.value)} />
      </label>
      )}
      <button
        type="button"
        className="btn primary"
        disabled={disabled}
        onClick={() => model !== undefined && onSubmit({ model, envProfile, taskFilter, ...(trimmedName ? { name: trimmedName } : {}) })}
      >
        {busy ? '处理中…' : submitLabel}
      </button>
    </div>
  )
}
