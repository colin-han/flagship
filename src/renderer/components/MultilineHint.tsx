import { useEffect, useRef, useState } from 'react'
import type { ComposerKey } from '../composerLogic'
import { dismissHint, hintStorage, isHintDismissed, multilineHintText, MULTILINE_HINT_MS, shouldShowHint } from '../multilineHintLogic'

export interface MultilineHintState {
  open: boolean
  /** 在 onKeyDown 里调用：从单行切入多行（Shift+Enter）时弹出提示。 */
  noteKey: (key: ComposerKey, value: string) => void
  pause: () => void
  resume: () => void
  dismissForever: () => void
}

/**
 * 输入框的多行提示（TK-286）：每个输入框各持一份状态；2 秒后自动淡出，鼠标悬停时暂停计时，「不再显示」写入偏好后全部输入框都不再提示。
 */
export function useMultilineHint(): MultilineHintState {
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const remaining = useRef(MULTILINE_HINT_MS)
  const startedAt = useRef(0)

  const clear = (): void => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  const arm = (): void => {
    clear()
    startedAt.current = Date.now()
    timer.current = setTimeout(() => {
      timer.current = null
      remaining.current = MULTILINE_HINT_MS
      setOpen(false)
    }, remaining.current)
  }

  useEffect(() => clear, [])

  return {
    open,
    noteKey: (key, value) => {
      if (!shouldShowHint(key, value, isHintDismissed(hintStorage()))) return
      remaining.current = MULTILINE_HINT_MS
      setOpen(true)
      arm()
    },
    pause: () => {
      if (timer.current === null) return
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current))
      clear()
    },
    resume: () => {
      if (open && timer.current === null) arm()
    },
    dismissForever: () => {
      dismissHint(hintStorage())
      clear()
      remaining.current = MULTILINE_HINT_MS
      setOpen(false)
    }
  }
}

/** 浮在输入框左上角的提示（绝对定位，不挤占布局；按钮不抢输入框焦点）。 */
export function MultilineHint({ hint }: { hint: MultilineHintState }): React.JSX.Element | null {
  if (!hint.open) return null
  return (
    <div className="multiline-hint" role="status" data-testid="multiline-hint" onMouseEnter={hint.pause} onMouseLeave={hint.resume}>
      <span>{multilineHintText()}</span>
      <button type="button" className="multiline-hint-dismiss" onMouseDown={(e) => e.preventDefault()} onClick={hint.dismissForever}>
        不再显示
      </button>
    </div>
  )
}
