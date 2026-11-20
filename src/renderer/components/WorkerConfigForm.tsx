import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { groupProfiles, mappingText, profileDescription, profileInfoOf, type ProfileInfo } from '../profileView'
import { validateWorkerName } from '@shared/roles'
import { useRestartBlocker } from '../useRestartBlocker'
import { inferTier, TIER_LABEL, TIERS, type WorkerTier } from '@shared/dispatchRules'
import { CONTEXT_LIMIT_MIN } from '@shared/contextLimit'
import { contextLimitChoiceOf, CUSTOM_MODEL, LIMIT_CUSTOM, LIMIT_NONE, MODEL_PRESETS, modelChoiceOf, resolveContextLimitChoice, resolveModel } from '../workerForm'

/** 模型（haiku / sonnet / opus / fable / 自定义）与 env profile 的编辑控件，新增与修改 worker 共用。 */
export interface WorkerConfigValue {
  model: string
  envProfile: string
  /** 手动指定的档位；缺省 = 按模型自动推断（D-32） */
  tier?: WorkerTier
  /** context 上限（tokens）；缺省 = 不限制，触达时自动压缩（TK-95） */
  contextLimit?: number
  /** 新增时的名字（选填，缺省分配 worker-N）；编辑时不可改 */
  name?: string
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

function ProfileOption({ info }: { info: ProfileInfo }): React.JSX.Element {
  return <option value={info.name}>{info.kind === 'third' ? `${info.name} · ${profileDescription(info)}` : info.name}</option>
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
  hideTier?: boolean
  onSubmit(value: WorkerConfigValue): void
}

export function WorkerConfigForm({ initial, submitLabel, busy, requireChange, nameMode, hideTier, onSubmit }: Props): React.JSX.Element {
  const profiles = useEnvProfiles()
  const recentModels = useStore((s) => s.settings?.settings.recentCustomModels)
  const init = modelChoiceOf(initial.model, recentModels)
  const [choice, setChoice] = useState(init.choice)
  const [custom, setCustom] = useState(init.custom)
  const [envProfile, setEnvProfile] = useState(initial.envProfile)
  const [tier, setTier] = useState<WorkerTier | ''>(initial.tier ?? '')
  const initLimit = contextLimitChoiceOf(initial.contextLimit)
  const [limitChoice, setLimitChoice] = useState(initLimit.choice)
  const [limitCustomK, setLimitCustomK] = useState(initLimit.customK)
  const contextLimit = resolveContextLimitChoice(limitChoice, limitCustomK)
  const limitError = contextLimit === null ? '请输入正数（单位 k tokens）' : contextLimit !== undefined && contextLimit < CONTEXT_LIMIT_MIN ? `不能低于 ${CONTEXT_LIMIT_MIN / 1000}k` : undefined
  const [name, setName] = useState('')
  const trimmedName = name.trim()
  const nameError = nameMode && trimmedName !== '' ? validateWorkerName(trimmedName, nameMode.existingRoles) : undefined
  const model = resolveModel(choice, custom)
  const options = profiles.includes(envProfile) || envProfile === '' ? profiles : [envProfile, ...profiles]
  const customProfiles = useStore((s) => s.settings?.settings.envProfiles)
  const groups = groupProfiles(options, customProfiles)
  const selected = envProfile === '' ? undefined : profileInfoOf(envProfile, customProfiles)
  const changed = model !== initial.model || envProfile !== initial.envProfile || (tier || undefined) !== initial.tier || (contextLimit ?? null) !== (initial.contextLimit ?? null)
  // 有未提交的修改或进行中的提交：新版本安装后的自动重启会等待。
  const dirty = nameMode ? trimmedName !== '' || changed : changed
  const blockingProps = useRestartBlocker(nameMode ? 'worker-form:new' : `worker-form:edit`, dirty || busy)
  const disabled = busy || model === undefined || envProfile === '' || nameError !== undefined || limitError !== undefined || (requireChange === true && !changed)

  return (
    <div className="worker-form" {...blockingProps}>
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
          {recentModels !== undefined && recentModels.length > 0 ? (
            <optgroup label="用过的自定义模型">
              {recentModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </optgroup>
          ) : null}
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
          {groups.official.length > 0 ? (
            <optgroup label="官方 Claude">
              {groups.official.map((i) => (
                <ProfileOption key={i.name} info={i} />
              ))}
            </optgroup>
          ) : null}
          {groups.third.length > 0 ? (
            <optgroup label="第三方">
              {groups.third.map((i) => (
                <ProfileOption key={i.name} info={i} />
              ))}
            </optgroup>
          ) : null}
        </select>
        {selected?.kind === 'third' ? (
          <em className="hint" data-testid="profile-hint">
            {profileDescription(selected)}
            {mappingText(selected) ? `；模型映射：${mappingText(selected)}（别名按映射换成第三方型号）` : ''}
          </em>
        ) : null}
      </label>
      <label>
        <span>context 上限（触达时自动压缩；不限 = 使用模型窗口；最低 {CONTEXT_LIMIT_MIN / 1000}k，不超过模型窗口，重启会话后生效）</span>
        <select value={limitChoice} onChange={(e) => setLimitChoice(e.target.value)}>
          <option value={LIMIT_NONE}>不限</option>
          {[200_000, 400_000, 600_000].map((n) => (
            <option key={n} value={String(n)}>
              {n / 1000}k
            </option>
          ))}
          <option value={LIMIT_CUSTOM}>自定义…</option>
        </select>
      </label>
      {limitChoice === LIMIT_CUSTOM ? (
        <label>
          <span>自定义上限（k tokens）</span>
          <input value={limitCustomK} placeholder="如 300" aria-invalid={limitError !== undefined} onChange={(e) => setLimitCustomK(e.target.value)} />
          {limitError ? <em className="field-error">{limitError}</em> : null}
        </label>
      ) : null}
      {hideTier ? null : (
        <label>
          <span>档位（H 做 1–2 级、M 做 2–4 级、L 做 4–5 级；自动 = 按模型推断：{TIER_LABEL[inferTier(model ?? '')]}）</span>
          <select value={tier} onChange={(e) => setTier(e.target.value as WorkerTier | '')}>
            <option value="">自动（按模型）</option>
            {TIERS.map((t) => (
              <option key={t} value={t}>
                {TIER_LABEL[t]}
              </option>
            ))}
          </select>
        </label>
      )}
      <button
        type="button"
        className="btn primary"
        disabled={disabled}
        onClick={() => model !== undefined && onSubmit({ model, envProfile, ...(tier ? { tier } : {}), ...(contextLimit ? { contextLimit } : {}), ...(trimmedName ? { name: trimmedName } : {}) })}
      >
        {busy ? '处理中…' : submitLabel}
      </button>
    </div>
  )
}
