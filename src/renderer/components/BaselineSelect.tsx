import { useCallback, useState } from 'react'
import { shortTime, type QuestionRevision } from '@flagship/board-core'
import type { TopicSource } from '@shared/discussionRepo'
import { topicSourceLabel } from '../repoDocLogic'
import { Who } from '../useNames'
import { FloatingPanel } from './FloatingPanel'

/** 版本来源的小标记（绑定仓库文件的讨论）：来自提交 abc1234 / 草稿 / 已入库；没有来源信息为 null。 */
const sourceMeta = (source: TopicSource | undefined): React.ReactNode => {
  const label = topicSourceLabel(source)
  return label ? <span className="qh-source" data-testid="qh-source">{` · ${label}`}</span> : null
}

/**
 * 对比基准选择框（TK-570）：下拉列表就是主题的修改记录（当前版本 → 第 N 次修改 … → 最初版本），
 * 选某次修改 = 与那次修改之前的版本比较；每项可「看全文」；另有「不比较」。
 */
export function BaselineSelect({ revisions, baseline, open, onOpenChange, onSelect, onView, loading, currentSource }: {
  revisions: readonly QuestionRevision[]
  baseline: number | null
  open: boolean
  onOpenChange(open: boolean): void
  onSelect(baseline: number | 'none'): void
  /** 看某个版本的全文；null = 回到当前版本 */
  onView(version: number | null): void
  loading: boolean
  currentSource?: TopicSource
}): React.JSX.Element {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const close = useCallback(() => onOpenChange(false), [onOpenChange])
  const done = (action: () => void): void => {
    action()
    close()
  }
  const item = (key: string, active: boolean, onClick: () => void, title: string, meta?: React.ReactNode, reason?: string, view?: number): React.JSX.Element => (
    <li key={key} className={`qh-item${active ? ' active' : ''}`}>
      <button type="button" className="qh-btn" aria-current={active} data-testid={`qh-${key}`} onClick={() => done(onClick)}>
        <span className="qh-dot" aria-hidden />
        <span className="qh-title">{title}</span>
        {meta ? <span className="qh-meta">{meta}</span> : null}
      </button>
      {reason ? <div className="qh-reason">{reason}</div> : null}
      {view !== undefined ? (
        <button type="button" className="link-btn qh-full" data-testid={`qh-full-${key}`} onClick={() => done(() => onView(view))}>
          看全文
        </button>
      ) : null}
    </li>
  )
  const oldest = revisions[0]
  return (
    <>
      <button ref={setAnchor} type="button" className="btn small" data-testid="baseline-select" aria-haspopup="dialog" aria-expanded={open} title="选择对比基准（主题的修改记录）" onClick={() => onOpenChange(!open)}>
        {baseline === null ? '不比较' : `对比 v${baseline}`} ▾
      </button>
      {open && anchor ? (
        <FloatingPanel anchor={anchor} onClose={close} className="qhistory topic-history-menu" label="修改记录" testid="question-history">
          <div className="qhistory-head">
            <strong>修改记录</strong>
            <span className="hint">选一项作为对比基准</span>
          </div>
          {loading ? <div className="hint">加载中…</div> : null}
          <ol className="qh-list" data-testid="question-history-list">
            {item('current', false, () => onView(null), '当前版本', sourceMeta(currentSource))}
            {[...revisions].reverse().map((r) =>
              item(
                `rev-${r.n}`,
                baseline === r.n,
                () => onSelect(r.n),
                `第 ${r.n} 次修改`,
                <>
                  {shortTime(r.editedAt)} · <Who name={r.editedBy} plain />
                  {sourceMeta(r.afterSource)}
                </>,
                r.reason,
                r.n
              )
            )}
            {oldest ? item('initial', false, () => onSelect(oldest.n), '最初版本', sourceMeta(oldest.beforeSource), undefined, oldest.n) : null}
          </ol>
          <button type="button" className="qh-btn" aria-current={baseline === null} data-testid="qh-none" onClick={() => done(() => onSelect('none'))}>
            不比较
          </button>
        </FloatingPanel>
      ) : null}
    </>
  )
}
