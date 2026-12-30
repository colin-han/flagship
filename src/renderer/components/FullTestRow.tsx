import { useEffect } from 'react'
import { fullTestLine, fullTestPassed } from '@shared/fullTest'
import { useFullTest } from '../fullTestStore'
import { FULL_TEST_PAGE } from '../interventionLogic'
import { useStore } from '../store'
import { AppMergeBar } from './AppMergeBar'

/** 左栏「全量测试」一行：进度或上次结果，点开在主窗口看详情。没设全量测试命令时不显示。 */
export function FullTestRow({ slug }: { slug: string }): React.JSX.Element | null {
  const view = useFullTest((s) => s.view)
  const watch = useFullTest((s) => s.watch)
  const active = useStore((s) => s.selected === FULL_TEST_PAGE)
  const select = useStore((s) => s.select)
  useEffect(() => watch(), [slug, watch])
  if (!view || (!view.configured && !view.current)) return null
  const line = fullTestLine(view)
  const failed = view.last !== undefined && !fullTestPassed(view.last)
  return (
    <div className={`row app-merge-row${active ? ' active' : ''}`} onClick={() => select(FULL_TEST_PAGE)} title={line} data-testid="full-test-row">
      <span className={`dot dot-${view.current ? 'busy' : failed ? 'waiting' : 'idle'}`} />
      <div className="row-body">
        <div className="row-title">全量测试</div>
        <div className="row-sub" data-testid="full-test-line">
          {line}
        </div>
        {view.current ? <AppMergeBar current={view.current} label="全量测试进度" /> : null}
      </div>
    </div>
  )
}
