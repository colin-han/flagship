import { useState } from 'react'

/**
 * 任务详情里的折叠区（TK-408）：标题行常驻（可带一行摘要），点击展开 / 收起；
 * 展开状态只在组件存活期间保持（TaskDetail 按任务号 key，换任务即重置），不持久化。
 * 收起时子内容不挂载，避免隐藏的输入框参与 Tab 与测试查询。
 */
export function TaskFold({
  title,
  summary,
  testId,
  children
}: {
  title: string
  summary?: React.ReactNode
  testId: string
  children: React.ReactNode
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="task-fold" data-testid={testId} data-open={open}>
      <button type="button" className="task-fold-head" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid={`${testId}-toggle`}>
        <span className="task-fold-caret">{open ? '▾' : '▸'}</span>
        <span className="task-fold-title">{title}</span>
        {summary ? <span className="hint task-fold-summary">{summary}</span> : null}
      </button>
      {open ? <div className="task-fold-body">{children}</div> : null}
    </div>
  )
}
