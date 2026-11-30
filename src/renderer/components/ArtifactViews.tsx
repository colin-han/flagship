import { useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactContent, ArtifactListItem } from '@shared/artifacts'
import { useStore } from '../store'
import { composerKeyAction, composerKeyOf, isMacPlatform, sendButtonTitle, sendKeyHint } from '../composerLogic'
import { MultilineHint, useMultilineHint } from './MultilineHint'
import { AttachmentStrip } from './Attachments'
import { Markdown } from './Markdown'
import { MenuZone } from './BoardMenu'
import { Who } from '../useNames'
import { useNow } from '../useNow'
import { useFocusRequest } from '../useFocusRequest'
import { useRestartBlocker } from '../useRestartBlocker'
import { useTypingPing } from '../useTypingPing'
import { useDetailAttachments } from '../useDetailAttachments'
import { artifactRowItems } from '../boardMenu'
import { artifactTimeText, itemsFromHits, renameProblem } from '../artifactLogic'
import { artifactIdOfRef, artifactRef } from './labels'
import { errMsg } from '../newProjectLogic'

/**
 * Artifact（项目文档，TK-340 / D-64）的界面：右栏「Artifact」段（搜索 / Pin / 按更新排序 / 右键菜单）、
 * 详情面板（预览 md / html + 讨论 + 输入框）、改名对话框。后端见 docs/requirements/artifacts.md。
 */

/** 右栏 Artifact 行的右键菜单动作：Pin / 取消 Pin、改名、在 Finder 中显示（打开 / 拷贝走通用动作）。 */
function useArtifactActions(): { pin(id: string, pinned: boolean): void; rename(id: string): void; reveal(id: string): void } {
  const refresh = useStore((s) => s.refreshArtifacts)
  const reportError = useStore((s) => s.reportError)
  const openRename = useStore((s) => s.openArtifactRename)
  return {
    pin: (id, pinned) =>
      void window.flagship
        .artifactPin(id, pinned)
        .then(() => refresh())
        .catch((e: unknown) => reportError(`Pin 失败：${errMsg(e)}`)),
    rename: (id) => openRename(id),
    reveal: (id) => void window.flagship.artifactOpenExternal(id, true).catch((e: unknown) => reportError(`在 Finder 中显示失败：${errMsg(e)}`))
  }
}

function ArtifactRow({ doc, snippet }: { doc: ArtifactListItem; snippet?: string }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const active = useStore((s) => s.detailRef === artifactRef(doc.id))
  const now = useNow()
  const act = useArtifactActions()
  return (
    <MenuZone
      build={() => artifactRowItems(doc)}
      extra={(a) => {
        if (a.type !== 'artifact') return false
        if (a.op === 'pin' || a.op === 'unpin') act.pin(a.id, a.op === 'pin')
        else if (a.op === 'rename') act.rename(a.id)
        else act.reveal(a.id)
        return true
      }}
    >
      <div className={`item artifact-item${active ? ' active' : ''}${doc.pinned ? ' pinned' : ''}`} data-testid="artifact-item" data-doc={doc.id} onClick={() => openDetail(artifactRef(doc.id))}>
        <div className="item-title">
          <span className="item-text" data-testid="artifact-title">
            {doc.title}
          </span>
          {doc.pending > 0 ? (
            <span className="artifact-pending" title={`有 ${doc.pending} 条讨论还没提交进仓库（每天 00:00 或文档下次被改写时入库）`} data-testid="artifact-pending">
              ●
            </span>
          ) : null}
          <button
            type="button"
            className={`pin-btn${doc.pinned ? ' on' : ''}`}
            aria-pressed={doc.pinned}
            aria-label={doc.pinned ? `取消 Pin ${doc.title}` : `Pin ${doc.title}`}
            title={doc.pinned ? '取消 Pin' : 'Pin：置顶'}
            data-testid="artifact-pin"
            onClick={(e) => {
              e.stopPropagation()
              act.pin(doc.id, !doc.pinned)
            }}
          >
            📌
          </button>
        </div>
        <div className="item-sub artifact-sub">
          <span className="mono artifact-path" title={doc.id}>
            {doc.id}
          </span>
          <span className="artifact-time">{artifactTimeText(doc.mtime, now)}</span>
        </div>
        {snippet ? <div className="artifact-snippet">{snippet}</div> : null}
      </div>
    </MenuZone>
  )
}

