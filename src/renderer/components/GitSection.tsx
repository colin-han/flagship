import { useEffect, useState } from 'react'
import type { GitSessionEntry, NestedRepoStatus, RepoStatus } from '@shared/git'
import { useStore } from '../store'
import { useNow } from '../useNow'
import {
  cwdSignature,
  entryTone,
  fetchedLabel,
  formatDiff,
  GIT_POLL_MS,
  GIT_REMOTE_REF,
  GIT_RELEASE_REF,
  gitSessionRef,
  isDirty,
  rowTone,
  shouldPollGit,
  summarizeCounts
} from '../gitLogic'

/** Git 段的刷新驱动：展开且窗口可见时每 30 秒轮询；看板变化（任务合并等）、worktree 目录变化立即刷新。 */
export function useGitRefresh(expanded: boolean): void {
  const refresh = useStore((s) => s.refreshGit)
  const boardRev = useStore((s) => s.boardRev)
  const sig = useStore((s) => cwdSignature(s.sessions))
  const currentSlug = useStore((s) => s.currentSlug)

  useEffect(() => {
    if (!expanded || currentSlug === null) return
    void refresh()
  }, [expanded, currentSlug, boardRev, sig, refresh])

  useEffect(() => {
    if (!expanded) return
    let timer: ReturnType<typeof setInterval> | undefined
    const sync = (): void => {
      clearInterval(timer)
      timer = undefined
      if (shouldPollGit(expanded, document.visibilityState === 'visible')) timer = setInterval(() => void refresh(), GIT_POLL_MS)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [expanded, refresh])
}

function StatusLine({ s }: { s: RepoStatus }): React.JSX.Element {
  if (s.error !== undefined && s.branch === null && s.files.length === 0) return <span className="git-summary" title={s.error}>⚠ {s.error}</span>
  return (
    <span className="git-summary" title={s.error}>
      {summarizeCounts(s.counts)}
    </span>
  )
}

function Row({ refId, name, s, tone, badge, nested, children }: { refId: string; name: string; s: RepoStatus; tone: string; badge?: string; nested?: boolean; children?: React.ReactNode }): React.JSX.Element {
  const openDetail = useStore((st) => st.openDetail)
  const active = useStore((st) => st.detailRef === refId)
  return (
    <>
      <div className={`item git-row tone-${tone}${nested ? ' nested' : ''}${active ? ' active' : ''}`} onClick={() => openDetail(refId)} title={s.path}>
        <div className="git-line">
          <span className="mono git-name">{name}</span>
          <span className="mono git-branch">{s.branch ?? `(${s.sha ?? 'detached'})`}</span>
        </div>
        <div className="git-line sub">
          <StatusLine s={s} />
          <span className="git-diff">{formatDiff(s.vsMain)}</span>
          {badge ? <span className="tag tag-alert-warn">{badge}</span> : null}
        </div>
      </div>
      {children}
    </>
  )
}

function SessionRows({ e }: { e: GitSessionEntry }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const nested: NestedRepoStatus[] = e.status.nested
  const tone = entryTone(e)
  const badge = e.cwdKind === 'integration' && isDirty(e.status.counts) ? '应保持干净' : undefined
  return (
    <div className="git-entry">
      <div className="git-entry-main">
        {nested.length > 0 ? (
          <button type="button" className="git-expander" aria-expanded={open} aria-label="展开子仓库" onClick={() => setOpen((v) => !v)}>
            {open ? '▾' : '▸'}
          </button>
        ) : (
          <span className="git-expander-gap" />
        )}
        <div className="git-entry-body">
          <Row refId={gitSessionRef(e.session)} name={e.session} s={e.status} tone={tone} badge={badge} />
        </div>
      </div>
      {open
        ? nested.map((n) => (
            <Row key={n.rel} refId={gitSessionRef(e.session, n.rel)} name={n.rel} s={n} tone={rowTone(n)} nested />
          ))
        : null}
    </div>
  )
}

/** 右栏"Git"段的内容：主工作分支卡片 + 各会话 worktree 行。 */
export function GitBody(): React.JSX.Element {
  const git = useStore((s) => s.git)
  const refresh = useStore((s) => s.refreshGit)
  const fetchGit = useStore((s) => s.fetchGit)
  const openDetail = useStore((s) => s.openDetail)
  const activeRemote = useStore((s) => s.detailRef === GIT_REMOTE_REF)
  const activeVs = useStore((s) => s.detailRef === GIT_RELEASE_REF)
  const now = useNow(30_000)
  const snap = git.snapshot

  return (
    <div className="git-body">
      <div className="git-toolbar">
        <button type="button" className="btn small" disabled={git.refreshing} onClick={() => void refresh()}>
          {git.refreshing ? '刷新中…' : '刷新'}
        </button>
        <button type="button" className="btn small" disabled={git.fetching} onClick={() => void fetchGit()} title="git fetch --prune origin：只更新远端跟踪引用，不 pull、不 push">
          {git.fetching ? 'fetch 中…' : 'fetch 远端'}
        </button>
      </div>
      {git.error !== null ? <div className="git-error">{git.error}</div> : null}
      {snap === null ? (
        <div className="empty-hint">{git.refreshing ? '正在读取 Git 状态…' : '暂无数据'}</div>
      ) : (
        <>
          <div className="git-card">
            <div className={`item git-compare${activeRemote ? ' active' : ''}`} onClick={() => openDetail(GIT_REMOTE_REF)}>
              <span className="mono git-name">{snap.mainBranch}</span>
              <span className="git-arrow">↔</span>
              <span className="mono">{snap.remote.remoteRef ?? '远端'}</span>
              <span className="git-diff">{snap.remote.noRemote ? '无远端' : snap.remote.error !== undefined ? '⚠ 出错' : formatDiff(snap.remote)}</span>
            </div>
            <div className="git-sub" title={snap.remote.error}>
              {snap.remote.error !== undefined ? snap.remote.error : snap.remote.noRemote ? '' : fetchedLabel(snap.remote.fetchedAt, now)}
            </div>
            {snap.vsRelease ? (
              <div className={`item git-compare${activeVs ? ' active' : ''}`} onClick={() => openDetail(GIT_RELEASE_REF)} title={snap.vsRelease.error}>
                <span className="mono git-name">{snap.mainBranch}</span>
                <span className="git-arrow">↔</span>
                <span className="mono">{snap.vsRelease.branch}</span>
                <span className="git-diff">{snap.vsRelease.error !== undefined ? '⚠ 出错' : formatDiff(snap.vsRelease.diff)}</span>
              </div>
            ) : null}
          </div>
          {snap.sessions.length === 0 ? <div className="empty-hint">暂无 worktree</div> : null}
          {snap.sessions.map((e) => (
            <SessionRows key={e.session} e={e} />
          ))}
        </>
      )}
    </div>
  )
}
