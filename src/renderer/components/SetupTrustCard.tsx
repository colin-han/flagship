import { useState } from 'react'
import type { TrustTerminalEnd } from '@shared/types'
import { TrustTerminal } from './TrustTerminal'

interface Props {
  repoPath: string
  /** needed = 未信任（可点「去信任」）；ok = 已信任（收起成一行） */
  state: 'needed' | 'ok'
  /** 重新检查；返回是否已信任 */
  onRecheck: () => Promise<boolean>
}

/**
 * 建项目助手聊天里的「仓库信任」系统卡片（TK-490）：不是助手说的话。未信任时提供「去信任」，
 * 点击后在卡片内展开与预检面板相同的 {@link TrustTerminal}（在仓库里运行 claude，用户在 Claude Code 自己的提示里确认），
 * 结束后重新检查：通过变为「已信任 ✓」并收起，没通过可以再点。
 */
export function SetupTrustCard({ repoPath, state, onRecheck }: Props): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  if (state === 'ok') {
    return (
      <div className="setup-msg system setup-trust-card ok" data-testid="setup-trust-card" data-state="ok">
        已信任 ✓ <span className="hint">仓库已被 Claude Code 信任</span>
      </div>
    )
  }

  const ended = (end: TrustTerminalEnd): void => {
    setOpen(false)
    void onRecheck().then((ok) => setMessage(ok || end.trusted ? null : '没有完成信任（claude 已退出），可以再次点击「去信任」'))
  }
  const close = (): void => {
    // 卸载 TrustTerminal 即结束临时进程；关闭前刚接受信任也会在重新检查里体现
    setOpen(false)
    void onRecheck()
  }

  return (
    <div className="setup-msg system setup-trust-card needed" data-testid="setup-trust-card" data-state="needed">
      <p>这个仓库还没有被 Claude Code 信任，确认后才能创建项目。（助手仍可读仓库、写草案。）</p>
      {!open && (
        <div className="row">
          <button type="button" className="btn small primary" data-testid="setup-trust-start" onClick={() => { setMessage(null); setOpen(true) }}>
            去信任
          </button>
          <em className="hint">在内置终端里运行 claude，按 Claude Code 的提示确认信任；确认后自动重新检查</em>
        </div>
      )}
      {open && (
        <div className="trust-terminal-wrap">
          <div className="row">
            <em className="hint">请在下面的终端里按 Claude Code 的提示确认信任此仓库（需要登录时按提示完成）</em>
            <button type="button" className="btn small" data-testid="setup-trust-close" onClick={close}>
              关闭终端
            </button>
          </div>
          <TrustTerminal repoPath={repoPath} onEnd={ended} onError={(m) => { setOpen(false); setMessage(m) }} />
        </div>
      )}
      {message && (
        <em className="hint" role="status" data-testid="setup-trust-message">
          {message}
        </em>
      )}
    </div>
  )
}
