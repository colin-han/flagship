import { useEffect, useState } from 'react'
import { elapsedText, type ResearchItem } from '@shared/research'
import { useResearch } from '../researchStore'
import { useNow } from '../useNow'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function ResearchRow({ item }: { item: ResearchItem }): React.JSX.Element {
  const now = useNow(1000)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cancel = (): void => {
    setCancelling(true)
    setError(null)
    window.flagship.researchCancel(item.id).catch((e: unknown) => {
      setCancelling(false)
      setError(`取消失败：${errMsg(e)}`)
    })
  }
  return (
    <div className="row research-row" title={item.question} data-testid="research-row">
      <span className={`dot dot-${item.status === 'running' ? 'busy' : 'waiting'}`} />
      <div className="row-body">
        <div className="row-title">调研 {item.id}</div>
        <div className="row-sub">{item.question}</div>
        <div className="row-sub" role="status">
          {error ?? (item.startedAt === undefined ? '排队中' : `已用 ${elapsedText(now - item.startedAt)}`)}
        </div>
      </div>
      <button type="button" className="btn small" onClick={cancel} disabled={cancelling} aria-label={`取消调研 ${item.id}`}>
        取消
      </button>
    </div>
  )
}

/** 左栏：进行中的调研（问题、已用时间、取消）；没有时不显示。 */
export function ResearchRows({ slug }: { slug: string }): React.JSX.Element | null {
  const view = useResearch((s) => s.view)
  const watch = useResearch((s) => s.watch)
  useEffect(() => watch(), [slug, watch])
  if (!view || view.items.length === 0) return null
  return (
    <>
      {view.items.map((i) => (
        <ResearchRow key={i.id} item={i} />
      ))}
    </>
  )
}
