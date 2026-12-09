import { useState } from 'react'
import { JEV_KEY_NAME } from '@shared/jev'
import { errMsg } from '../newProjectLogic'
import { Hint, metaOf } from './settingsParts'

/** Jev API key（triage 路由选 Jev 时用，D-88）。key 经 setEnvSecret 进加密密钥库，界面只显示「已设置 / 未设置」。 */
export function JevKeySettings({ keyPresent }: { keyPresent: boolean }): React.JSX.Element {
  const meta = metaOf('jevKey')
  const [value, setValue] = useState('')
  const [savedOverride, setSaved] = useState<boolean | null>(null)
  const saved = savedOverride ?? keyPresent
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const saveKey = async (): Promise<void> => {
    try {
      await window.flagship.setEnvSecret(JEV_KEY_NAME, value)
      setValue('')
      setSaved(value.trim() !== '')
      setMsg({ ok: true, text: value.trim() === '' ? '已清除' : '已加密保存' })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    }
  }

  return (
    <div className="settings-row" data-setting-id="jevKey" data-testid="jev-key">
      <span className="settings-label">{meta.label}</span>
      <Hint text={meta.hint ?? ''} />
      <div className="row">
        <span className="mono">{JEV_KEY_NAME}</span>
        <span className={`tag ${saved ? 'tag-ok' : 'tag-missing'}`} data-testid="jev-key-state">
          {saved ? '已设置' : '未设置'}
        </span>
        <input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Jev API key（留空保存 = 清除）" autoComplete="off" data-testid="jev-key-input" />
        <button type="button" className="btn" onClick={() => void saveKey()} data-testid="jev-key-save">
          保存
        </button>
      </div>
      {msg ? <div className={`hint ${msg.ok ? '' : 'error'}`}>{msg.text}</div> : null}
    </div>
  )
}