/** 右栏「Artifact」段的内容：搜索框 + 列表。项目没配置 Artifact 目录时整段不出现（由调用方判断 artifacts === null）。 */
export function ArtifactList({ docs }: { docs: ArtifactListItem[] }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const rev = useStore((s) => s.artifactChange.rev)
  const [hits, setHits] = useState<{ query: string; items: ArtifactListItem[]; snippets: Record<string, string> } | null>(null)
  const q = query.trim()
  // 按标题与内容实时过滤（后端搜索，防抖 200ms；文档变化后重搜）
  useEffect(() => {
    if (q === '') return
    let alive = true
    const timer = setTimeout(() => {
      window.flagship
        .artifactSearch(q)
        .then((h) => {
          if (!alive) return
          const snippets: Record<string, string> = {}
          for (const x of h) if (x.field === 'content' && x.snippet && snippets[x.doc.id] === undefined) snippets[x.doc.id] = x.snippet
          setHits({ query: q, items: itemsFromHits(h, docs), snippets })
        })
        .catch(() => alive && setHits({ query: q, items: [], snippets: {} }))
    }, 200)
    return () => {
      alive = false
      clearTimeout(timer)
    }
    // docs 变化（Pin / 改名后列表更新）时也要重新套用最新状态
  }, [q, rev, docs])
  const shown = q === '' ? docs : hits !== null && hits.query === q ? hits.items : null
  return (
    <>
      <input className="artifact-search" type="search" placeholder="搜索文档标题与内容" value={query} onChange={(e) => setQuery(e.target.value)} data-testid="artifact-search" aria-label="搜索文档" />
      {docs.length === 0 ? <div className="empty-hint">目录下还没有文档</div> : null}
      {shown === null ? <div className="empty-hint">搜索中…</div> : null}
      {shown !== null && q !== '' && shown.length === 0 ? <div className="empty-hint">没有匹配的文档</div> : null}
      {shown?.map((d) => <ArtifactRow key={d.id} doc={d} {...(q !== '' && hits?.snippets[d.id] ? { snippet: hits.snippets[d.id] } : {})} />)}
    </>
  )
}

/** 改名对话框：输入新路径（相对 Artifact 目录），成功后列表与详情面板同步更新。 */
export function ArtifactRenameDialog(): React.JSX.Element | null {
  const id = useStore((s) => s.artifactRenaming)
  const close = useStore((s) => s.openArtifactRename)
  const doc = useStore((s) => s.artifacts?.find((d) => d.id === s.artifactRenaming))
  if (id === null || !doc) return null
  return <RenameForm key={id} doc={doc} onClose={() => close(null)} />
}

