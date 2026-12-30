import { useStore } from '../store'

/** 点开任务详情的链接：编号加标题。 */
export function TaskLink({ id }: { id: string }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const title = useStore((s) => s.tasks.find((t) => t.id === id)?.title)
  return (
    <button type="button" className="link-btn" onClick={() => openDetail(id)}>
      {id}
      {title ? ` ${title}` : ''}
    </button>
  )
}
