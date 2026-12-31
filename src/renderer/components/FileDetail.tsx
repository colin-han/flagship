import { useEffect, useRef, useState } from 'react'
import { isBindableFile, parseFileRef, SUB_REPO_NO_DISCUSSION, IGNORED_NO_DISCUSSION, type FilePreview } from '@shared/fileRefs'
import { csvKindOf } from '../csvLogic'
import { composerKeyAction, composerKeyOf, isMacPlatform, sendButtonTitle, sendKeyHint } from '../composerLogic'
import { canComposePreview, previewHint } from '../filePreviewLogic'
import { codeLanguageOf } from '../codeLanguage'
import { useDetailAttachments } from '../useDetailAttachments'
import { useFocusRequest } from '../useFocusRequest'
import { useRestartBlocker } from '../useRestartBlocker'
import { useStore } from '../store'
import { useTypingPing } from '../useTypingPing'
import { AttachmentStrip } from './Attachments'
import { CodeView } from './CodeView'
import { CsvView, useCsvViewState, type CsvMode } from './CsvView'
import { TopicFrame } from './HtmlTopic'
import { Markdown } from './Markdown'
import { MultilineHint, useMultilineHint } from './MultilineHint'

/** 文件预览详情（TK-488 / TK-37）：只读预览主工作目录里的文件（md / html / 图片 / 纯文本），底部输入框发起 / 续写与该文件关联的话题。 */

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

const formatSize = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

