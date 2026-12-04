import { useEffect, useMemo, useRef, useState } from 'react'
import type { Discussion } from '@shared/types'
import { diffRows, relativeTime } from '@shared/discussionLog'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { errMsg } from '../newProjectLogic'
import { docRowItems } from '../boardMenu'
import { bindPathProblem, bindingBadges, boundDiscussions, canCompareWithRepo, filterBoundDiscussions, topicTextOf } from '../repoDocLogic'
import { DISCUSSION_STATUS_LABEL } from './labels'
import { MenuZone } from './BoardMenu'
import { PopMenu, type PopMenuItem } from './PopMenu'
import { DiffRowView } from './DiscussionLog'
import { TopicFrame, useTopicInfo } from './HtmlTopic'

/**
 * 讨论入库（D-74）的界面：右栏「文档」分组（已绑定仓库文件的讨论）、讨论详情里的绑定条
 * （路径、状态标记、与仓库文件对比、绑定 / 改路径 / 解除 / 放弃草稿）。规格见 docs/requirements/discussion-repo.md §6。
 */

function DocRow({ d }: { d: Discussion }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const active = useStore((s) => s.detailRef === d.id)
  const setPinned = useStore((s) => s.setDiscussionPinned)
  const now = useNow()
  const badges = bindingBadges(d)
  return (
    <MenuZone build={() => docRowItems(d)}>
      <div className={`item doc-item${active ? ' active' : ''}${d.pinned ? ' pinned' : ''}`} data-testid="doc-item" data-doc={d.id} onClick={() => openDetail(d.id)}>
        <div className="item-title">
          <span className="mono item-id">{d.id}</span>
          <span className="item-text" data-testid="doc-title">
            {d.title}
          </span>
          <button
            type="button"
            className={`pin-btn${d.pinned ? ' on' : ''}`}
            aria-pressed={d.pinned === true}
            aria-label={d.pinned ? `取消 Pin ${d.id}` : `Pin ${d.id}`}
            title={d.pinned ? '取消 Pin' : 'Pin：置顶'}
            data-testid="doc-pin"
            onClick={(e) => {
              e.stopPropagation()
              void setPinned(d.id, !d.pinned)
            }}
          >
            📌
          </button>
        </div>
        <div className="item-sub doc-sub">
          <span className="mono doc-path" title={d.repoPath} data-testid="doc-path">
            {d.repoPath}
          </span>
          <span className="doc-time">{relativeTime(d.updatedAt, new Date(now))}</span>
        </div>
        {badges.length > 0 || d.status === 'settled' ? (
          <div className="item-sub">
            {d.status === 'settled' ? <span className={`tag tag-${d.status}`}>{DISCUSSION_STATUS_LABEL[d.status]}</span> : null}
            {badges.map((b) => (
              <span key={b.key} className={`tag doc-badge doc-badge-${b.key}`} data-testid={`doc-badge-${b.key}`}>
                {b.text}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </MenuZone>
  )
}

/** 右栏「文档」分组的内容：搜索框（标题、路径、内容）+ 列表。 */
export function DocList({ discussions }: { discussions: readonly Discussion[] }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const bound = useMemo(() => boundDiscussions(discussions), [discussions])
  const shown = useMemo(() => filterBoundDiscussions(bound, query), [bound, query])
  return (
    <>
      <input className="doc-search" type="search" placeholder="搜索文档标题、路径与内容" value={query} onChange={(e) => setQuery(e.target.value)} data-testid="doc-search" aria-label="搜索文档" />
      {bound.length === 0 ? <div className="empty-hint">还没有绑定仓库文件的讨论。在主入口 @ 一个文件即可新建。</div> : null}
      {bound.length > 0 && shown.length === 0 ? <div className="empty-hint">没有匹配的文档</div> : null}
      {shown.map((d) => (
        <DocRow key={d.id} d={d} />
      ))}
    </>
  )
}

/** 与仓库文件对比：md 逐行差异（仓库 → 草稿），html 两版并排。 */
export function RepoCompare({ d, onClose }: { d: Discussion; onClose(): void }): React.JSX.Element {
  const html = d.topicFormat === 'html'
  const draftInfo = useTopicInfo(d)
  const [repo, setRepo] = useState<{ key: string; value: Awaited<ReturnType<typeof window.flagship.discussionRepoVersion>>; error?: string } | null>(null)
  const key = `${d.id}:${d.questionVersion ?? 1}:${d.repoSeen ?? ''}`
  useEffect(() => {
    let alive = true
    window.flagship
      .discussionRepoVersion(d.id)
      .then((value) => alive && setRepo({ key, value }))
      .catch((e: unknown) => alive && setRepo({ key, value: null, error: errMsg(e) }))
    return () => {
      alive = false
    }
  }, [d.id, key])
  const cur = repo?.key === key ? repo : null
  const rows = useMemo(() => (cur?.value?.kind === 'md' ? diffRows(cur.value.content, topicTextOf(d)) : []), [cur, d])
  return (
    <div className="repo-compare" data-testid="repo-compare">
      <div className="qhistory-head">
        <strong>与仓库文件对比（{d.repoPath}）</strong>
        <button type="button" className="link-btn" data-testid="repo-compare-close" onClick={onClose}>
          关闭
        </button>
      </div>
      {cur === null ? <div className="hint">加载中…</div> : null}
      {cur?.error ? <div className="composer-error">读取仓库文件失败：{cur.error}</div> : null}
      {cur && cur.value === null && !cur.error ? <div className="hint">仓库里还没有这个文件（定论时会新建）。</div> : null}
      {cur?.value?.kind === 'md' && !html ? (
        <>
          <div className="qdiff-legend">
            <ins className="qdiff-add">草稿新增</ins> <del className="qdiff-del">仓库里的内容被改掉</del> · 仓库文件 → 当前草稿
          </div>
          <div className="qdiff" data-testid="repo-compare-diff">
            {rows.map((row, k) => (
              <DiffRowView key={k} row={row} />
            ))}
          </div>
        </>
      ) : null}
      {cur?.value?.kind === 'html' && html ? (
        <div className="topic-compare" data-testid="repo-compare-html">
          <div className="topic-compare-side">
            <div className="qdiff-legend">仓库文件</div>
            <TopicFrame info={{ url: cur.value.url, main: 'index.html', layout: 'flow', version: 0 }} title="仓库文件" testid="repo-compare-frame-repo" />
          </div>
          <div className="topic-compare-side">
            <div className="qdiff-legend">当前草稿</div>
            {draftInfo ? <TopicFrame info={draftInfo} title="当前草稿" testid="repo-compare-frame-draft" /> : <div className="hint">加载中…</div>}
          </div>
        </div>
      ) : null}
    </div>
  )
}

type Pending = { kind: 'bind' | 'rename' } | { kind: 'unbind' | 'discard' }

/**
 * 讨论详情里的绑定条：标题下的绑定路径（点击复制）+ 状态标记 +「与仓库文件对比」+ 文档菜单（绑定仓库文件 / 改路径 / 解除绑定 / 放弃草稿）。
 * 没有绑定的讨论只显示「绑定仓库文件…」。解除绑定与放弃草稿是破坏性的，要在条内确认。
 */
function PendingButton({ banner }: { banner: PendingBanner }): React.JSX.Element {
  return (
    <button type="button" className="repo-pending" data-testid="pending-banner" onClick={banner.onJump}>
      有 {banner.count} 条待回答的提问（共 {banner.total} 题）· 点击跳到第一条
    </button>
  )
}

/** 待回答提示条（TK-396）：与绑定条同一行，占满剩余宽度，点击跳到第一条待回答的提问。 */
export interface PendingBanner {
  count: number
  total: number
  onJump(): void
}

export function RepoBindingBar({ d, compareOpen, onToggleCompare, banner }: { d: Discussion; compareOpen: boolean; onToggleCompare(): void; banner?: PendingBanner }): React.JSX.Element {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const reportError = useStore((s) => s.reportError)
  const [pending, setPending] = useState<Pending | null>(null)
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [copied, setCopied] = useState(false)
  const menuBtn = useRef<HTMLButtonElement>(null)
  const bound = d.repoPath !== undefined && d.repoPath !== ''
  const badges = bindingBadges(d)
  const canCompare = canCompareWithRepo(d)

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      setPending(null)
      await refreshBoard()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const submitPath = (): void => {
    const problem = bindPathProblem(path, bound ? d.repoPath : undefined)
    if (problem) return setError(problem)
    void run(() => window.flagship.discussionBind(d.id, path.trim()))
  }
  const copyPath = (): void => {
    if (d.repoPath === undefined) return
    navigator.clipboard
      .writeText(d.repoPath)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((e: unknown) => reportError(`拷贝失败：${errMsg(e)}`))
  }
  const openMenu = (): void => {
    const r = menuBtn.current?.getBoundingClientRect()
    setMenu(r ? { x: r.left, y: r.bottom + 2 } : { x: 0, y: 0 })
  }
  const startPath = (kind: 'bind' | 'rename'): void => {
    setError(null)
    setPath(kind === 'rename' ? (d.repoPath ?? '') : '')
    setPending({ kind })
  }
  const items: PopMenuItem[] = bound
    ? [
        { key: 'rename', label: '改路径…', testId: 'repo-menu-rename', onClick: () => startPath('rename') },
        ...(d.repoDraft ? [{ key: 'discard', label: '放弃草稿…', testId: 'repo-menu-discard', danger: true, separator: true, onClick: () => (setError(null), setPending({ kind: 'discard' })) }] : []),
        { key: 'unbind', label: '解除绑定…', testId: 'repo-menu-unbind', danger: true, separator: !d.repoDraft, onClick: () => (setError(null), setPending({ kind: 'unbind' })) }
      ]
    : [{ key: 'bind', label: '绑定仓库文件…', testId: 'repo-menu-bind', onClick: () => startPath('bind') }]

  return (
    <div className="repo-bar" data-testid="repo-bar" data-bound={bound ? 'true' : 'false'}>
      <div className="repo-bar-row">
        {bound ? (
          <>
            <button type="button" className="repo-path mono" data-testid="repo-path" title="点击复制路径" onClick={copyPath}>
              📄 {d.repoPath}
            </button>
            {copied ? <span className="hint">已复制</span> : null}
            {badges.map((b) => (
              <span key={b.key} className={`tag doc-badge doc-badge-${b.key}`} data-testid={`repo-badge-${b.key}`}>
                {b.text}
              </span>
            ))}
            {banner ? <PendingButton banner={banner} /> : <span className="topic-spacer" />}
            {canCompare ? (
              <button type="button" className="btn small" data-testid="repo-compare-btn" aria-expanded={compareOpen} onClick={onToggleCompare}>
                {compareOpen ? '收起对比' : '与仓库文件对比'}
              </button>
            ) : null}
          </>
        ) : banner ? (
          <PendingButton banner={banner} />
        ) : (
          <span className="topic-spacer" />
        )}
        <button ref={menuBtn} type="button" className="btn small" data-testid="repo-menu-btn" aria-haspopup="menu" disabled={busy} onClick={openMenu}>
          {bound ? '文档 ▾' : '绑定仓库文件…'}
        </button>
      </div>
      {menu ? <PopMenu anchor={menu} items={items} onClose={() => setMenu(null)} /> : null}
      {pending && (pending.kind === 'bind' || pending.kind === 'rename') ? (
        <form
          className="repo-bar-form"
          data-testid="repo-path-form"
          onSubmit={(e) => {
            e.preventDefault()
            submitPath()
          }}
        >
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="相对仓库根目录，如 docs/design/plan.md" data-testid="repo-path-input" autoFocus disabled={busy} aria-label={pending.kind === 'bind' ? '绑定的仓库文件路径' : '新路径'} />
          <button type="submit" className="btn small primary" data-testid="repo-path-ok" disabled={busy}>
            {pending.kind === 'bind' ? '绑定' : '改路径'}
          </button>
          <button type="button" className="btn small" data-testid="repo-path-cancel" disabled={busy} onClick={() => setPending(null)}>
            取消
          </button>
          {pending.kind === 'rename' ? <span className="hint">文件存在时 app 在主工作分支上 git mv 并提交</span> : null}
        </form>
      ) : null}
      {pending && (pending.kind === 'unbind' || pending.kind === 'discard') ? (
        <div className="repo-bar-form repo-confirm" data-testid="repo-confirm" role="alert">
          <span>{pending.kind === 'unbind' ? '解除绑定后文件留在仓库，讨论保留当前主题作为普通主题，之后不再同步。确认解除？' : '放弃草稿后，主题回到仓库里的文件内容，草稿不可恢复。确认放弃？'}</span>
          <button
            type="button"
            className="btn small danger"
            data-testid="repo-confirm-ok"
            disabled={busy}
            onClick={() => void run(() => (pending.kind === 'unbind' ? window.flagship.discussionBind(d.id, null) : window.flagship.discussionDiscardDraft(d.id)))}
          >
            {pending.kind === 'unbind' ? '解除绑定' : '放弃草稿'}
          </button>
          <button type="button" className="btn small" data-testid="repo-confirm-cancel" disabled={busy} onClick={() => setPending(null)}>
            取消
          </button>
        </div>
      ) : null}
      {error ? (
        <div className="composer-error" data-testid="repo-error">
          {error}
        </div>
      ) : null}
    </div>
  )
}
