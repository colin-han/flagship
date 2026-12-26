import { useEffect, useRef, useState } from 'react'
import { errMsg } from '../newProjectLogic'
import { useStore } from '../store'

/**
 * 复制到剪贴板的小按钮（TK-569）：点击后短暂显示「已复制」，失败经 reportError 提示。
 * 点击与键盘激活都不冒泡，免得触发外层的“展开 / 打开详情”；按钮文字不可选中，手动选中复制时不会带上。
 */
export function CopyButton({ text, label, idle = '复制', className }: { /** 原文；需要现取的内容（html 主题）传函数 */ text: string | (() => Promise<string>); label: string; idle?: string; className: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className={`copy-btn ${className}`}
      data-testid="copy-button"
      aria-label={label}
      title={label}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        Promise.resolve(typeof text === 'string' ? text : text())
          .then((value) => navigator.clipboard.writeText(value))
          .then(() => {
            setCopied(true)
            clearTimeout(timer.current)
            timer.current = setTimeout(() => setCopied(false), 1500)
          })
          .catch((err: unknown) => useStore.getState().reportError(`拷贝失败：${errMsg(err)}`))
      }}
    >
      <span aria-live="polite">{copied ? '已复制' : idle}</span>
    </button>
  )
}
