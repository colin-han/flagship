import { useState } from 'react'
import type { ModelProfiles, ModelSlot, ModelSlotSpec } from '@shared/modelProfiles'
import { MODEL_SLOTS, SLOT_LABEL, slotTierLabel } from '@shared/modelProfiles'
import type { SettingsView } from '@shared/ipc'
import { errMsg } from '../newProjectLogic'
import { useModelProviders } from '../components/WorkerConfigForm'
import { CUSTOM_MODEL, MODEL_PRESETS, modelChoiceOf, resolveModel } from '../workerForm'

/**
 * 设置页——模型 Profile 管理（TK-278）：组列表；新建 / 编辑 / 删除 / 复制组；
 * 每组 6 个槽位各两个选择器——模型（预设别名 + 用过的自定义模型 + 自定义 id）与 Model Provider（空 = 沿用会话自身配置）。
 * 独立保存（改完即写 settings.json，不经底部保存栏），引用它的项目里绑定槽位的运行中会话在当前任务完成后自动应用并重启。
 */
export function ModelProfilesSection({ view }: { view: SettingsView }): React.JSX.Element {
  const profiles = view.settings.modelProfiles ?? {}
  const usage = view.modelProfileUsage ?? {}
  const names = Object.keys(profiles)
  const modelProviderNames = useModelProviders()
  const [editing, setEditing] = useState<{ name: string; slots: Record<ModelSlot, ModelSlotSpec>; isNew: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const edit = (name: string, isNew: boolean): void => {
    const src = profiles[name]
    setEditing({
      name,
      isNew,
      slots: Object.fromEntries(MODEL_SLOTS.map((slot) => [slot, { ...(src?.[slot] ?? { model: 'sonnet' }) }])) as Record<ModelSlot, ModelSlotSpec>
    })
    setMsg(null)
  }
  const copy = (name: string): void => {
    let candidate = `${name}-副本`
    for (let i = 2; profiles[candidate] !== undefined; i++) candidate = `${name}-副本${i}`
    edit(candidate, true)
  }

  const patchSlot = (slot: ModelSlot, p: Partial<ModelSlotSpec>): void => {
    if (!editing) return
    setEditing({ ...editing, slots: { ...editing.slots, [slot]: { ...editing.slots[slot], ...p } } })
  }

  const save = async (): Promise<void> => {
    if (!editing) return
    const name = editing.name.trim()
    if (name === '') {
      setMsg({ ok: false, text: 'Profile 名不能为空' })
      return
    }
    for (const slot of MODEL_SLOTS) {
      if (resolveModel(editing.slots[slot].model, '') === undefined) {
        setMsg({ ok: false, text: `槽位 ${slot} 的模型名不合法` })
        return
      }
    }
    setBusy(true)
    setMsg(null)
    try {
      const next: ModelProfiles = { ...profiles, [name]: Object.fromEntries(MODEL_SLOTS.map((slot) => [slot, { model: editing.slots[slot].model.trim(), ...(editing.slots[slot].modelProvider ? { modelProvider: editing.slots[slot].modelProvider } : {}) }])) as Record<ModelSlot, ModelSlotSpec> }
      await window.flagship.updateSettings({ modelProfiles: next })
      setMsg({ ok: true, text: `已保存 ${name}${editing.isNew ? '' : '（运行中的会话在当前任务完成后自动应用）'}` })
      setEditing(null)
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  const remove = async (name: string): Promise<void> => {
    const users = usage[name] ?? []
    if (users.length > 0 && !window.confirm(`Profile ${name} 正被项目引用（${users.join('、')}）。删除后这些项目回退为不使用，绑定槽位的会话回退到自带模型。确定删除？`)) return
    setBusy(true)
    setMsg(null)
    try {
      const next = { ...profiles }
      delete next[name]
      await window.flagship.updateSettings({ modelProfiles: Object.keys(next).length > 0 ? next : null })
      setMsg({ ok: true, text: `已删除 ${name}` })
      if (editing?.name === name) setEditing(null)
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="settings-own" data-testid="model-profiles">
      <div className="settings-own-head">
        <h4>模型 Profile</h4>
        <span className="tag effect-immediate">独立保存</span>
      </div>
      <p className="hint">
        一组 Profile 给 6 个角色槽位各配一个模型（可带 modelProvider）。项目在项目设置里引用后，绑定槽位的会话跟随它切换；没绑槽位（写死模型）的会话不受影响。
      </p>
      {names.length === 0 ? <p className="hint">还没有 Profile。</p> : null}
      <ul className="model-profile-list">
        {names.map((n) => (
          <li key={n}>
            <span className="mono">{n}</span>
            {(usage[n] ?? []).length > 0 ? <span className="tag">{`被引用：${(usage[n] ?? []).join('、')}`}</span> : null}
            <span className="row actions">
              <button type="button" className="btn small" onClick={() => edit(n, false)} disabled={busy}>
                编辑
              </button>
              <button type="button" className="btn small" onClick={() => copy(n)} disabled={busy}>
                复制
              </button>
              <button type="button" className="btn small" onClick={() => void remove(n)} disabled={busy}>
                删除
              </button>
            </span>
            <div className="model-profile-slots">
              {MODEL_SLOTS.map((slot) => (
                <span key={slot} className="mono">
                  {slot}: {profiles[n][slot].model}
                  {profiles[n][slot].modelProvider ? ` @${profiles[n][slot].modelProvider}` : ''}
                </span>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <button type="button" className="btn" onClick={() => edit('新 Profile', true)} disabled={busy || editing !== null}>
        新建 Profile
      </button>
      {editing ? (
        <div className="model-profile-editor" data-testid="model-profile-editor">
          <label>
            <span>Profile 名</span>
            <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} disabled={busy} />
          </label>
          {MODEL_SLOTS.map((slot) => (
            <SlotEditor key={slot} slot={slot} spec={editing.slots[slot]} recent={view.settings.recentCustomModels} modelProviders={modelProviderNames} disabled={busy} onChange={(p) => patchSlot(slot, p)} />
          ))}
          <div className="row actions">
            <button type="button" className="btn primary" onClick={() => void save()} disabled={busy}>
              {busy ? '保存中…' : '保存'}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setEditing(null)
                setMsg(null)
              }}
              disabled={busy}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}
      {msg ? (
        <p className={msg.ok ? 'hint' : 'field-error'} data-testid="model-profiles-msg">
          {msg.text}
        </p>
      ) : null}
    </div>
  )
}

/** 一个槽位：模型（预设 + 用过的自定义 + 自定义 id）与 modelProvider（空 = 沿用会话自身配置）。 */
function SlotEditor({ slot, spec, recent, modelProviders, disabled, onChange }: { slot: ModelSlot; spec: ModelSlotSpec; recent?: readonly string[]; modelProviders: string[]; disabled: boolean; onChange(p: Partial<ModelSlotSpec>): void }): React.JSX.Element {
  const init = modelChoiceOf(spec.model, recent)
  const [choice, setChoice] = useState(init.choice)
  const [custom, setCustom] = useState(init.custom)
  const model = resolveModel(choice === CUSTOM_MODEL ? custom : choice, '')
  const modelValid = model !== undefined && model.length > 0
  return (
    <fieldset className="slot-editor">
      <legend>
        {slot} · {SLOT_LABEL[slot]}
        {slotTierLabel(slot) ? `（${slotTierLabel(slot)}）` : ''}
      </legend>
      <label>
        <span>模型</span>
        <select
          value={choice}
          onChange={(e) => {
            setChoice(e.target.value)
            if (e.target.value !== CUSTOM_MODEL) onChange({ model: e.target.value })
          }}
          disabled={disabled}
        >
          {MODEL_PRESETS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          {recent !== undefined && recent.length > 0 ? (
            <optgroup label="用过的自定义模型">
              {recent.map((m) => (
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
          <input value={custom} placeholder="如 glm-5.3-flash" aria-invalid={!modelValid} onChange={(e) => { setCustom(e.target.value); if (e.target.value.trim() !== '') onChange({ model: e.target.value }) }} disabled={disabled} />
        </label>
      ) : null}
      <label>
        <span>Model Provider（空 = 沿用会话自身配置）</span>
        <select value={spec.modelProvider ?? ''} onChange={(e) => onChange({ modelProvider: e.target.value === '' ? undefined : e.target.value })} disabled={disabled}>
          <option value="">沿用会话配置</option>
          {modelProviders.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
          {spec.modelProvider !== undefined && !modelProviders.includes(spec.modelProvider) ? <option value={spec.modelProvider}>{spec.modelProvider}（已删除）</option> : null}
        </select>
      </label>
    </fieldset>
  )
}
