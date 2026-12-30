import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { WELCOME_STEPS } from '../onboardingLogic'
import { Mascot } from './Mascot'

/**
 * 首次启动欢迎页（TK-453）：3–4 步说明，可随时跳过；看完或跳过都写「已看过」标记（主进程，数据目录下的 welcome-seen）。
 * 帮助菜单「欢迎指南」可以重新打开。
 */
export function WelcomeDialog(): React.JSX.Element | null {
  const open = useStore((s) => s.welcomeOpen)
  return open ? <WelcomeBody /> : null
}

/** 只在打开时挂载：每次打开都从第 1 步开始。 */
function WelcomeBody(): React.JSX.Element {
  const close = useStore((s) => s.closeWelcome)
  const [step, setStep] = useState(0)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [close])
  const cur = WELCOME_STEPS[step]
  const last = step === WELCOME_STEPS.length - 1
  return (
    <div className="modal-backdrop" data-testid="welcome-backdrop">
      <div className="modal welcome-dialog" role="dialog" aria-label="欢迎指南" data-testid="welcome-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="welcome-progress" data-testid="welcome-progress">
          第 {step + 1} / {WELCOME_STEPS.length} 步
        </div>
        <Mascot pose={cur.pose} size={96} className="welcome-mascot" />
        <h3 data-testid="welcome-title">{cur.title}</h3>
        {cur.lines.map((l) => (
          <p key={l}>{l}</p>
        ))}
        <div className="row actions">
          <button type="button" className="btn" onClick={close} data-testid="welcome-skip">
            {last ? '关闭' : '跳过'}
          </button>
          {step > 0 ? (
            <button type="button" className="btn" onClick={() => setStep(step - 1)} data-testid="welcome-prev">
              上一步
            </button>
          ) : null}
          {last ? (
            <button type="button" className="btn primary" onClick={close} data-testid="welcome-done">
              开始使用
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => setStep(step + 1)} data-testid="welcome-next">
              下一步
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
