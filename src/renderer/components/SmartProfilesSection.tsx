import { useState } from 'react'
import type { SettingsView } from '@shared/ipc'
import type { SmartProfile, SmartProfiles } from '@shared/smartProfiles'
import { errMsg } from '../newProjectLogic'
import { currentNetworkLine, emptySmart, newRuleRow, rowsOfRules, rulesOfRows, smartNameError, type RuleRow } from '../smartProfileForm'
import { PopMenu } from './PopMenu'
import { CardState } from './settingsParts'
import { useNetworkState } from '../useNetworkState'

/**
 * 设置页——智能 Profile（TK-333）：每个智能 Profile 一张卡片，映射表「网关 IP / MAC → 静态 Profile」可增删改；
 * 显示当前网络与已确认的静态 Profile。卡内保存，立即写入 settings.json。
 */

interface Editing {
  original: string | null
  name: string
  rows: RuleRow[]
}

const usageLine = (users: readonly string[]): string => (users.length > 0 ? `被项目 ${users.join('、')} 引用` : '未被项目引用')

export function SmartProfilesSection({ view, createSeq }: { view: SettingsView; createSeq: number }): React.JSX.Element | null {
  const smart: SmartProfiles = view.settings.smartProfiles ?? {}
  const statics = Object.keys(view.settings.modelProfiles ?? {})
  const usage = view.modelProfileUsage ?? {}
  const defaultProfile = view.settings.defaultModelProfile
  const net = useNetworkState()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null)

  // 父组件每点一次「新建 → 智能 Profile」createSeq 加一：渲染期进入新建编辑（避免 effect 里 setState）
  const [seenSeq, setSeenSeq] = useState(createSeq)
  if (createSeq !== seenSeq) {
    setSeenSeq(createSeq)
    let name = '智能 Profile'
    for (let i = 2; smart[name] !== undefined || statics.includes(name); i++) name = `智能 Profile ${i}`
    setEditing({ original: null, name, rows: [newRuleRow()] })
    setMsg(null)
  }

  const save = async (): Promise<void> => {
    if (!editing) return
    const nameErr = smartNameError(editing.name, [...statics, ...Object.keys(smart)], editing.original)
    if (nameErr) return setMsg({ ok: false, text: nameErr })
    const r = rulesOfRows(editing.rows, statics)
    if ('error' in r) return setMsg({ ok: false, text: r.error })
    const name = editing.name.trim()
    const prev = editing.original !== null ? smart[editing.original] : undefined
    const def: SmartProfile = { ...(prev ?? emptySmart()), gateways: r.rules }
    setBusy(true)
    setMsg(null)
    try {
      await window.flagship.updateSettings({ smartProfiles: { ...smart, [name]: def } })
      setMsg({ ok: true, text: `已保存智能 Profile ${name}` })
      setEditing(null)
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  const remove = async (name: string): Promise<void> => {
    if (name === defaultProfile) return setMsg({ ok: false, text: `${name} 是默认 Profile，不能删除：请先把其他 Profile 设为默认` })
    const users = usage[name] ?? []
    const warn = users.length > 0 ? `智能 Profile ${name} 正被项目 ${users.join('、')} 引用。删除后这些项目回退为不使用 Profile，绑定槽位的会话回退到默认模型 + claude-official。\n\n确定删除？` : `确定删除智能 Profile ${name}？`
    if (!window.confirm(warn)) return
    setBusy(true)
    setMsg(null)
    try {
      const next = { ...smart }
      delete next[name]
      await window.flagship.updateSettings({ smartProfiles: Object.keys(next).length > 0 ? next : null })
      setMsg({ ok: true, text: `已删除智能 Profile ${name}` })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  const setDefault = async (name: string | null): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      await window.flagship.updateSettings({ defaultModelProfile: name })
      setMsg({ ok: true, text: name === null ? '已取消默认 Profile' : `已把智能 Profile ${name} 设为默认 Profile` })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  const setRow = (edit: Editing, id: number, patch: Partial<RuleRow>): void => setEditing({ ...edit, rows: edit.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) })

  const card = (name: string, def: SmartProfile, edit: Editing | null): React.JSX.Element => {
    const isNew = edit !== null && edit.original === null
    const users = usage[name] ?? []
    const dirty = edit !== null && (isNew || JSON.stringify(rulesOfRows(edit.rows, statics)) !== JSON.stringify({ rules: def.gateways }))
    const gw = net?.gateway
    return (
      <section key={isNew ? '__new-smart' : name} className="settings-card profile-card smart-card" data-testid={edit ? 'smart-profile-editor' : `smart-profile-${name}`}>
        <header className="card-head">
          {isNew ? (
            <input className="profile-name-input" value={edit.name} onChange={(e) => setEditing({ ...edit, name: e.target.value })} disabled={busy} aria-label="智能 Profile 名" />
          ) : (
            <h4>
              {name}
              <span className="tag smart-badge">智能</span>
              {name === defaultProfile ? <span className="tag default-badge">默认</span> : null}
            </h4>
          )}
          {isNew ? null : (
            <span className="hint card-usage" data-testid="profile-usage">
              {usageLine(users)}
            </span>
          )}
          {edit === null ? (
            <span className="card-head-actions">
              <button type="button" className="btn small" onClick={() => setEditing({ original: name, name, rows: rowsOfRules(def.gateways) })} disabled={busy || editing !== null}>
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
        <p className="hint smart-current" data-testid="smart-current">
          {currentNetworkLine(name, def, net, users.length > 0 || name === defaultProfile)}
        </p>
        <table className="slot-table smart-rules" data-testid="smart-rules">
          <thead>
            <tr>
              <th>网关 IP</th>
              <th>网关 MAC</th>
              <th>静态 Profile</th>
              {edit ? <th aria-label="操作" /> : null}
            </tr>
          </thead>
          <tbody>
            {edit
              ? edit.rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <input className="mono" value={r.ip} placeholder="192.168.1.1" onChange={(e) => setRow(edit, r.id, { ip: e.target.value })} disabled={busy} aria-label="网关 IP" />
                    </td>
                    <td>
                      <input className="mono" value={r.mac} placeholder="留空 = 只按 IP 匹配" onChange={(e) => setRow(edit, r.id, { mac: e.target.value })} disabled={busy} aria-label="网关 MAC" />
                    </td>
                    <td>
                      <select value={r.profile} onChange={(e) => setRow(edit, r.id, { profile: e.target.value })} disabled={busy} aria-label="静态 Profile">
                        <option value="">（选择）</option>
                        {statics.map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <button type="button" className="btn-icon" aria-label="删除这一行" title="删除这一行" onClick={() => setEditing({ ...edit, rows: edit.rows.filter((x) => x.id !== r.id) })} disabled={busy}>
                        ×
                      </button>
                    </td>
                  </tr>
                ))
              : def.gateways.map((g) => (
                  <tr key={`${g.ip}/${g.mac ?? ''}`} className={gw && gw.ip === g.ip && (gw.mac === undefined || g.mac === undefined || gw.mac === g.mac) ? 'current' : undefined}>
                    <td className="mono">{g.ip}</td>
                    <td className="mono">{g.mac ?? <span className="hint">（只按 IP）</span>}</td>
                    <td>{g.profile}</td>
                  </tr>
                ))}
            {!edit && def.gateways.length === 0 ? (
              <tr>
                <td colSpan={3} className="hint">
                  还没有映射：遇到新网络时会弹窗让你选择，确认后自动记下
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {edit ? (
          <>
            <div className="row-inline">
              <button type="button" className="btn small" onClick={() => setEditing({ ...edit, rows: [...edit.rows, newRuleRow()] })} disabled={busy}>
                ＋ 添加映射
              </button>
              {gw ? (
                <button type="button" className="btn small" onClick={() => setEditing({ ...edit, rows: [...edit.rows, newRuleRow({ ip: gw.ip, mac: gw.mac ?? '' })] })} disabled={busy} data-testid="smart-add-current">
                  ＋ 添加当前网络（{gw.ip}）
                </button>
              ) : null}
            </div>
            <div className="card-actions">
              <CardState dirty={dirty} />
              <button type="button" className="btn" onClick={() => setEditing(null)} disabled={busy}>
                取消
              </button>
              <button type="button" className="btn primary" onClick={() => void save()} disabled={busy} data-testid="smart-save">
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          </>
        ) : null}
      </section>
    )
  }

  const names = Object.keys(smart)
  if (names.length === 0 && editing === null && msg === null) return null
  return (
    <div className="smart-profiles" data-testid="smart-profiles">
      <h4 className="settings-subhead">智能 Profile</h4>
      <p className="hint">智能 Profile 不直接配置槽位，而是按当前网络（默认网关的 IP + MAC）选用一个静态 Profile。IP 和 MAC 都取到的网络，第一次确认后会自动切换；新网络，或只有 IP 的网络，切换时先暂停使用它的会话，弹窗确认后再继续。</p>
      {net?.localNetwork === 'unresolved' ? (
        <p className="hint" data-testid="local-network-unresolved">
          暂时没取到网关 MAC（本地网络权限正常，可能网关还没应答），目前只按网关 IP 识别；下次检测会重试。
        </p>
      ) : null}
      {net?.localNetwork === 'unavailable' ? (
        <p className="field-error" data-testid="local-network-hint">
          未获本地网络权限（系统对 app 隐藏了本机 ARP 表），无法区分同 IP 的不同网络（目前只按网关 IP 识别）。{' '}
          <button type="button" className="btn small" onClick={() => void window.flagship.openLocalNetworkSettings()} data-testid="open-local-network-settings">
            打开「本地网络」隐私设置
          </button>
        </p>
      ) : null}
      {names.map((n) => card(n, smart[n] as SmartProfile, editing?.original === n ? editing : null))}
      {editing !== null && editing.original === null ? card(editing.name, emptySmart(), editing) : null}
      {msg ? (
        <p className={msg.ok ? 'hint' : 'field-error'} data-testid="smart-profiles-msg">
          {msg.text}
        </p>
      ) : null}
      {menu ? (
        <PopMenu
          anchor={{ x: menu.x, y: menu.y }}
          onClose={() => setMenu(null)}
          items={[
            menu.name === defaultProfile ? { label: '取消默认', onClick: () => void setDefault(null) } : { label: '设为默认 Profile', onClick: () => void setDefault(menu.name) },
            { label: '删除…', danger: true, separator: true, onClick: () => void remove(menu.name), testId: 'smart-delete' }
          ]}
        />
      ) : null}
    </div>
  )
}
