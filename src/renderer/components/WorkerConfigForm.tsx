import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { defaultModelOf } from '../settingsLogic'
import { groupProfiles, mappingText, profileDescription, profileInfoOf, type ProfileInfo } from '../profileView'
import { autoDisplayName, DISPLAY_NAME_MAX, validateDisplayName } from '@shared/workerIdentity'
import { useRestartBlocker } from '../useRestartBlocker'
import { DEFAULT_RUN_MODE, inferTier, modeRangesText, RUN_MODE_LABEL, TIER_LABEL, TIERS, type WorkerTier } from '@shared/dispatchRules'
import { CONTEXT_LIMIT_MIN, formatLimit } from '@shared/contextLimit'
import type { ModelSlot } from '@shared/modelProfiles'
import { useNetworkState } from '../useNetworkState'
import { modelDefaultsOf } from '../sessionProvider'
import { effectiveProfileName, resolveSessionRuntime, SLOT_LABEL, slotTierLabel, USE_DEFAULT } from '@shared/modelProfiles'
import { contextLimitChoiceOf, CUSTOM_MODEL, LIMIT_CUSTOM, LIMIT_NONE, LIMIT_SLOT, MODEL_PRESETS, MODEL_SLOTS, modelChoiceOf, resolveContextLimitChoice, resolveModel, slotDecidesTier, slotModeOf, FIXED_MODE, SLOT_MODE } from '../workerForm'

/** 模型（haiku / sonnet / opus / fable / 自定义）与 Model Provider 的编辑控件，新增与修改 worker 共用。 */
export interface WorkerConfigValue {
  model: string
  modelProvider: string
  /** 手动指定的档位；缺省 = 按模型自动推断（D-32） */
  tier?: WorkerTier
  /** context 上限（tokens）；缺省 = 不限制，触达时自动压缩（TK-95） */
  contextLimit?: number
  /** 绑定的模型 Profile 槽位（TK-278）；null = 写死模型（清除绑定） */
  profileSlot?: ModelSlot | null
  /** 新增时的名字（选填，缺省分配 worker-N）；编辑时不可改 */
  name?: string
}

