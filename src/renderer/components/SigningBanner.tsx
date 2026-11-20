import { SETUP_SIGNING_COMMAND, shouldWarnSigning } from '@shared/signing'
import { useStore } from '../store'

/** 顶部提醒：app 是 ad-hoc 签名时，每次更新后 macOS 都会重新弹出钥匙串 / 隐私授权确认（TK-220）。 */
export function SigningBanner(): React.JSX.Element | null {
  const signing = useStore((s) => s.signing)
  const dismiss = useStore((s) => s.dismissSigningNotice)
  if (!signing || !shouldWarnSigning(signing)) return null
  return (
    <div className="update-banner warn" role="alert" data-testid="signing-banner">
      <span>
        当前 app 没有稳定的代码签名证书，每次更新后 macOS 都会重新弹出钥匙串 / 隐私授权确认。在终端运行 <code className="mono">{SETUP_SIGNING_COMMAND}</code>（会弹一次系统密码确认），之后的版本就会用固定证书签名。
      </span>
      <span className="update-banner-actions">
        <button type="button" className="btn small" onClick={() => void dismiss()}>
          不再提醒
        </button>
      </span>
    </div>
  )
}