function RenameForm({ doc, onClose }: { doc: ArtifactListItem; onClose(): void }): React.JSX.Element {
  const [path, setPath] = useState(doc.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const refresh = useStore((s) => s.refreshArtifacts)
  const problem = renameProblem(doc, path)
  const submit = async (): Promise<void> => {
    if (problem || busy) return
    setBusy(true)
    setError(null)
    try {
      const newId = await window.flagship.artifactRename(doc.id, path.trim())
      await refresh()
      const st = useStore.getState()
      if (st.detailRef === artifactRef(doc.id)) st.openDetail(artifactRef(newId)) // 详情面板跟着改名后的文档
      onClose()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="modal-backdrop" role="presentation">
      <form
        className="modal"
        role="dialog"
        aria-label="文档改名"
        data-testid="artifact-rename-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <h3>改名 / 移动文档</h3>
        <label>
          <span>新路径（相对 Artifact 目录，{doc.folder ? '文件夹路径' : '文件路径，扩展名保持 .md / .html'}）</span>
          <input autoFocus value={path} onChange={(e) => setPath(e.target.value)} disabled={busy} data-testid="artifact-rename-input" />
        </label>
        <p className="hint">已被 git 跟踪的文件用 git mv 移动；讨论记录与 Pin 一起迁移，并提交到主工作分支。</p>
        {error ? <div className="form-error">{error}</div> : problem && path !== doc.id ? <div className="form-error">{problem}</div> : null}
        <div className="row actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={busy || problem !== null} data-testid="artifact-rename-ok">
            {busy ? '改名中…' : '改名'}
          </button>
        </div>
      </form>
    </div>
  )
}

/** 详情面板里的文档：上部预览（md 渲染 / html 沙箱 iframe）、标题栏操作、下部讨论历史与输入框。 */
export function ArtifactDetail({ id }: { id: string }): React.JSX.Element {
  const ref = artifactRef(id)
  const rev = useStore((s) => s.artifactChange)
  const listed = useStore((s) => s.artifacts?.find((d) => d.id === id))
  const openRename = useStore((s) => s.openArtifactRename)
  const refresh = useStore((s) => s.refreshArtifacts)
  const act = useArtifactActions()
  const [data, setData] = useState<{ id: string; content: ArtifactContent; url: string } | null>(null)
  const [loadError, setLoadError] = useState<{ id: string; message: string } | null>(null)
  // 打开 / 文档被改写 / 讨论变化（推送）时重新读取；换文档时旧数据按 id 区分，不在 effect 里同步清空
  useEffect(() => {
    if (rev.docs !== undefined && !rev.docs.includes(id) && data?.id === id) return
    let alive = true
    Promise.all([window.flagship.artifactGet(id), window.flagship.artifactPreviewUrl(id)])
      .then(([content, url]) => alive && (setData({ id, content, url }), setLoadError(null)))
      .catch((e: unknown) => alive && setLoadError({ id, message: errMsg(e) }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, rev])

  const cur = data?.id === id ? data : null
  const doc = listed ?? cur?.content.doc
  // 预览地址带版本号：文档被改写后 iframe 重新加载
  const frameKey = `${id}:${doc?.mtime ?? 0}`

  const draft = useStore((s) => s.drafts[ref] ?? '')
  useTypingPing(draft)
  const setDraftFor = useStore((s) => s.setDraft)
  const setDraft = (text: string): void => setDraftFor(ref, text)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const blockingProps = useRestartBlocker(`artifact-reply:${id}`, draft.trim() !== '' || busy)
  const replyRef = useRef<HTMLTextAreaElement>(null)
  const replyHint = useMultilineHint()
  useFocusRequest(ref, replyRef)
  const att = useDetailAttachments(ref, draft, setDraft, replyRef)
  const now = useNow()

  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || busy) return
    setBusy(true)
    setError(null)
    try {
      await window.flagship.artifactSend(id, att.build())
      att.done()
      setDraft('')
      const [content, url] = await Promise.all([window.flagship.artifactGet(id), window.flagship.artifactPreviewUrl(id)])
      setData({ id, content, url })
      void refresh()
    } catch (e) {
      setError(`发送失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const history = cur?.content.history ?? []
  const endRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' })
  }, [history.length])
  const kind = doc?.kind
  const preview = useMemo(() => {
    if (!cur) return null
    if (kind === 'html') {
      // sandbox 只给 allow-scripts：不给 allow-same-origin（文档脚本拿不到 app 的任何权限），也不暴露 preload
      return <iframe key={frameKey} className="artifact-frame" sandbox="allow-scripts" src={cur.url} title={doc?.title ?? id} data-testid="artifact-html-frame" />
    }
    return (
      <div className="artifact-md" data-testid="artifact-md">
        <Markdown imageBase={cur.url}>{cur.content.content === '' ? '（空文档）' : cur.content.content}</Markdown>
      </div>
    )
  }, [cur, kind, frameKey, doc?.title, id])

  return (
    <>
      <div className="drawer-meta artifact-meta">
        <div className="field">
          <span className="field-label">路径</span>
          <span className="field-value mono" data-testid="artifact-detail-path">
            {id}
          </span>
        </div>
        <div className="artifact-actions">
          <button type="button" className="btn small" onClick={() => openRename(id)} data-testid="artifact-rename-btn" disabled={!doc}>
            改名
          </button>
          <button type="button" className="btn small" onClick={() => void window.flagship.artifactOpenExternal(id, false).catch((e: unknown) => setError(`打开失败：${errMsg(e)}`))} data-testid="artifact-open-external" disabled={!doc}>
            在外部打开
          </button>
          <button type="button" className="btn small" onClick={() => act.reveal(id)} disabled={!doc}>
            在 Finder 中显示
          </button>
          <button type="button" className={`btn small${doc?.pinned ? ' on' : ''}`} aria-pressed={doc?.pinned === true} onClick={() => doc && act.pin(id, !doc.pinned)} disabled={!doc}>
            {doc?.pinned ? '取消 Pin' : 'Pin'}
          </button>
        </div>
      </div>
      <div className="artifact-body">
        <div className="artifact-preview" data-testid="artifact-preview" data-kind={kind ?? ''}>
          {loadError?.id === id && !cur ? <div className="empty-hint">{loadError.message}</div> : preview ?? <div className="empty-hint">加载中…</div>}
        </div>
        <div className="artifact-discussion drawer-scroll" data-testid="artifact-discussion">
          {history.length === 0 ? <div className="empty-hint">还没有讨论。在下方提问或提出修改要求，architect 会回复。</div> : null}
          <div className="dlog">
            {history.map((m, i) => {
              const user = m.actor === 'user'
              return (
                <div key={`${m.at}:${i}`} className={`dcard${user ? ' dcard-user' : ''}`} data-testid="artifact-message" data-author={m.actor}>
                  <header className="dcard-head">
                    <span className="dcard-author">{user ? '你' : <Who name={m.actor} />}</span>
                    <span>
                      {m.pending ? (
                        <span className="artifact-pending-tag" title="还没提交进仓库" data-testid="artifact-message-pending">
                          未入库
                        </span>
                      ) : null}
                      <time className="dcard-time" title={m.at}>
                        {artifactTimeText(Date.parse(m.at), now)}
                      </time>
                    </span>
                  </header>
                  <div className="dcard-body entry-body">
                    <Markdown>{m.body === '' ? '（空）' : m.body}</Markdown>
                  </div>
                </div>
              )
            })}
          </div>
          <div ref={endRef} />
        </div>
      </div>
      <div className="drawer-reply">
        <AttachmentStrip images={att.images} onRemove={att.remove} />
        <div className="composer-field">
          <MultilineHint hint={replyHint} />
          <textarea
            {...blockingProps}
            {...att.handlers}
            ref={replyRef}
            rows={3}
            value={draft}
            placeholder="就这份文档提问或提出修改要求（交给 architect；支持 Markdown，可粘贴图片，Enter 发送，Shift+Enter 换行）"
            data-testid="artifact-reply-input"
            onChange={(e) => att.onTextChange(e.target.value)}
            onKeyDown={(e) => {
              replyHint.noteKey(composerKeyOf(e), draft)
              const action = composerKeyAction(composerKeyOf(e), false, draft) // 单行 Enter 发送，多行 ⌘/Ctrl+Enter 发送（TK-255）
              if (action === 'send' || action === 'swallow') e.preventDefault()
              if (action === 'send') void send()
            }}
          />
        </div>
        <div className="drawer-reply-bar">
          {error || att.error ? <span className="composer-error">{error ?? att.error}</span> : <span />}
          <button type="button" className="btn primary" title={sendButtonTitle(draft, isMacPlatform())} disabled={busy || draft.trim() === ''} onClick={() => void send()} data-testid="artifact-send">
            发送 <span className="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
          </button>
        </div>
      </div>
    </>
  )
}

/** 详情面板标题：文档标题（没读到时用路径）。 */
export function useArtifactTitle(ref: string): string {
  const id = artifactIdOfRef(ref) ?? ref
  return useStore((s) => s.artifacts?.find((d) => d.id === id)?.title) ?? id
}
