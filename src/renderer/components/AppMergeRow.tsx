import { useEffect } from 'react'
import { appMergeLine, currentLine } from '@shared/appMerge'
import { useAppMerge } from '../appMergeStore'
import { MERGE_PAGE } from '../interventionLogic'
import { useStore } from '../store'
import { AppMergeBar } from './AppMergeBar'

/** 左栏「合并」一行（TK-557）：当前任务、步骤、后面还有几个；点开在主窗口看详情（TK-594）。没打开「app 自动合并」时不显示。 */
export function AppMergeRow({ slug }: { slug: string }): React.JSX.Element | null {
  const view = useAppMerge((s) => s.view)
  const watch = useAppMerge((s) => s.watch)
  const active = useStore((s) => s.selected === MERGE_PAGE)
  const select = useStore((s) => s.select)
  useEffect(() => watch(), [slug, watch])
  if (!view || (!view.enabled && !view.current)) return null
  const line = appMergeLine(view)
  return (
    <div className={`row app-merge-row${active ? ' active' : ''}`} onClick={() => select(MERGE_PAGE)} title={view.stress ? `${line}\n${currentLine(view.stress)}` : line} data-testid="app-merge-row">
      <span className={`dot dot-${view.current ? 'busy' : view.held.length > 0 ? 'waiting' : 'idle'}`} />
      <div className="row-body">
        <div className="row-title">合并</div>
        <div className="row-sub" data-testid="app-merge-line">
          {line}
        </div>
        {view.current ? <AppMergeBar current={view.current} /> : null}
        {view.stress ? (
          <>
            <div className="row-sub" data-testid="app-merge-stress-line">
              {currentLine(view.stress)}
            </div>
            <AppMergeBar current={view.stress} />
          </>
        ) : null}
      </div>
    </div>
  )
}
