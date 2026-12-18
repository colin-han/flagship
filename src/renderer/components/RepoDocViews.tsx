import { useEffect, useMemo, useRef, useState } from 'react'
import type { Discussion } from '@shared/types'
import { diffRows } from '@flagship/board-core'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { bindHint, bindPathProblem, bindingBadges, canCompareWithRepo, repoKindLabel, topicTextOf } from '../repoDocLogic'
import { PopMenu, type PopMenuItem } from './PopMenu'
import { DiffRowView } from './DiscussionLog'
import { TopicFrame, useTextTopic, useTopicInfo } from './HtmlTopic'

/**
 * 讨论入库（D-74）的界面：讨论详情里的绑定条
 * （路径、类型标记、状态标记、与仓库文件对比、绑定 / 改路径 / 解除 / 放弃草稿）。规格见 docs/requirements/discussion-repo.md §6。
 */

/** 与仓库文件对比：md / text 逐行差异（仓库 → 草稿），html 两版并排。 */
export function RepoCompare({ d, onClose }: { d: Discussion; onClose(): void }): React.JSX.Element {
  const html = d.topicFormat === 'html'
  const text = d.topicFormat === 'text'
  const draftInfo = useTopicInfo(d)
  const draftText = useTextTopic(d)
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
  const rows = useMemo(() => {
    if (cur?.value?.kind === 'md' && !html) return diffRows(cur.value.content, topicTextOf(d))
    if (cur?.value?.kind === 'text' && text && typeof draftText === 'string') return diffRows(cur.value.content, draftText)
    return []
  }, [cur, d, html, text, draftText])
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
      {cur?.value?.kind === 'text' && text ? (
        typeof draftText === 'string' ? (
          <>
            <div className="qdiff-legend">
              <ins className="qdiff-add">草稿新增</ins> <del className="qdiff-del">仓库里的内容被改掉</del> · 仓库文件 → 当前草稿
            </div>
            <div className="qdiff" data-testid="repo-compare-diff-text">
              {rows.map((row, k) => (
                <DiffRowView key={k} row={row} />
              ))}
            </div>
          </>
        ) : (
          <div className="hint">草稿加载中…</div>
        )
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
            {d.repoPath !== undefined && repoKindLabel(d.repoPath) ? <span className="tag doc-badge doc-badge-kind" data-testid="repo-kind">{repoKindLabel(d.repoPath)}</span> : null}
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
          <span className="hint repo-bind-hint" data-testid="repo-bind-hint">{bindHint()}</span>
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
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="相对仓库根目录，如 docs/design/plan.md 或 src/index.ts" data-testid="repo-path-input" autoFocus disabled={busy} aria-label={pending.kind === 'bind' ? '绑定的仓库文件路径' : '新路径'} />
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
