import { useStore } from '../store'
import { hintsVisible } from '../shortcuts'

/**
 * 快捷键提示（TK-154）：组件声明自己的快捷键，如 `<KbdHint keys="⌘1" />`；
 * 按下 ⌘ / ⌥ / ⌃ 任意一个立即显示（TK-171 / TK-175，200ms 淡入，不按修饰键过滤），松开后立即隐藏。
 * 提示是浮层（position: absolute，宿主需要 position: relative），始终挂载、用 opacity 控制显隐，出现 / 消失都不影响任何元素的布局。
 * 以后新增快捷键只要在入口旁挂一个 KbdHint 即可，无需别的注册。className 用于定位变体（如 kbd-hint-row）。
 * always：一直显示、不随修饰键变化，且按钮文字在页面流里（如「等你回答」栏上的 ⌘D，className 用 kbd-hint-inline）。
 */
export function KbdHint({ keys, className, always }: { keys: string; className?: string; always?: boolean }): React.JSX.Element | null {
  const held = useStore((s) => s.heldMods)
  const visible = always === true || hintsVisible(held)
  return (
    <kbd className={`kbd-hint${visible ? ' show' : ''}${className ? ` ${className}` : ''}`} data-testid="kbd-hint" aria-hidden="true">
      {keys}
    </kbd>
  )
}
