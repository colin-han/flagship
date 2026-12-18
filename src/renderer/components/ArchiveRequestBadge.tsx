import { useActiveArchiveRequest } from '../archiveRequests'
import { archiveButtonText } from '../archiveLogic'
import { useStore } from '../store'
import { ARCHIVE_REQUEST_STATUS_LABEL } from '@shared/archiveRequest'

/**
 * 归档前沟通（§11）的状态展示：总览卡片 / 已关闭分组的「归档」按钮在有进行中的请求时变成「继续归档」并带状态徽标；
 * 侧栏在当前项目有请求时显示一条提示和「继续归档」。点了都打开归档弹窗（沟通中视图或确认框）。
 */
export function ArchiveButton({ slug, className, disabled, testId, title, onClick }: { slug: string; className: string; disabled?: boolean; testId: string; title: string; onClick(): void }): React.JSX.Element {
  const req = useActiveArchiveRequest(slug)
  return (
    <>
      {req ? (
        <span className={`archive-request-badge status-${req.status}`} data-testid={`archive-request-badge-${slug}`}>
          {ARCHIVE_REQUEST_STATUS_LABEL[req.status]}
        </span>
      ) : null}
      <button type="button" className={className} disabled={disabled} onClick={onClick} data-testid={testId} title={req ? '继续归档：查看归档沟通进度或确认清单' : title}>
        {archiveButtonText(req)}
      </button>
    </>
  )
}

export function SidebarArchiveBanner({ slug }: { slug: string | null }): React.JSX.Element | null {
  const req = useActiveArchiveRequest(slug ?? undefined)
  const open = useStore((s) => s.openArchiveDialog)
  if (!slug || !req) return null
  return (
    <div className={`sidebar-archive-banner status-${req.status}`} data-testid="sidebar-archive-banner">
      <span>
        {ARCHIVE_REQUEST_STATUS_LABEL[req.status]}
        {req.discussionId ? <span className="mono">（{req.discussionId}）</span> : null}
      </span>
      <button type="button" className="btn small" onClick={() => open(slug, 'archive')} data-testid="sidebar-archive-continue">
        继续归档
      </button>
    </div>
  )
}
