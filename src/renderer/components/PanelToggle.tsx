import { shortcutKeys } from '@shared/shortcutRegistry'
import { useStore } from '../store'
import { KbdHint } from './KbdHint'

type Side = 'left' | 'right'

const LABEL: Record<Side, string> = { left: '左栏', right: '右栏' }
const SHORTCUT_ID: Record<Side, string> = { left: 'toggleLeftPanel', right: 'toggleRightPanel' }

/** 栏顶部的收起按钮（TK-405）：hover 显示快捷键，按住修饰键时 KbdHint 也显示。 */
export function PanelCollapseButton({ side }: { side: Side }): React.JSX.Element {
  const toggle = useStore((s) => s.togglePanels)
  const keys = shortcutKeys(SHORTCUT_ID[side])
  return (
    <button type="button" className="drawer-icon-btn panel-collapse-btn" aria-label={`收起${LABEL[side]}`} title={`收起${LABEL[side]}（${keys}）`} data-testid={`collapse-${side}`} onClick={() => toggle(side)}>
      {side === 'left' ? '‹' : '›'}
      <KbdHint keys={keys} className="kbd-hint-above" />
    </button>
  )
}

/** 栏收起后留下的窄边条：点它展开（收起状态下用户找得到的展开入口）。 */
export function PanelEdgeHandle({ side }: { side: Side }): React.JSX.Element {
  const toggle = useStore((s) => s.togglePanels)
  const keys = shortcutKeys(SHORTCUT_ID[side])
  return (
    <button type="button" className={`panel-edge panel-edge-${side}`} aria-label={`展开${LABEL[side]}`} title={`展开${LABEL[side]}（${keys}）`} data-testid={`expand-${side}`} onClick={() => toggle(side)}>
      {side === 'left' ? '›' : '‹'}
    </button>
  )
}
