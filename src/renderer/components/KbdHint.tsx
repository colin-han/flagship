import { useStore } from '../store'
import { hintsVisible } from '../shortcuts'

/**
 * 快捷键提示（TK-154）：组件声明自己的快捷键，如 `<KbdHint keys="⌘1" />`；
 * 按住 ⌘ / ⌥ / ⌃ 任意一个超过 400ms 后，所有 KbdHint 一起显示（TK-171，不按修饰键过滤），松开后隐藏。
 * 以后新增快捷键只要在入口旁挂一个 KbdHint 即可，无需别的注册。className 用于定位变体（如 kbd-hint-row）。
 */
export function KbdHint({ keys, className }: { keys: string; className?: string }): React.JSX.Element | null {
  const held = useStore((s) => s.heldMods)
  if (!hintsVisible(held)) return null
  return (
    <kbd className={`kbd-hint${className ? ` ${className}` : ''}`} data-testid="kbd-hint" aria-hidden="true">
      {keys}
    </kbd>
  )
}
