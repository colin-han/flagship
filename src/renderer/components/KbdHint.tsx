import { useStore } from '../store'
import { modsMatch, modsOfKeys } from '../shortcuts'

/**
 * 快捷键提示（TK-154）：组件声明自己的快捷键，如 `<KbdHint keys="⌘1" />`；
 * 只在按住的修饰键恰好等于 keys 里的修饰键（⌘ / ⌥⌘ / ⇧⌘ …）并超过 400ms 后显示。
 * 以后新增快捷键只要在入口旁挂一个 KbdHint 即可，无需别的注册。className 用于定位变体（如 kbd-hint-float）。
 */
export function KbdHint({ keys, className }: { keys: string; className?: string }): React.JSX.Element | null {
  const held = useStore((s) => s.heldMods)
  if (!modsMatch(held, modsOfKeys(keys))) return null
  return (
    <kbd className={`kbd-hint${className ? ` ${className}` : ''}`} data-testid="kbd-hint" aria-hidden="true">
      {keys}
    </kbd>
  )
}
