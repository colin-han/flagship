import { useEffect, useState } from 'react'
import type { CliInstallState } from '@shared/externalMessages'
import { useExternal } from '../externalStore'
import { errMsg } from '../newProjectLogic'

/** 设置 → 外部消息（D-117）：安装 / 移除 `flagship` 命令行工具，管理来源。修改立即生效，不走底部保存栏。 */
export function ExternalSettings(): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: () => Promise<void>): Promise<void> => {
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errMsg(e))
    }
  }
  return (
    <div className="external-settings" data-testid="external-settings">
      <CliCard run={run} />
      <SourcesCard run={run} />
      {error ? (
        <div className="form-error" role="alert" data-testid="external-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}

type Run = (fn: () => Promise<void>) => Promise<void>

function CliCard({ run }: { run: Run }): React.JSX.Element {
  const [cli, setCli] = useState<CliInstallState | null>(null)
  useEffect(() => {
    let alive = true
    void window.flagship.cliState().then((s) => alive && setCli(s)).catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])
  return (
    <section className="settings-card" data-testid="cli-card" data-state={cli?.state}>
      <h4>命令行工具</h4>
      <p className="external-hint">
        本机上的其他程序用 <code>flagship send</code> 给正在运行的会话发消息。安装会在 <code>{cli?.linkPath ?? '~/.local/bin/flagship'}</code> 建一个指向 app 内部的链接，app 更新后不用重装。
      </p>
      {cli?.state === 'conflict' ? <p className="external-conflict">{cli.linkPath} 已存在，不是 Flagship 建的链接（{cli.detail}）。请先自行移走，再安装。</p> : null}
      {cli?.state === 'installed' && !cli.inPath ? <p className="external-hint">已安装，但 ~/.local/bin 不在你的 PATH 里；请用完整路径调用，或把它加进 PATH。</p> : null}
      <div className="external-row">
        <span>{cli === null ? '正在检查…' : cli.state === 'installed' ? '已安装' : '未安装'}</span>
        {cli?.state === 'installed' ? (
          <button type="button" className="btn" data-testid="cli-uninstall" onClick={() => void run(async () => setCli(await window.flagship.cliUninstall()))}>
            移除命令行工具
          </button>
        ) : (
          <button type="button" className="btn" data-testid="cli-install" disabled={cli?.state !== 'absent'} onClick={() => void run(async () => setCli(await window.flagship.cliInstall()))}>
            安装命令行工具
          </button>
        )}
      </div>
      {cli ? (
        <p className="external-hint">
          也可以直接调用完整路径：<code>{cli.cliPath}</code>
        </p>
      ) : null}
    </section>
  )
}

function SourcesCard({ run }: { run: Run }): React.JSX.Element {
  const sources = useExternal((s) => s.sources)
  return (
    <section className="settings-card" data-testid="external-sources">
      <h4>来源</h4>
      <p className="external-hint">每个来源第一次发消息时会请你确认。移除后，它下次发消息会重新询问。</p>
      {sources.length === 0 ? <p className="external-hint">还没有来源。</p> : null}
      {sources.map((s) => (
        <div key={s.name} className="external-row" data-testid="external-source" data-decision={s.decision}>
          <span className="external-source-name">{s.name}</span>
          <span className={`external-decision ${s.decision}`}>{s.decision === 'allowed' ? '已允许' : '已拒绝'}</span>
          <button type="button" className="btn" onClick={() => void run(() => window.flagship.externalSetSource(s.name, s.decision === 'allowed' ? 'denied' : 'allowed'))}>
            {s.decision === 'allowed' ? '改为拒绝' : '改为允许'}
          </button>
          <button type="button" className="btn" onClick={() => void run(() => window.flagship.externalRemoveSource(s.name))}>
            移除
          </button>
        </div>
      ))}
    </section>
  )
}
