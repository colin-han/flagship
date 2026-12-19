import { useState } from 'react'
import type { ModelProfiles, ModelSlot, ModelSlotSpec } from '@shared/modelProfiles'
import { DEFAULT_MODEL_PROVIDER, DEFAULT_SLOT_PROVIDER, MODEL_SLOTS, SLOT_LABEL, SLOT_TIER, USE_DEFAULT } from '@shared/modelProfiles'
import { formatLimit, slotContextLimitOf } from '@shared/contextLimit'
import { DEFAULT_RUN_MODE, tierLevelsText, type RunMode } from '@shared/dispatchRules'
import type { SettingsView } from '@shared/ipc'
import { errMsg } from '../newProjectLogic'
import { useModelProviders } from '../components/WorkerConfigForm'
import { contextLimitChoiceOf, CUSTOM_MODEL, LIMIT_CUSTOM, LIMIT_NONE, MODEL_PRESETS, modelChoiceOf, resolveContextLimitChoice, resolveModel } from '../workerForm'
import { PopMenu } from './PopMenu'
import { CardState } from './settingsParts'
import { SmartProfilesSection } from './SmartProfilesSection'

/**
 * 设置页——模型 Profile 管理（TK-278，TK-327 重排）：每个 Profile 一张卡片，6 个槽位用表格展示（槽位 | 用于 | 模型 | Provider | context 上限），
 * 标题行显示被哪些项目引用；编辑时直接在表格里选模型、provider 与 context 上限；复制 / 删除在卡片的操作菜单里。
 * 卡内保存，立即写入 settings.json（不经底部保存栏），引用它的项目里绑定槽位的运行中会话在当前任务完成后自动应用并重启。
 * 槽位 context 上限（本机看板 TK-60 / D-9）：缺省 400k，触达时自动压缩；保存时主进程校验不超过该槽位模型的窗口。
 */

type Slots = Record<ModelSlot, ModelSlotSpec>
interface Editing {
  /** 编辑已有 Profile 时为它的名字；新建 / 复制为 null */
  original: string | null
  name: string
  slots: Slots
}

const slotsOf = (src: Partial<Slots> | undefined): Slots =>
  Object.fromEntries(MODEL_SLOTS.map((slot) => [slot, { ...(src?.[slot] ?? { model: 'sonnet', modelProvider: DEFAULT_SLOT_PROVIDER }) }])) as Slots

const usageLine = (users: readonly string[]): string => (users.length > 0 ? `被项目 ${users.join('、')} 引用` : '未被项目引用')

/** 槽位 context 上限的展示文本：0 = 不限，其余 200000 → 200k（缺省 400k 已应用）。 */
const limitText = (spec: ModelSlotSpec): string => {
  const l = slotContextLimitOf(spec)
  return l === 0 ? '不限' : formatLimit(l)
}

/** worker-* 槽位按当前运行模式补充可做级别，如「（1–2 级）」。 */
const slotLevels = (slot: ModelSlot, mode: RunMode): string => {
  const tier = SLOT_TIER[slot]
  return tier ? `（${tierLevelsText(tier, mode)} 级）` : ''
}