export function useModelProviders(): string[] {
  const [profiles, setProfiles] = useState<string[]>([])
  useEffect(() => {
    let alive = true
    window.flagship
      .listModelProviders()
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
  /** 新增模式：显示名输入框（选填），按项目内已有显示名校验唯一；留空时预览自动生成的名字（D-56） */
  nameMode?: { existingNames: string[] }
  /** 非 worker 角色（如 architect）没有取任务过滤 */
  hideTier?: boolean
  onSubmit(value: WorkerConfigValue): void
}

export function WorkerConfigForm({ initial, submitLabel, busy, requireChange, nameMode, hideTier, onSubmit }: Props): React.JSX.Element {
  const profiles = useModelProviders()
  const runMode = useStore((s) => s.settings?.settings.runMode ?? DEFAULT_RUN_MODE)
  const recentModels = useStore((s) => s.settings?.settings.recentCustomModels)
  // 项目引用的模型 Profile（TK-278）：绑定槽位但项目没引用或引用不存在时提示会回退
  const projectProfile = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)?.modelProfile)
  const profileNames = Object.keys(useStore((s) => s.settings?.settings.modelProfiles) ?? {})
  const defaultModel = useStore((s) => defaultModelOf(s.settings))
  const openProjectSettings = useStore((s) => s.openProjectSettings)
  const allProfiles = useStore((s) => s.settings?.settings.modelProfiles)
  const builtinProviders = useStore((s) => s.settings?.builtinProfiles)
  const customProviders = useStore((s) => s.settings?.settings.modelProviders)
  const defaultProfile = useStore((s) => s.settings?.settings.defaultModelProfile)
  const defaultProvider = useStore((s) => s.settings?.settings.defaultModelProvider)
  // 智能 Profile（TK-333）：按主进程当前确认的网络解析；未确认时「当前生效」显示等待网络确认
  const smartProfiles = useStore((s) => s.settings?.settings.smartProfiles)
  const net = useNetworkState()
  const modelDefaults = modelDefaultsOf({ defaultProfile, defaultProvider, smartProfiles, net })
  const resolvedProfile = effectiveProfileName(projectProfile, modelDefaults)
  const profileOk = resolvedProfile !== undefined && (profileNames.includes(resolvedProfile) || Object.hasOwn(smartProfiles ?? {}, resolvedProfile))
  const init = modelChoiceOf(initial.model, recentModels)
  const [choice, setChoice] = useState(init.choice)
  const [custom, setCustom] = useState(init.custom)
  const [modelProvider, setModelProvider] = useState(initial.modelProvider)
  const initSlot = slotModeOf(initial.profileSlot)
  const [slotMode, setSlotMode] = useState(initSlot.mode)
  const [slot, setSlot] = useState<ModelSlot | ''>(initSlot.slot)
  const [tier, setTier] = useState<WorkerTier | ''>(initial.tier ?? '')
  // context 上限（本机看板 TK-61 / D-9）：绑定槽位的会话没有自己的显式设置时停在「跟随槽位」；
  // 写死模型的会话首项仍是「不限」。LIMIT_SLOT 解析为 undefined = 不提交 contextLimit（编辑时由调用方传 null 清除已有设置）。
  const initLimit = initSlot.mode === SLOT_MODE && initial.contextLimit === undefined ? { choice: LIMIT_SLOT, customK: '' } : contextLimitChoiceOf(initial.contextLimit)
  const [limitChoice, setLimitChoice] = useState(initLimit.choice)
  const [limitCustomK, setLimitCustomK] = useState(initLimit.customK)
  const contextLimit = limitChoice === LIMIT_SLOT ? undefined : resolveContextLimitChoice(limitChoice, limitCustomK)
  const limitError = limitChoice === LIMIT_SLOT ? undefined : contextLimit === null ? '请输入正数（单位 k tokens）' : contextLimit !== undefined && contextLimit < CONTEXT_LIMIT_MIN ? `不能低于 ${CONTEXT_LIMIT_MIN / 1000}k` : undefined
  const [name, setName] = useState('')
  const trimmedName = name.trim()
  const nameError = nameMode && trimmedName !== '' ? validateDisplayName(trimmedName, nameMode.existingNames) : undefined
  const model = resolveModel(choice, custom)
  const options = profiles.includes(modelProvider) || modelProvider === '' ? profiles : [modelProvider, ...profiles]
  const customProfiles = useStore((s) => s.settings?.settings.modelProviders)
  const groups = groupProfiles(options, customProfiles)
  const selected = modelProvider === '' ? undefined : profileInfoOf(modelProvider, customProfiles)
  const boundSlot = slotMode === SLOT_MODE && slot !== '' ? (slot as ModelSlot) : undefined
  const changed = model !== initial.model || modelProvider !== initial.modelProvider || (tier || undefined) !== initial.tier || (contextLimit ?? null) !== (initial.contextLimit ?? null) || (boundSlot ?? null) !== (initial.profileSlot ?? null)
  const slotInvalid = slotMode === SLOT_MODE && slot === ''
  // 自动命名预览：与后端 addWorker 用同一函数、同一输入（槽位 / 模型 + 项目内已有显示名）
  const autoName = nameMode ? autoDisplayName({ ...(boundSlot ? { profileSlot: boundSlot } : {}), model: model ?? initial.model }, nameMode.existingNames) : ''
  const tierHidden = hideTier || slotDecidesTier(boundSlot)
  // 有未提交的修改或进行中的提交：新版本安装后的自动重启会等待。
  const dirty = nameMode ? trimmedName !== '' || changed : changed
  const blockingProps = useRestartBlocker(nameMode ? 'worker-form:new' : `worker-form:edit`, dirty || busy)
  // 跟随槽位时模型与 provider 由槽位决定（隐藏，沿用初始值仅作切回「写死模型」时的起点）；写死模型时才校验它们
  const fixedInvalid = slotMode === FIXED_MODE && (model === undefined || modelProvider === '')
  // 当前项目下该会话实际使用的模型与 Model Provider（TK-288 用户留言）：写死模型取表单里选的，绑定槽位按项目引用的 Profile 解析
  const effective =
    model === undefined && slotMode === FIXED_MODE
      ? undefined
      : slotMode === SLOT_MODE && !boundSlot
        ? undefined
        : resolveSessionRuntime(
            { ...(boundSlot ? { profileSlot: boundSlot } : {}), model: model ?? initial.model, modelProvider },
            { profiles: allProfiles, projectProfile, modelProviderExists: (n) => (builtinProviders ?? []).includes(n) || Object.hasOwn(customProviders ?? {}, n), defaultModel, defaults: modelDefaults }
          )
  const disabled = busy || slotInvalid || fixedInvalid || nameError !== undefined || limitError !== undefined || (requireChange === true && !changed)
  // 「跟随槽位」选项的当前值（TK-61）：槽位解析出的上限（缺省 400k 已应用，0 = 不限）；槽位没选出来时只显示「跟随槽位」
  const slotLimitLabel = slotMode === SLOT_MODE && effective?.contextLimit !== undefined ? `跟随槽位（当前 ${effective.contextLimit === 0 ? '不限' : formatLimit(effective.contextLimit)}）` : '跟随槽位'
  /** 切换「跟随 Profile 槽位 / 写死模型」时下拉的选项与当前值联动（TK-61）：不在另一模式里停在不存在的选项上 */
  const switchSlotMode = (mode: string): void => {
    setSlotMode(mode)
    if (mode === FIXED_MODE && limitChoice === LIMIT_SLOT) setLimitChoice(LIMIT_NONE)
    if (mode === SLOT_MODE && limitChoice === LIMIT_NONE && initial.contextLimit === undefined) setLimitChoice(LIMIT_SLOT)
  }

  return (
    <div className="worker-form" {...blockingProps}>
      {nameMode ? (
        <label>
          <span>显示名（选填；不填则按下面的模型配置自动命名，创建后可在「概览」里改）</span>
          <input value={name} maxLength={DISPLAY_NAME_MAX} placeholder={autoName} aria-invalid={nameError !== undefined} data-testid="worker-name-input" onChange={(e) => setName(e.target.value)} />
          {trimmedName === '' ? <span className="hint" data-testid="worker-name-preview">将命名为 <b>{autoName}</b></span> : null}
          {nameError ? <em className="field-error">{nameError}</em> : null}
        </label>
      ) : null}
      <label>
        <span>模型配置</span>
        <span role="radiogroup" aria-label="模型配置方式" className="slot-mode">
          <label className="settings-check">
            <input type="radio" name="slot-mode" checked={slotMode === SLOT_MODE} onChange={() => switchSlotMode(SLOT_MODE)} />
            <span>跟随 Profile 槽位</span>
          </label>
          <label className="settings-check">
            <input type="radio" name="slot-mode" checked={slotMode === FIXED_MODE} onChange={() => switchSlotMode(FIXED_MODE)} />
            <span>写死模型</span>
          </label>
        </span>
      </label>
      {effective ? (
        <div className="effective-card" data-testid="effective-runtime">
          <div className="effective-title">当前生效{changed ? <span className="effective-pending">（含未保存的修改）</span> : null}</div>
          {effective.awaitingNetwork !== undefined ? (
            <div className="effective-line" data-testid="effective-awaiting-network">
              等待网络确认：项目使用智能 Profile {effective.awaitingNetwork}，确认当前网络要用的静态 Profile 后才启动
            </div>
          ) : (
            <>
              <div className="effective-line">
                Model <code className="mono">{effective.model}</code>
                <span className="effective-sep">·</span>
                Provider <code className="mono">{effective.modelProvider}</code>
                {effective.contextLimit !== undefined ? (
                  <>
                    <span className="effective-sep">·</span>
                    上限 <code className="mono">{effective.contextLimit === 0 ? '不限' : formatLimit(effective.contextLimit)}</code>
                  </>
                ) : null}
              </div>
              <div className="effective-source">
                来源：
                {effective.fallback
                  ? effective.fallback
                  : boundSlot && projectProfile
                    ? `跟随${projectProfile === USE_DEFAULT ? '默认 ' : ' '}${effective.viaSmart ? `智能 Profile ${effective.viaSmart} 按当前网络选用的 ${net?.confirmed[effective.viaSmart]?.staticProfile ?? ''}` : `Profile ${resolvedProfile ?? ''}`} 的 ${boundSlot} 槽位`
                    : '写死模型（本会话单独指定）'}
              </div>
            </>
          )}
        </div>
      ) : null}
      {slotMode === SLOT_MODE ? (
        <label>
          <span title="模型与 Model Provider 都由项目引用的 Profile 的该槽位决定">
            Profile 槽位 <span className="label-hint">模型与 Provider 由槽位决定{boundSlot && slotTierLabel(boundSlot) ? `；档位固定为 ${slotTierLabel(boundSlot)}` : ''}</span>
          </span>
          <select value={slot} onChange={(e) => setSlot(e.target.value as ModelSlot | '')} data-testid="profile-slot-select">
            <option value="">选择槽位…</option>
            {MODEL_SLOTS.map((m) => (
              <option key={m} value={m}>
                {m} · {SLOT_LABEL[m]}
              </option>
            ))}
          </select>
          {projectProfile === undefined || !profileOk ? (
            <em className="hint" data-testid="slot-fallback-hint">
              {projectProfile === undefined ? '项目未引用模型 Profile' : projectProfile === USE_DEFAULT && resolvedProfile === undefined ? '项目使用默认 Profile，但未设置默认 Profile' : `项目${projectProfile === USE_DEFAULT ? '使用的默认' : '引用的'} Profile ${resolvedProfile ?? ''} 不存在`}：绑定槽位将回退到默认模型 {defaultModel} + claude-official。{' '}
              <button type="button" className="btn small" onClick={openProjectSettings}>
                去项目设置引用 Profile
              </button>
            </em>
          ) : null}
        </label>
      ) : (
        <>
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
        </>
      )}
      {slotMode === FIXED_MODE ? (
      <label>
        <span>Model Provider</span>
        <select value={modelProvider} onChange={(e) => setModelProvider(e.target.value)}>
          {modelProvider === '' ? <option value="">选择…</option> : null}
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
      ) : null}
      <label>
        <span title={`触达时自动压缩；不限 = 使用模型窗口；最低 ${CONTEXT_LIMIT_MIN / 1000}k，不超过模型窗口，重启会话后生效。跟随槽位时用模型 Profile 里该槽位的上限，可在设置 → 模型里改`}>
          context 上限 <span className="label-hint">触达时自动压缩 · 重启会话后生效</span>
        </span>
        <select value={limitChoice} onChange={(e) => setLimitChoice(e.target.value)} data-testid="context-limit-select">
          {slotMode === SLOT_MODE ? <option value={LIMIT_SLOT}>{slotLimitLabel}</option> : null}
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
      {tierHidden ? null : (
        <label>
          <span title={`${RUN_MODE_LABEL[runMode]}模式：${modeRangesText(runMode)}；自动 = 按模型推断`}>
            档位 <span className="label-hint">自动 = 按模型推断（{TIER_LABEL[inferTier(model ?? '')]}）</span>
          </span>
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
      <div className="worker-form-actions">
        <button
          type="button"
          className="btn primary"
          disabled={disabled}
          onClick={() =>
            model !== undefined &&
            onSubmit({
              model,
              modelProvider,
              ...(tier && !slotDecidesTier(boundSlot) ? { tier } : {}),
              ...(contextLimit ? { contextLimit } : {}),
              ...(trimmedName ? { name: trimmedName } : {}),
              profileSlot: boundSlot ?? null
            })}
        >
          {busy ? '处理中…' : submitLabel}
        </button>
        {requireChange ? (
          <span className={`save-state ${changed ? 'dirty' : 'saved'}`} data-testid="save-state" role="status">
            {changed ? '● 未保存' : '✓ 已保存'}
          </span>
        ) : null}
      </div>
    </div>
  )
}
