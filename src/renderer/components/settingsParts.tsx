import { useState } from 'react'
import type { SettingEffect } from '@shared/ipc'
import { EFFECT_LABEL } from '../settingsLogic'
import { ITEMS, isLongHint, type SettingItem } from '../settingsLayout'

/**
 * 设置页通用小部件（TK-327）：生效时机注记、可展开说明、表单行、卡片。
 * 生效时机是低调的灰色小字（图标 + tooltip），与「保存方式」（卡片内按钮 / 底部保存栏）在视觉上分开。
 */

const EFFECT_SHORT: Record<SettingEffect, { icon: string; text: string }> = {
  immediate: { icon: '⚡', text: '立即生效' },
  sessions: { icon: '↻', text: '新会话生效' },
  'restart-app': { icon: '⟳', text: '重启 app 后生效' }
}

export function Effect({ kind }: { kind: SettingEffect | undefined }): React.JSX.Element | null {
  if (!kind) return null
  const s = EFFECT_SHORT[kind]
  return (
    <span className={`effect-note effect-note-${kind}`} title={`生效时机：${EFFECT_LABEL[kind]}`} data-effect={kind}>
      <span aria-hidden="true">{s.icon}</span> {s.text}
    </span>
  )
}

/** 说明：默认一行，较长时收起并可展开。 */
export function Hint({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const long = isLongHint(text)
  return (
    <span className={`hint settings-hint${long && !open ? ' clamp' : ''}`}>
      {text}
      {long ? (
        <button type="button" className="settings-hint-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开'}
        </button>
      ) : null}
    </span>
  )
}

export const metaOf = (id: string): SettingItem => ITEMS.find((i) => i.id === id) ?? { id, section: 'general', label: id, fields: [], keys: [] }

/** 表单内的一行（自带标签的场景）。 */
export function Row({ label, effect, hint, error, children }: { label: string; effect?: SettingEffect; hint?: string; error?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <label className="settings-row">
      <span className="settings-label">
        {label} <Effect kind={effect} />
      </span>
      {children}
      {hint ? <Hint text={hint} /> : null}
      {error ? <em className="field-error">{error}</em> : null}
    </label>
  )
}

/**
 * 卡内保存状态，沿用 TK-329「模型与运行」表单的视觉（`.save-state`：● 未保存 / ✓ 已保存）。
 * 保存失败时显示错误；TK-328 的 settingsKit `DirtyState` 合并后可替换。
 */
export function CardState({ dirty, msg }: { dirty: boolean; msg?: { ok: boolean; text: string } | null }): React.JSX.Element | null {
  if (msg && !msg.ok) return <span className="form-error">{msg.text}</span>
  if (dirty) return <span className="save-state dirty" role="status">● 未保存</span>
  return msg ? <span className="save-state saved" role="status">✓ {msg.text}</span> : null
}