export function ModelProfilesSection({ view }: { view: SettingsView }): React.JSX.Element {
  const runMode = view.settings.runMode ?? DEFAULT_RUN_MODE
  const profiles = view.settings.modelProfiles ?? {}
  const usage = view.modelProfileUsage ?? {}
  const names = Object.keys(profiles)
  const modelProviderNames = useModelProviders()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null)
  /** 正在确认删除的 Profile（被项目引用时给出迁移选项，TK-332） */
  const [deleting, setDeleting] = useState<string | null>(null)
  /** 「新建 Profile」菜单（静态 / 智能，TK-333）与新建智能 Profile 的触发 */
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null)
  const [smartCreateSeq, setSmartCreateSeq] = useState(0)
  const smartNames = Object.keys(view.settings.smartProfiles ?? {})
  const defaultProfile = view.settings.defaultModelProfile
  const defaultProvider = view.settings.defaultModelProvider ?? DEFAULT_MODEL_PROVIDER
  const providerText = (p: string): string => (p === USE_DEFAULT ? `默认 provider（当前：${defaultProvider}）` : p)

  const startEdit = (e: Editing): void => {
    setEditing(e)
    setMsg(null)
  }
  const copy = (name: string): void => {
    let candidate = `${name}-副本`
    for (let i = 2; profiles[candidate] !== undefined; i++) candidate = `${name}-副本${i}`
    startEdit({ original: null, name: candidate, slots: slotsOf(profiles[name]) })
  }

  const save = async (): Promise<void> => {
    if (!editing) return
    const name = editing.name.trim()
    if (name === '') return setMsg({ ok: false, text: 'Profile 名不能为空' })
    if (editing.original === null && profiles[name] !== undefined) return setMsg({ ok: false, text: `已有名为 ${name} 的 Profile` })
    if (smartNames.includes(name)) return setMsg({ ok: false, text: `已有名为 ${name} 的智能 Profile` })
    for (const slot of MODEL_SLOTS) {
      if (resolveModel(editing.slots[slot].model, '') === undefined) return setMsg({ ok: false, text: `槽位 ${slot} 的模型名不合法` })
    }
    setBusy(true)
    setMsg(null)
    try {
      const next: ModelProfiles = {
        ...profiles,
        [name]: Object.fromEntries(
          MODEL_SLOTS.map((slot) => {
            const s = editing.slots[slot]
            // contextLimit：用户动过选择器后总有值（0 = 不限）；没动过保持省略 = 缺省 400k
            return [slot, { model: s.model.trim(), modelProvider: s.modelProvider, ...(s.contextLimit !== undefined ? { contextLimit: s.contextLimit } : {}) }]
          })
        ) as Slots
      }
      await window.flagship.updateSettings({ modelProfiles: next })
      setMsg({ ok: true, text: `已保存 ${name}${editing.original !== null && (usage[name] ?? []).length > 0 ? '（引用它的项目里，运行中的会话在当前任务完成后自动应用）' : ''}` })
      setEditing(null)
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  /** 设为 / 取消默认 Profile（TK-332）：卡外即时保存。 */
  const setDefault = async (name: string | null): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      await window.flagship.updateSettings({ defaultModelProfile: name })
      setMsg({ ok: true, text: name === null ? '已取消默认 Profile' : `已把 ${name} 设为默认 Profile（使用默认 Profile 的项目里，有效配置变化的会话会在当前任务完成后自动重启）` })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  /** 删除：默认 Profile 不可删；被项目引用时先出确认面板（可一键改为使用默认 Profile）。 */
  const askRemove = (name: string): void => {
    setMsg(null)
    if (name === defaultProfile) return setMsg({ ok: false, text: `${name} 是默认 Profile，不能删除：请先把其他 Profile 设为默认` })
    if ((usage[name] ?? []).length > 0) return setDeleting(name)
    void remove(name, false)
  }

  const remove = async (name: string, migrate: boolean): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      if (migrate) await window.flagship.migrateProfileRefsToDefault(name)
      const next = { ...profiles }
      delete next[name]
      await window.flagship.updateSettings({ modelProfiles: Object.keys(next).length > 0 ? next : null })
      setMsg({ ok: true, text: `已删除 ${name}${migrate ? '，引用它的项目已改为使用默认 Profile' : ''}` })
      if (editing?.original === name) setEditing(null)
      setDeleting(null)
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  const card = (name: string, slots: Slots, edit: Editing | null): React.JSX.Element => {
    const users = usage[name] ?? []
    const isNew = edit !== null && edit.original === null
    const dirty = edit !== null && (isNew || JSON.stringify(edit.slots) !== JSON.stringify(slotsOf(profiles[name])))
    return (
      <section key={isNew ? '__new' : name} className="settings-card profile-card" data-testid={edit ? 'model-profile-editor' : `model-profile-${name}`}>
        <header className="card-head">
          {isNew ? (
            <input className="profile-name-input" value={edit.name} onChange={(e) => setEditing({ ...edit, name: e.target.value })} disabled={busy} aria-label="Profile 名" />
          ) : (
            <h4>
              {name}
              {name === defaultProfile ? (
                <span className="tag default-badge" data-testid="default-profile-badge">
                  默认
                </span>
              ) : null}
            </h4>
          )}
          {isNew ? null : (
            <span className="hint card-usage" data-testid="profile-usage">
              {usageLine(users)}
            </span>
          )}
          {edit === null ? (
            <span className="card-head-actions">
              <button type="button" className="btn small" onClick={() => startEdit({ original: name, name, slots: slotsOf(profiles[name]) })} disabled={busy || editing !== null}>
                编辑
              </button>
              <button
                type="button"
                className="btn small"
                aria-label={`${name} 的更多操作`}
                title="更多操作"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect()
                  setMenu({ name, x: r.left, y: r.bottom + 4 })
                }}
                disabled={busy}
              >
                ⋯
              </button>
            </span>
          ) : null}
        </header>
        <table className="slot-table">
          <thead>
            <tr>
              <th>槽位</th>
              <th>用于</th>
              <th>模型</th>
              <th>Provider</th>
              <th>context 上限</th>
            </tr>
          </thead>
          <tbody>
            {MODEL_SLOTS.map((slot) => (
              <tr key={slot} data-slot={slot}>
                <td className="mono">{slot}</td>
                <td className="hint">{SLOT_LABEL[slot]}{slotLevels(slot, runMode)}</td>
                {edit ? (
                  <>
                    <td>
                      <ModelPicker spec={edit.slots[slot]} recent={view.settings.recentCustomModels} disabled={busy} onChange={(model) => setEditing({ ...edit, slots: { ...edit.slots, [slot]: { ...edit.slots[slot], model } } })} />
                    </td>
                    <td>
                      <select value={edit.slots[slot].modelProvider} onChange={(e) => setEditing({ ...edit, slots: { ...edit.slots, [slot]: { ...edit.slots[slot], modelProvider: e.target.value } } })} disabled={busy} aria-label={`${slot} 的 Model Provider`}>
                        <option value={USE_DEFAULT}>{providerText(USE_DEFAULT)}</option>
                        {modelProviderNames.map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                        {modelProviderNames.length > 0 && edit.slots[slot].modelProvider !== USE_DEFAULT && !modelProviderNames.includes(edit.slots[slot].modelProvider) ? <option value={edit.slots[slot].modelProvider}>{edit.slots[slot].modelProvider}（已删除）</option> : null}
                      </select>
                    </td>
                    <td>
                      <ContextLimitPicker spec={edit.slots[slot]} disabled={busy} onChange={(limit) => setEditing({ ...edit, slots: { ...edit.slots, [slot]: { ...edit.slots[slot], contextLimit: limit } } })} />
                    </td>
                  </>
                ) : (
                  <>
                    <td className="mono">{slots[slot].model}</td>
                    <td className="mono">{providerText(slots[slot].modelProvider)}</td>
                    <td className="mono">{limitText(slots[slot])}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="hint">context 上限：触达时自动压缩；不超过该槽位模型的窗口；改后相关会话需重启。</p>
        {edit ? (
          <div className="card-actions">
            <CardState dirty={dirty} />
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
            <button type="button" className="btn primary" onClick={() => void save()} disabled={busy}>
              {busy ? '保存中…' : '保存'}
            </button>
          </div>
        ) : null}
      </section>
    )
  }

  return (
    <div className="profile-tab" data-testid="model-profiles">
      <p className="hint">
        一个 Profile 给 6 个角色槽位各配一个模型和 Model Provider。项目在「项目设置」里引用某个 Profile 后，绑定了槽位的会话跟随它切换；没绑槽位（写死模型）的会话不受影响。修改在卡片内保存，立即写入。
      </p>
      {names.length === 0 && editing === null ? <p className="empty-hint">还没有 Profile。</p> : null}
      {names.map((n) => card(n, profiles[n], editing?.original === n ? editing : null))}
      {editing !== null && editing.original === null ? card(editing.name, editing.slots, editing) : null}
      {deleting !== null ? (
        <div className="settings-card profile-delete-confirm" role="alertdialog" aria-label={`删除 ${deleting}`} data-testid="profile-delete-confirm">
          <p>
            Profile <strong>{deleting}</strong> 正被项目 {(usage[deleting] ?? []).join('、')} 引用。
          </p>
          <p className="hint">
            {defaultProfile !== undefined && defaultProfile !== deleting
              ? `可一键把这些项目改为使用默认 Profile（当前：${defaultProfile}）后再删除；直接删除则这些项目回退为不使用 Profile，绑定槽位的会话回退到默认模型 + claude-official。`
              : '还没有可迁移的默认 Profile；直接删除会让这些项目回退为不使用 Profile，绑定槽位的会话回退到默认模型 + claude-official。'}
          </p>
          <div className="card-actions">
            <button type="button" className="btn" onClick={() => setDeleting(null)} disabled={busy}>
              取消
            </button>
            <button type="button" className="btn danger" onClick={() => void remove(deleting, false)} disabled={busy} data-testid="profile-delete-direct">
              直接删除
            </button>
            {defaultProfile !== undefined && defaultProfile !== deleting ? (
              <button type="button" className="btn primary" onClick={() => void remove(deleting, true)} disabled={busy} data-testid="profile-delete-migrate">
                改为使用默认 Profile 并删除
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {msg ? (
        <p className={msg.ok ? 'hint' : 'field-error'} data-testid="model-profiles-msg">
          {msg.text}
        </p>
      ) : null}
      <div className="provider-add">
        <button
          type="button"
          className="btn primary"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setAddMenu({ x: r.left, y: r.bottom + 4 })
          }}
          disabled={busy || editing !== null}
          data-testid="profile-add"
        >
          ＋ 新建 Profile
        </button>
      </div>
      <SmartProfilesSection view={view} createSeq={smartCreateSeq} />
      {addMenu ? (
        <PopMenu
          anchor={addMenu}
          onClose={() => setAddMenu(null)}
          items={[
            { label: '静态 Profile（配置 6 个槽位）', onClick: () => startEdit({ original: null, name: '新 Profile', slots: slotsOf(undefined) }), testId: 'profile-add-static' },
            { label: '智能 Profile（按网络选用静态 Profile）', onClick: () => setSmartCreateSeq((n) => n + 1), testId: 'profile-add-smart' }
          ]}
        />
      ) : null}
      {menu ? (
        <PopMenu
          anchor={{ x: menu.x, y: menu.y }}
          onClose={() => setMenu(null)}
          items={[
            menu.name === defaultProfile
              ? { label: '取消默认', onClick: () => void setDefault(null), testId: 'profile-unset-default' }
              : { label: '设为默认 Profile', onClick: () => void setDefault(menu.name), testId: 'profile-set-default' },
            { label: '复制为新 Profile', onClick: () => copy(menu.name) },
            { label: '删除…', danger: true, separator: true, onClick: () => askRemove(menu.name), testId: 'profile-delete' }
          ]}
        />
      ) : null}
    </div>
  )
}

/** 槽位的模型：预设别名 + 用过的自定义模型 + 自定义 id。 */
function ModelPicker({ spec, recent, disabled, onChange }: { spec: ModelSlotSpec; recent?: readonly string[]; disabled: boolean; onChange(model: string): void }): React.JSX.Element {
  const init = modelChoiceOf(spec.model, recent)
  const [choice, setChoice] = useState(init.choice)
  const [custom, setCustom] = useState(init.custom)
  const model = resolveModel(choice === CUSTOM_MODEL ? custom : choice, '')
  const valid = model !== undefined && model.length > 0
  return (
    <span className="model-picker">
      <select
        value={choice}
        onChange={(e) => {
          setChoice(e.target.value)
          if (e.target.value !== CUSTOM_MODEL) onChange(e.target.value)
        }}
        disabled={disabled}
        aria-label="模型"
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
      {choice === CUSTOM_MODEL ? (
        <input
          className="mono"
          value={custom}
          placeholder="如 glm-5.3-flash"
          aria-invalid={!valid}
          aria-label="自定义模型名"
          onChange={(e) => {
            setCustom(e.target.value)
            if (e.target.value.trim() !== '') onChange(e.target.value)
          }}
          disabled={disabled}
        />
      ) : null}
    </span>
  )
}

/**
 * 槽位的 context 上限（本机看板 TK-60 / D-9）：不限 / 200k / 400k / 600k / 自定义（k tokens）。
 * 旧 Profile 没写 contextLimit 的槽位显示缺省 400k。自定义输入非法时标红且不上传；低于 100k 等
 * 范围问题不在界面重复校验，保存时由主进程拒绝并把错误显示在卡片里。
 */
function ContextLimitPicker({ spec, disabled, onChange }: { spec: ModelSlotSpec; disabled: boolean; onChange(limit: number): void }): React.JSX.Element {
  const init = contextLimitChoiceOf(slotContextLimitOf(spec))
  const [choice, setChoice] = useState(init.choice)
  const [customK, setCustomK] = useState(init.customK)
  const invalid = choice === LIMIT_CUSTOM && resolveContextLimitChoice(choice, customK) === null
  return (
    <span className="model-picker">
      <select
        value={choice}
        onChange={(e) => {
          setChoice(e.target.value)
          if (e.target.value === LIMIT_NONE) onChange(0)
          else if (e.target.value !== LIMIT_CUSTOM) onChange(Number(e.target.value))
        }}
        disabled={disabled}
        aria-label="context 上限"
      >
        <option value={LIMIT_NONE}>不限</option>
        {[200_000, 400_000, 600_000].map((n) => (
          <option key={n} value={String(n)}>
            {n / 1000}k
          </option>
        ))}
        <option value={LIMIT_CUSTOM}>自定义…</option>
      </select>
      {choice === LIMIT_CUSTOM ? (
        <input
          className="mono"
          value={customK}
          placeholder="如 300"
          aria-invalid={invalid}
          aria-label="自定义上限（k tokens）"
          onChange={(e) => {
            setCustomK(e.target.value)
            const v = resolveContextLimitChoice(LIMIT_CUSTOM, e.target.value)
            if (v !== null && v !== undefined) onChange(v)
          }}
          disabled={disabled}
        />
      ) : null}
    </span>
  )
}
