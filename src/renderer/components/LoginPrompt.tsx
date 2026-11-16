import { useState } from 'react'
import type { LoginAction, LoginProfileState } from '@shared/login'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { describeLogin } from '../loginLogic'
import { shortTarget } from '../routing'

function useLoginAction(): { run: (a: LoginAction) => void; error: string | null } {
  const [error, setError] = useState<string | null>(null)
  return {
    error,
    run: (a) => {
      setError(null)
      window.flagship.loginAction(a).catch((e: unknown) => setError(errMsg(e)))
    }
  }
}

function PromptModal({ s }: { s: LoginProfileState }): React.JSX.Element {
  const slug = useStore((st) => st.currentSlug)
  const ui = describeLogin(s, slug)
  const [runner, setRunner] = useState<string | undefined>(undefined)
  const { run, error } = useLoginAction()
  const chosen = runner ?? s.defaultRunner ?? s.candidates[0] ?? ''
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label={ui.title} data-testid="login-dialog">
        <h3>{ui.title}</h3>
        <p>{ui.text}</p>
        <label className="settings-row">
          <span className="settings-label">在哪个会话的终端里登录（会向它输入 /login）</span>
          <select value={chosen} onChange={(e) => setRunner(e.target.value)}>
            {s.candidates.map((c) => (
              <option key={c} value={c}>
                {shortTarget(c, slug)}
                {s.sessions.includes(c) ? '（需要登录）' : ''}
              </option>
            ))}
          </select>
        </label>
        <p className="hint">登录本身（浏览器授权、选择登录方式）由你在终端里完成；Flagship 不会代填、也不会读取任何凭据。</p>
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={chosen === ''} onClick={() => run({ action: 'start', profile: s.profile, runner: chosen })}>
            登录
          </button>
          <button type="button" className="btn" onClick={() => run({ action: 'later', profile: s.profile })}>
            稍后
          </button>
        </div>
      </div>
    </div>
  )
}

function FailedModal({ s }: { s: LoginProfileState }): React.JSX.Element {
  const slug = useStore((st) => st.currentSlug)
  const ui = describeLogin(s, slug)
  const { run, error } = useLoginAction()
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label={ui.title} data-testid="login-failed-dialog">
        <h3>{ui.title}</h3>
        <p>{ui.text}</p>
        {ui.failures.length > 0 ? (
          <ul>
            {ui.failures.map((f) => (
              <li key={f.session}>
                <span className="mono">{f.session}</span>：{f.detail}
              </li>
            ))}
          </ul>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" onClick={() => run({ action: 'relogin', profile: s.profile })}>
            重新登录
          </button>
          <button type="button" className="btn" onClick={() => run({ action: 'restart', profile: s.profile })}>
            重启这些会话
          </button>
          <button type="button" className="btn" onClick={() => run({ action: 'ignore', profile: s.profile })}>
            忽略
          </button>
        </div>
      </div>
    </div>
  )
}

/** agent 需要重新登录：确认框（prompt / failed）与顶部进度条（等待登录 / 验证 / 恢复中）。 */
export function LoginPrompt(): React.JSX.Element | null {
  const view = useStore((s) => s.login)
  const slug = useStore((s) => s.currentSlug)
  const { run } = useLoginAction()
  const select = useStore((st) => st.select)
  const startIntervene = useStore((st) => st.startIntervene)
  if (view.profiles.length === 0) return null
  return (
    <>
      {view.profiles.map((s) => {
        if (s.phase === 'prompt') return <PromptModal key={`${s.profile}:prompt`} s={s} />
        if (s.phase === 'failed') return <FailedModal key={`${s.profile}:failed`} s={s} />
        const ui = describeLogin(s, slug)
        return (
          <div key={s.profile} className="login-bar" role="status" data-testid="login-bar">
            <span>{ui.text}</span>
            {ui.interveneTarget ? (
              <button
                type="button"
                className="btn small primary"
                data-testid="login-intervene"
                title="切换到该会话的终端并解除只读（离开该会话后自动恢复只读）"
                onClick={() => {
                  const target = ui.interveneTarget as string
                  select(target)
                  void startIntervene(target)
                }}
              >
                打开终端并干预
              </button>
            ) : null}
            {s.phase === 'waiting' ? (
              <button type="button" className="btn small" onClick={() => run({ action: 'cancel', profile: s.profile })}>
                取消
              </button>
            ) : null}
          </div>
        )
      })}
    </>
  )
}
