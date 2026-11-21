import { useEffect, useState } from 'react'
import type { RemotePairResult, RemoteStateView } from '@shared/ipc'
import { errMsg } from '../newProjectLogic'

/**
 * 设置页「手机远程」（TK-267，mobile.md 第 4 节）：中继地址、管理口令（只写入密钥库、不回显）、配对新手机（显示二维码）、
 * 已配对手机列表与撤销、手机网页哈希。二维码在主进程本地生成，配对链接只以二维码形式出现，不以文字显示。
 */
export function RemoteSettings(): React.JSX.Element {
  const [state, setState] = useState<RemoteStateView | null>(null)
  const [relay, setRelay] = useState('')
  const [token, setToken] = useState('')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [pairing, setPairing] = useState<RemotePairResult | null>(null)
  const [hash, setHash] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void window.flagship.remoteState().then((s) => {
      if (!alive) return
      setState(s)
      setRelay(s.relayUrl ?? '')
    })
    const off = window.flagship.onRemoteState((s) => setState(s))
    return () => {
      alive = false
      off()
    }
  }, [])

  const run = async (fn: () => Promise<string | void>): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      const text = await fn()
      if (text) setMsg({ ok: true, text })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  if (!state) return <p className="hint">加载中…</p>
  const relayDirty = relay.trim() !== (state.relayUrl ?? '')
  const canPair = Boolean(state.relayUrl) && state.adminTokenSet && state.secretsAvailable && !relayDirty

  return (
    <div className="settings-own remote-settings" data-testid="remote-settings">
      <div className="settings-own-head">
        <h4>手机远程</h4>
        <span className="tag tag-own" title="这里的修改立即生效，不经底部保存栏">独立保存</span>
      </div>
      <p className="hint">
        扫码配对后，可在手机上查看各项目状态、回答讨论、发消息、暂停 / 恢复 / 重启会话。数据在电脑上用每台手机独立的密钥加密（AES-256-GCM），中继只存密文；
        快照不含代码、diff、终端输出与任何密钥。没有配对任何手机时不会发出请求。
      </p>
      {state.secretsAvailable ? null : <p className="field-error">系统密钥加密当前不可用，无法保存手机远程的密钥。</p>}

      <label className="settings-row">
        <span className="settings-label">中继地址</span>
        <div className="row">
          <input value={relay} onChange={(e) => setRelay(e.target.value)} placeholder="https://relay.example.com" disabled={busy} aria-label="中继地址" />
          <button
            type="button"
            className="btn"
            disabled={busy || !relayDirty}
            onClick={() =>
              void run(async () => {
                const s = await window.flagship.remoteSetRelay(relay)
                setState(s)
                setRelay(s.relayUrl ?? '')
                setHash(null)
                return '中继地址已保存'
              })
            }
          >
            保存地址
          </button>
        </div>
      </label>

      <label className="settings-row">
        <span className="settings-label">
          管理口令 <span className={`tag ${state.adminTokenSet ? 'tag-ok' : 'tag-missing'}`}>{state.adminTokenSet ? '已设置' : '未设置'}</span>
        </span>
        <div className="row">
          <input
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={state.adminTokenSet ? '粘贴新口令以替换' : '中继部署时设置的管理口令（只用于登记新手机）'}
            disabled={busy || !state.secretsAvailable}
            aria-label="管理口令"
          />
          <button
            type="button"
            className="btn"
            disabled={busy || token.trim() === ''}
            onClick={() =>
              void run(async () => {
                setState(await window.flagship.remoteSetAdminToken(token))
                setToken('')
                return '管理口令已加密保存'
              })
            }
          >
            保存口令
          </button>
        </div>
      </label>

      <div className="settings-row">
        <span className="settings-label">配对新手机</span>
        <div className="row">
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="名称（如：我的 iPhone）" maxLength={40} disabled={busy} aria-label="手机名称" />
          <button
            type="button"
            className="btn primary"
            disabled={busy || !canPair}
            title={canPair ? undefined : '先保存中继地址与管理口令'}
            onClick={() =>
              void run(async () => {
                setPairing(await window.flagship.remotePair(label))
                setLabel('')
              })
            }
          >
            配对新手机
          </button>
        </div>
        {pairing ? (
          <div className="remote-qr" data-testid="remote-qr">
            <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qrSvg)}`} alt={`「${pairing.label}」的配对二维码`} width={220} height={220} />
            <p className="hint">用手机相机扫码打开（链接里含该手机的密钥，只在本机显示，不要截图外传）。扫完后关闭此二维码。</p>
            <button type="button" className="btn" onClick={() => setPairing(null)}>
              关闭二维码
            </button>
          </div>
        ) : null}
      </div>

      <div className="settings-row">
        <span className="settings-label">已配对的手机</span>
        {state.devices.length === 0 ? (
          <p className="hint">（无）</p>
        ) : (
          <ul className="remote-devices">
            {state.devices.map((d) => (
              <li key={d.id} className="row">
                <span>{d.label}</span>
                <span className="hint">
                  配对于 {new Date(d.createdAt).toLocaleString()}
                  {d.lastUploadAt ? ` · 最近上传 ${new Date(d.lastUploadAt).toLocaleTimeString()}` : ''}
                </span>
                {d.lastError ? <em className="field-error">{d.lastError}</em> : null}
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const r = await window.flagship.remoteRevoke(d.id)
                      if (pairing?.id === d.id) setPairing(null)
                      if (!r.relayOk) throw new Error(r.message)
                      return r.message
                    })
                  }
                >
                  撤销
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {state.acks.length > 0 ? (
        <div className="settings-row">
          <span className="settings-label">最近的手机指令</span>
          <ul className="remote-acks">
            {state.acks
              .slice()
              .reverse()
              .map((a) => (
                <li key={`${a.cmdId}-${a.at}`} className={a.ok ? '' : 'field-error'}>
                  {new Date(a.at).toLocaleTimeString()} {a.ok ? '✓' : '✗'} {a.message}
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      <div className="settings-row">
        <span className="settings-label">手机网页哈希</span>
        <div className="row">
          <button
            type="button"
            className="btn"
            disabled={busy || !state.relayUrl}
            onClick={() =>
              void run(async () => {
                setHash(await window.flagship.remotePageHash())
              })
            }
          >
            计算 /m/ 的 SHA-256
          </button>
          {hash ? <code className="mono remote-hash">{hash}</code> : null}
        </div>
        <p className="hint">与发布说明里的哈希核对，确认中继提供的手机网页未被篡改。</p>
      </div>

      {msg ? <p className={msg.ok ? 'hint' : 'field-error'}>{msg.text}</p> : null}
    </div>
  )
}
