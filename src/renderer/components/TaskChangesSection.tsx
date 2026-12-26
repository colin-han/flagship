import { useEffect, useState } from 'react'
import { TASK_CHANGES_FOLD, type TaskChanges } from '../../shared/git'

/** 复制完整哈希的按钮（点击后短暂显示"已复制"）。 */
export function CommitCopy({ hash, short }: { hash: string; short: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="mono commit-copy"
      title={`${hash}（点击复制完整哈希）`}
      onClick={() => {
        void navigator.clipboard
          .writeText(hash)
          .then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
          .catch(() => undefined)
      }}
    >
      {copied ? '已复制' : short}
    </button>
  )
}

/** 摘要行文案：分支改动带提交数，合并提交只有文件数。 */
export function changesSummary(c: TaskChanges): string {
  const files = `${c.files.length} 个文件`
  const lines = `+${c.added} −${c.removed}`
  return c.kind === 'branch' ? `${c.commits ?? 0} 个提交 · ${files} · ${lines}` : `${files} · ${lines}`
}

/** 默认只显示前 TASK_CHANGES_FOLD 个文件，expanded 时全部。 */
export function visibleFiles(c: TaskChanges, expanded: boolean): TaskChanges['files'] {
  return expanded ? c.files : c.files.slice(0, TASK_CHANGES_FOLD)
}

/** 纯展示：data 为 undefined = 加载中。标题行常驻并带摘要，点开才显示文件列表（TK-408）。 */
export function TaskChangesView({
  data,
  open,
  onToggleOpen,
  expanded,
  onToggle,
  title: heading
}: {
  /** 缺省按改动类型取名 */
  title?: string
  data: TaskChanges | undefined
  open: boolean
  onToggleOpen: () => void
  expanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  const title = heading ?? (data?.kind === 'merge' ? '合并提交的改动' : '分支改动')
  const hasFiles = data !== undefined && !data.error && data.files.length > 0
  const headHint = data === undefined ? '加载中…' : data.error ? '无法读取' : hasFiles ? changesSummary(data) : '无改动'
  return (
    <div className="task-fold task-changes" data-testid="task-changes" data-open={open}>
      <button type="button" className="task-fold-head" aria-expanded={open} onClick={onToggleOpen} data-testid="task-changes-toggle">
        <span className="task-fold-caret">{open ? '▾' : '▸'}</span>
        <span className="task-fold-title">{title}</span>
        <span className="hint task-fold-summary">{headHint}</span>
      </button>
      {open ? (
        <div className="task-fold-body">
          {data === undefined ? (
            <div className="hint">加载中…</div>
          ) : data.error ? (
            <div className="hint">无法读取改动：{data.error}</div>
          ) : data.files.length === 0 ? (
            <div className="hint">{data.kind === 'branch' ? '分支相对主工作分支暂无改动' : '合并提交没有文件改动'}</div>
          ) : (
            <>
              <ul className="task-changes-files">
                {visibleFiles(data, expanded).map((f) => (
                  <li key={f.path}>
                    <span className="mono task-changes-path" title={f.path}>{f.path}</span>
                    <span className="task-changes-stat mono">
                      {f.added === null ? '二进制' : <><span className="stat-add">+{f.added}</span> <span className="stat-del">−{f.removed}</span></>}
                    </span>
                  </li>
                ))}
              </ul>
              {data.files.length > TASK_CHANGES_FOLD ? (
                <button type="button" className="btn small" onClick={onToggle}>
                  {expanded ? '收起' : `展开全部 ${data.files.length} 个文件`}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

/** 任务详情"改动"区块：打开详情时才向主进程取一次（主进程缓存到分支 / 提交变化），不轮询。 */
export function TaskChangesSection({ taskId, status, branch, mergeCommit, version, title }: { taskId: string; status: string; branch?: string; mergeCommit?: string; version: string; title?: string }): React.JSX.Element | null {
  const [state, setState] = useState<{ key: string; data: TaskChanges | null } | undefined>()
  const [expandedFor, setExpandedFor] = useState<string | undefined>()
  const [open, setOpen] = useState(false)
  const key = `${taskId}|${status}|${branch ?? ''}|${mergeCommit ?? ''}|${version}`
  useEffect(() => {
    let alive = true
    void window.flagship
      .getTaskChanges(taskId)
      .then((data) => alive && setState({ key, data }))
      .catch(() => alive && setState({ key, data: null }))
    return () => {
      alive = false
    }
  }, [taskId, key])
  if (!branch && !mergeCommit) return null
  if (state && state.key === key && state.data === null) return null
  const data = state?.data ?? undefined
  return <TaskChangesView title={title} data={data} open={open} onToggleOpen={() => setOpen((v) => !v)} expanded={expandedFor === taskId} onToggle={() => setExpandedFor((v) => (v === taskId ? undefined : taskId))} />
}
