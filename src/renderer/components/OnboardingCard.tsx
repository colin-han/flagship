import { useCallback, useMemo, useState } from 'react'
import { useStore } from '../store'
import { loadDismissed, saveDismissed, type CardId } from '../onboardingLogic'

/** 空态说明卡片（TK-453）：一句说明 + 可选示例输入（点击填入输入框，不发送）+ 可选操作按钮 + 关闭按钮。 */
export function OnboardingCard({
  testid,
  title,
  children,
  examples,
  onPickExample,
  actions,
  onClose
}: {
  testid: string
  title: string
  children: React.ReactNode
  examples?: readonly string[]
  onPickExample?(text: string): void
  actions?: React.ReactNode
  onClose?(): void
}): React.JSX.Element {
  return (
    <div className="onboarding-card" data-testid={testid}>
      <div className="onboarding-card-head">
        <strong>{title}</strong>
        {onClose ? (
          <button type="button" className="reply-bar-close" aria-label="关闭说明" title="关闭，不再显示" data-testid={`${testid}-close`} onClick={onClose}>
            ×
          </button>
        ) : null}
      </div>
      <div className="onboarding-card-body">{children}</div>
      {examples && examples.length > 0 ? (
        <div className="onboarding-examples" data-testid={`${testid}-examples`}>
          {examples.map((x) => (
            <button key={x} type="button" className="onboarding-example" title="点击填入输入框（不会直接发送）" onClick={() => onPickExample?.(x)}>
              {x}
            </button>
          ))}
        </div>
      ) : null}
      {actions ? <div className="onboarding-card-actions">{actions}</div> : null}
    </div>
  )
}

/** 某张卡片在当前项目里是否已被用户关闭（按项目记在本机 localStorage）。 */
export function useCardDismissed(id: CardId): [boolean, () => void] {
  const slug = useStore((s) => s.currentSlug) ?? ''
  const [rev, setRev] = useState(0)
  const storage = typeof localStorage === 'undefined' ? undefined : localStorage
  // rev 变化表示刚写过存储，需要重新读
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const dismissed = useMemo(() => loadDismissed(storage, slug).has(id), [storage, slug, id, rev])
  const dismiss = useCallback(() => {
    saveDismissed(storage, slug, id)
    setRev((n) => n + 1)
  }, [storage, slug, id])
  return [dismissed, dismiss]
}
