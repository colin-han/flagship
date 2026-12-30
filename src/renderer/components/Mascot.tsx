import spriteUrl from '../../../resources/mascot/captain-otter-sprite.png'
import { MASCOT_COLS, MASCOT_ROWS, mascotCell, type MascotPose } from '../mascotLogic'

/**
 * 海獭船长：从雪碧图里取一格显示（D-162，TK-668）。图片随 app 打包，不联网；只是装饰，对读屏隐藏。
 * size 是一格的边长（像素）。
 */
export function Mascot({ pose, size = 120, className }: { pose: MascotPose; size?: number; className?: string }): React.JSX.Element {
  const { col, row } = mascotCell(pose)
  return (
    <span
      className={className ? `mascot ${className}` : 'mascot'}
      aria-hidden="true"
      data-pose={pose}
      data-testid="mascot"
      style={{
        width: size,
        height: size,
        backgroundImage: `url(${spriteUrl})`,
        backgroundSize: `${size * MASCOT_COLS}px ${size * MASCOT_ROWS}px`,
        backgroundPosition: `${-col * size}px ${-row * size}px`
      }}
    />
  )
}