export function FileDetail({ fileRef }: { fileRef: string }): React.JSX.Element {
  const parsed = parseFileRef(fileRef)
  const path = parsed?.path ?? ''
  const line = parsed?.line
  const [preview, setPreview] = useState<FilePreview | null | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [csvMode, setCsvMode] = useState<CsvMode>('table')
  const [csvView, setCsvView] = useCsvViewState(path)
  const refreshBoard = useStore((s) => s.refreshBoard)
  const openDetail = useStore((s) => s.openDetail)
  const discussions = useStore((s) => s.discussions)
  const slug = useStore((s) => s.currentSlug) ?? ''

  // 组件按 detailRef 作 key，切换文件即重建，初始 state 就是加载中
  useEffect(() => {
    let alive = true
    window.flagship
      .filePreview(path)
      .then((p) => alive && setPreview(p))
      .catch((e: unknown) => alive && setLoadError(errMsg(e)))
    return () => {
      alive = false
    }
  }, [path])

  // 关联话题以 store 里的最新数据为准（发送后 refreshBoard 即更新）
  const bound = discussions.find((d) => d.repoPath === path)
  const bindable = isBindableFile(path)

  const draftKey = `file:${path}`
  const draft = useStore((s) => s.drafts[draftKey] ?? '')
  const setDraftFor = useStore((s) => s.setDraft)
  const setDraft = (t: string): void => setDraftFor(draftKey, t)
  useTypingPing(draft)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const blockingProps = useRestartBlocker(`file-preview:${path}`, draft.trim() !== '' || busy)
  const replyRef = useRef<HTMLTextAreaElement>(null)
  const replyHint = useMultilineHint()
  useFocusRequest(draftKey, replyRef)
  const att = useDetailAttachments(draftKey, draft, setDraft, replyRef)

  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || busy) return
    setBusy(true)
    setError(null)
    try {
      const id = await window.flagship.sendToFilePreview(path, line, att.build(), undefined)
      att.done()
      setDraft('')
      await refreshBoard()
      openDetail(id) // 创建 / 续写后详情面板切到该话题
    } catch (e) {
      setError(`发送失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const body = ((): React.JSX.Element => {
    if (loadError) return <div className="composer-error">{`加载失败：${loadError}`}</div>
    if (preview === undefined) return <div className="hint">加载中…</div>
    if (preview === null) return <div className="empty-hint" data-testid="file-missing">文件不存在或不在主工作目录内</div>
    switch (preview.kind) {
      case 'md':
        return <div className="file-md" data-testid="file-md"><Markdown>{preview.text ?? ''}</Markdown></div>
      case 'html':
        return preview.htmlUrl ? (
          <TopicFrame info={{ url: preview.htmlUrl, main: path.split('/').pop() ?? path, layout: 'flow', version: 1 }} title={path} style={{ height: 480 }} testid="file-html-frame" />
        ) : (
          <CodeView text={preview.text ?? ''} line={line} language={codeLanguageOf(path, preview.text)} />
        )
      case 'image':
        return <img className="file-image" src={preview.imageUrl} alt={path} data-testid="file-image" />
      case 'binary':
        // 含不可见字符（本机看板 D-7）：不显示内容，原因原样展示；输入框也不显示（见 canCompose）
        return <div className="empty-hint" data-testid="file-info-only">{preview.reason ?? '文件含不可见字符，不能预览。'}</div>
      case 'toolarge':
        return <div className="empty-hint" data-testid="file-info-only">{preview.reason ?? '文件超过 1MB，不提供预览。'}</div>
      default: {
        const code = <CodeView text={preview.text ?? ''} line={line} language={codeLanguageOf(path, preview.text)} />
        const csv = csvKindOf(path)
        return csv ? <CsvView text={preview.text ?? ''} kind={csv} line={line} mode={csvMode} onMode={setCsvMode} view={csvView} onView={setCsvView} source={code} /> : code
      }
    }
  })()

  // 底部输入框：含不可见字符与超过上限的文件不显示（D-7）；已绑定的话题链接在 meta 区仍然可见
  const canCompose = preview !== null && preview !== undefined && preview.subRepo === undefined && !preview.ignored && canComposePreview(preview)

  const hint = previewHint(bound !== undefined && bindable, bindable)

  return (
    <>
      <div className="drawer-meta file-meta" data-testid="file-meta">
        <div className="file-meta-path" data-testid="file-path">{line === undefined ? path : `${path}:${line}`}</div>
        <div className="file-meta-info hint">
          {preview ? <span data-testid="file-size">{formatSize(preview.size)}</span> : null}
          {preview?.lastCommit ? <span data-testid="file-commit">{` · ${preview.lastCommit.hash} ${preview.lastCommit.subject}（${new Date(preview.lastCommit.date).toLocaleDateString('zh-CN')}）`}</span> : preview ? <span>{' · 无提交记录'}</span> : null}
          {preview ? (
            <button type="button" className="btn small" data-testid="file-reveal" onClick={() => void window.flagship.fileReveal(path).catch((e: unknown) => setError(errMsg(e)))}>
              在 Finder 中显示
            </button>
          ) : null}
        </div>
        {bound ? (
          <div className="file-bound" data-testid="file-bound">
            已关联 <button type="button" className="link-btn" data-testid="file-bound-link" onClick={() => openDetail(bound.id)}>{`${bound.id}《${bound.title}》`}</button>
          </div>
        ) : null}
      </div>
      <div className="drawer-scroll file-body" data-slug={slug}>{body}</div>
      {preview?.subRepo !== undefined ? <div className="file-sub-repo hint" data-testid="file-sub-repo">{`子仓库 ${preview.subRepo}：${SUB_REPO_NO_DISCUSSION}`}</div> : null}
      {preview?.ignored ? <div className="file-sub-repo hint" data-testid="file-ignored">{IGNORED_NO_DISCUSSION}</div> : null}
      {preview !== null && preview !== undefined && canCompose ? (
        <div className="drawer-reply" data-testid="file-reply">
          <AttachmentStrip images={att.images} onRemove={att.remove} />
          <div className="composer-field">
            <MultilineHint hint={replyHint} />
            <textarea
              {...blockingProps}
              {...att.handlers}
              ref={replyRef}
              rows={4}
              value={draft}
              data-testid="file-reply-input"
              placeholder={hint}
              onChange={(e) => att.onTextChange(e.target.value)}
              onKeyDown={(e) => {
                replyHint.noteKey(composerKeyOf(e), draft)
                const action = composerKeyAction(composerKeyOf(e), false, draft)
                if (action === 'send' || action === 'swallow') e.preventDefault()
                if (action === 'send') void send()
              }}
            />
          </div>
          <div className="drawer-reply-bar">
            {error || att.error ? <span className="composer-error">{error ?? att.error}</span> : <span />}
            <button type="button" className="btn primary" data-testid="file-reply-send" title={sendButtonTitle(draft, isMacPlatform())} disabled={busy || draft.trim() === ''} onClick={() => void send()}>
              发送 <span className="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
            </button>
          </div>
        </div>
      ) : null}
    </>
  )
}
