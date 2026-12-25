import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { copyableBody, shortTime, type QuestionVersion } from '@flagship/board-core'
import { TOPIC_HEIGHT_TIMEOUT_MS, type DiscussionTopicInfo } from '@shared/discussionTopic'
import type { Discussion } from '@shared/types'
import { Who } from '../useNames'
import { topicSourceLabel } from '../repoDocLogic'
import { dragRatio, fixedFrameSize, flowFrameHeight, loadFixedRatio, parseTopicHeightMessage, saveFixedRatio } from '../topicLayoutLogic'
import { codeLanguageOf } from '../codeLanguage'
import { CodeView } from './CodeView'
import { CopyButton } from './CopyButton'
import { htmlToText } from '@shared/htmlText'

/** html 主题的预览信息（D-73）：当前版本；版本号变化（主题被更新）时重新取。null = 不是 html / 取不到。 */
export function useTopicInfo(d: Discussion): DiscussionTopicInfo | null {
  const version = d.questionVersion ?? 1
  const isHtml = d.topicFormat === 'html'
  const key = `${d.id}:${version}:${isHtml}`
  const [loaded, setLoaded] = useState<{ key: string; info: DiscussionTopicInfo | null } | null>(null)
  useEffect(() => {
    if (!isHtml) return
    let alive = true
    window.flagship
      .discussionTopicInfo(d.id)
      .then((info) => alive && setLoaded({ key, info }))
      .catch(() => alive && setLoaded({ key, info: null }))
    return () => {
      alive = false
    }
  }, [d.id, isHtml, key])
  return isHtml && loaded?.key === key ? loaded.info : null
}

/** text 主题（TK-37）的全文：当前（缺省）或指定历史版本。undefined = 加载中；null = 取不到（文件当前不能作为主题显示等）。 */
export function useTextTopic(d: Discussion, version?: number): string | null | undefined {
  const isText = d.topicFormat === 'text'
  const key = `${d.id}:${version ?? 'cur'}`
  const [loaded, setLoaded] = useState<{ key: string; content: string | null } | null>(null)
  useEffect(() => {
    if (!isText) return
    let alive = true
    window.flagship
      .discussionTextTopic(d.id, version)
      .then((content) => alive && setLoaded({ key, content }))
      .catch(() => alive && setLoaded({ key, content: null }))
    return () => {
      alive = false
    }
  }, [d.id, isText, key, version])
  return isText && loaded?.key === key ? loaded.content : undefined
}

/** 面板（详情抽屉）的高度：用于计算固定布局上限与流式回退高度。 */
function usePanelSize(ref: React.RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const panel = el.closest('.drawer') ?? el.parentElement
    const measure = (): void => setSize({ width: el.clientWidth, height: panel instanceof HTMLElement ? panel.clientHeight : 0 })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (panel instanceof HTMLElement) ro.observe(panel)
    return () => ro.disconnect()
  }, [ref])
  return size
}

/** 沙箱 iframe：只给 allow-scripts（不给 allow-same-origin，主题脚本拿不到 app 的任何权限）。 */
export function TopicFrame({ info, title, style, frameRef, testid }: { info: DiscussionTopicInfo; title: string; style?: React.CSSProperties; frameRef?: React.Ref<HTMLIFrameElement>; testid?: string }): React.JSX.Element {
  return <iframe ref={frameRef} className="topic-frame" sandbox="allow-scripts" src={info.url} title={title} style={style} data-testid={testid ?? 'topic-frame'} data-layout={info.layout} />
}

/** html 主题某一版页面上的文字（TK-569）：读主文件源码后在本进程里提取，不碰沙箱 iframe、不执行脚本。 */
const topicPageText = async (id: string, version?: number): Promise<string> => {
  const html = await window.flagship.discussionTopicHtml(id, version)
  if (html === null) throw new Error('读不到这一版主题的内容')
  return htmlToText(html)
}

/** 流式：高度自动等于内容高度（接收 iframe 注入脚本的 postMessage）；5 秒无上报回退为面板高度 60%、内部滚动。 */
function FlowFrame({ info, title, panelHeight }: { info: DiscussionTopicInfo; title: string; panelHeight: number }): React.JSX.Element {
  const ref = useRef<HTMLIFrameElement>(null)
  const [reported, setReported] = useState<number | undefined>(undefined)
  const [timedOut, setTimedOut] = useState(false)
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const h = parseTopicHeightMessage(e.data, e.source, ref.current?.contentWindow)
      if (h !== undefined) setReported(h)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  useEffect(() => {
    if (reported !== undefined) return
    const t = setTimeout(() => setTimedOut(true), TOPIC_HEIGHT_TIMEOUT_MS)
    return () => clearTimeout(t)
  }, [reported])
  const h = flowFrameHeight(reported, timedOut, panelHeight)
  return <TopicFrame info={info} title={title} frameRef={ref} style={{ height: h ?? Math.max(120, Math.round(panelHeight * 0.3)) }} testid="topic-frame-flow" />
}

/**
 * 当前主题的 html 渲染块（D-73）：标题行（主题 · v<n> · 更新时间，点击看历史，全屏按钮）+ iframe。
 * pinned（固定 16:9）：宽度撑满、高度 = 宽 × 9/16，最多占面板高度的比例（默认 60%），底部分隔条可拖动，按讨论记住。
 */
export function HtmlTopicBlock({
  d,
  info,
  slug,
  updatedAt,
  historyOpen,
  onToggleHistory
}: {
  d: Discussion
  info: DiscussionTopicInfo
  slug: string
  /** 最近一次更新主题的时间（ISO）；没改过 = 讨论创建时间 */
  updatedAt: string
  historyOpen: boolean
  onToggleHistory(): void
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const size = usePanelSize(bodyRef)
  const pinned = info.layout === 'fixed-16:9'
  const [ratio, setRatio] = useState(() => loadFixedRatio(slug, d.id))
  const fixed = fixedFrameSize(size.width, size.height, ratio)
  const version = d.questionVersion ?? 1
  const fullscreen = (): void => {
    void boxRef.current?.requestFullscreen?.().catch(() => undefined)
  }
  // 拖动期间盖一层透明遮罩接管指针事件：沙箱 iframe 是独立进程，指针划过它时父页面收不到 pointermove / pointerup
  const dragRef = useRef<{ startY: number; start: number; latest: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const onDividerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    // 以当前实际显示的高度为起点（上限比例可能比实际高度大），分隔条才会跟手
    const start = size.height > 0 && fixed.height > 0 ? fixed.height / size.height : ratio
    dragRef.current = { startY: e.clientY, start, latest: start }
    setDragging(true)
  }
  const onShieldMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d0 = dragRef.current
    if (!d0) return
    d0.latest = dragRatio(d0.start, e.clientY - d0.startY, size.height)
    setRatio(d0.latest)
  }
  const onShieldUp = (): void => {
    const d0 = dragRef.current
    dragRef.current = null
    setDragging(false)
    if (d0) saveFixedRatio(slug, d.id, d0.latest)
  }
  return (
    <section ref={boxRef} className={`topic-box${pinned ? ' topic-pinned' : ' topic-flow'}`} data-testid="topic-box" data-layout={info.layout}>
      <header className="topic-head">
        <span className="topic-title">主题</span>
        <button type="button" className="topic-version" data-testid="topic-version" aria-expanded={historyOpen} title={version > 1 ? '查看历史版本与对比' : '还没有历史版本'} disabled={version <= 1} onClick={onToggleHistory}>
          v{version}
        </button>
        <time className="dcard-time" title={updatedAt}>
          {shortTime(updatedAt)}
        </time>
        <span className="topic-spacer" />
        <CopyButton text={() => topicPageText(d.id)} label="复制主题" className="copy-head" />
        <button type="button" className="btn small" data-testid="topic-fullscreen" title="全屏显示主题（Esc 退出）" onClick={fullscreen}>
          全屏
        </button>
      </header>
      <div ref={bodyRef} className="topic-body">
        {pinned ? (
          <div className="topic-fixed-wrap" style={{ height: fixed.height || undefined }}>
            <TopicFrame info={info} title={`${d.id} 主题`} style={{ width: fixed.width || '100%', height: fixed.height || '100%' }} testid="topic-frame-fixed" />
          </div>
        ) : (
          <FlowFrame key={`${info.url}`} info={info} title={`${d.id} 主题`} panelHeight={size.height} />
        )}
      </div>
      {pinned ? <div className="topic-divider" role="separator" aria-orientation="horizontal" aria-label="拖动调整主题高度上限" data-testid="topic-divider" title="拖动调整主题最大高度（按讨论记住）" onPointerDown={onDividerDown} /> : null}
      {dragging ? <div className="topic-drag-shield" data-testid="topic-drag-shield" onPointerMove={onShieldMove} onPointerUp={onShieldUp} onPointerCancel={onShieldUp} /> : null}
    </section>
  )
}

/** 历史版本面板：选一个历史版本，与它的下一版（最后一次修改 = 当前版本）左右并排显示；md 的历史版本没有 html 副本，只列出。 */
export function HtmlTopicHistory({ d, history, onClose }: { d: Discussion; history: readonly QuestionVersion[]; onClose(): void }): React.JSX.Element {
  const current = d.questionVersion ?? 1
  const versions = [...history].sort((a, b) => b.version - a.version)
  const [sel, setSel] = useState<number | null>(versions[0]?.version ?? null)
  const [pair, setPair] = useState<{ key: string; left: DiscussionTopicInfo | null; right: DiscussionTopicInfo | null } | null>(null)
  const key = `${d.id}:${sel}:${current}`
  const load = useCallback((): (() => void) => {
    let alive = true
    if (sel === null) return () => undefined
    Promise.all([window.flagship.discussionTopicInfo(d.id, sel), window.flagship.discussionTopicInfo(d.id, sel + 1)])
      .then(([left, right]) => alive && setPair({ key, left, right }))
      .catch(() => alive && setPair({ key, left: null, right: null }))
    return () => {
      alive = false
    }
  }, [d.id, sel, key])
  useEffect(() => load(), [load])
  const cur = pair?.key === key ? pair : null
  const picked = versions.find((v) => v.version === sel)
  return (
    <div className="topic-history" data-testid="topic-history">
      <div className="qhistory-head">
        <strong>主题历史版本</strong>
        <button type="button" className="link-btn" data-testid="topic-history-close" onClick={onClose}>
          关闭
        </button>
      </div>
      <ol className="qh-list">
        {versions.map((v) => (
          <li key={v.version} className={`qh-item${sel === v.version ? ' active' : ''}`}>
            <button type="button" className="qh-btn" aria-current={sel === v.version} data-testid={`topic-version-${v.version}`} onClick={() => setSel(v.version)}>
              <span className="qh-dot" aria-hidden />
              <span className="qh-title">v{v.version} → v{v.version + 1}</span>
              <span className="qh-meta">
                {shortTime(v.editedAt)} · <Who name={v.editedBy} plain />
                {topicSourceLabel(history.find((h) => h.version === v.version + 1)?.source ?? (v.version + 1 === current ? d.topicSource : undefined)) ? ` · ${topicSourceLabel(history.find((h) => h.version === v.version + 1)?.source ?? (v.version + 1 === current ? d.topicSource : undefined))}` : ''}
              </span>
            </button>
            <div className="qh-reason">{v.reason}</div>
          </li>
        ))}
      </ol>
      {picked ? (
        <div className="topic-compare" data-testid="topic-compare">
          {[
            { version: picked.version, label: `v${picked.version}（修改前）`, info: cur?.left ?? null, md: picked.format !== 'html' ? picked.question : undefined },
            { version: picked.version + 1, label: `v${picked.version + 1}${picked.version + 1 === current ? '（当前）' : ''}`, info: cur?.right ?? null, md: undefined }
          ].map((side) => (
            <div key={side.label} className="topic-compare-side">
              <div className="qdiff-legend">
                {side.label}
                {side.info ? (
                  <CopyButton text={() => topicPageText(d.id, side.version)} label={`复制 v${side.version}`} className="copy-head" />
                ) : side.md !== undefined ? (
                  <CopyButton text={copyableBody(side.md)} label={`复制 v${side.version}`} className="copy-head" />
                ) : null}
              </div>
              {side.info ? <TopicFrame info={side.info} title={side.label} testid="topic-compare-frame" /> : side.md !== undefined ? <pre className="topic-compare-md">{side.md}</pre> : <div className="hint">{cur ? '没有 html 副本' : '加载中…'}</div>}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 当前主题的文本文件渲染块（TK-37，本机看板 D-7）：标题行（文本文件主题 · 绑定路径 · N 行 · v<n> · 更新时间，
 * 点击看历史版本）+ 只读代码视图（与文件预览的 CodeView 同一样式，超过 5000 行先渲染前 5000 行）。
 * 与 html 主题一样放讨论正文的主题槽位；不参与固定布局。
 */
export function TextTopicBlock({ d, updatedAt, historyOpen, onToggleHistory }: { d: Discussion; updatedAt: string; historyOpen: boolean; onToggleHistory(): void }): React.JSX.Element {
  const content = useTextTopic(d)
  const version = d.questionVersion ?? 1
  const lines = typeof content === 'string' ? content.split('\n').length : 0
  return (
    <section className="topic-box topic-flow text-topic" data-testid="text-topic-box">
      <header className="topic-head">
        <span className="topic-title">文本文件主题 · {d.repoPath ?? ''} · {content === undefined ? '…' : `${lines} 行`}</span>
        <button type="button" className="topic-version" data-testid="text-topic-version" aria-expanded={historyOpen} title={version > 1 ? '查看历史版本' : '还没有历史版本'} disabled={version <= 1} onClick={onToggleHistory}>
          v{version}
        </button>
        <time className="dcard-time" title={updatedAt}>
          {shortTime(updatedAt)}
        </time>
        <span className="topic-spacer" />
        {typeof content === 'string' ? <CopyButton text={content} label="复制主题" className="copy-head" /> : null}
      </header>
      <div className="topic-body">
        {content === undefined ? <div className="hint" data-testid="text-topic-loading">主题加载中…</div> : content === null ? <div className="empty-hint" data-testid="text-topic-missing">文件当前不能作为主题显示（见绑定条的状态标记）。</div> : <CodeView text={content} testid="text-topic-code" language={codeLanguageOf(d.repoPath ?? '', content)} />}
      </div>
    </section>
  )
}

/**
 * text 主题的历史版本面板（TK-37）：列表与来源标记同 html（questionHistory 对 text 同样有记录）；
 * 点一个版本在右侧的代码视图里查看该版本全文（经 discussionTextTopic(id, version)）。
 */
export function TextTopicHistory({ d, history, onClose }: { d: Discussion; history: readonly QuestionVersion[]; onClose(): void }): React.JSX.Element {
  const versions = [...history].sort((a, b) => b.version - a.version)
  const [sel, setSel] = useState<number | null>(versions[0]?.version ?? null)
  const content = useTextTopic(d, sel ?? undefined)
  const picked = versions.find((v) => v.version === sel)
  const current = d.questionVersion ?? 1
  return (
    <div className="topic-history" data-testid="text-topic-history">
      <div className="qhistory-head">
        <strong>主题历史版本</strong>
        <button type="button" className="link-btn" data-testid="text-topic-history-close" onClick={onClose}>
          关闭
        </button>
      </div>
      <ol className="qh-list">
        {versions.map((v) => (
          <li key={v.version} className={`qh-item${sel === v.version ? ' active' : ''}`}>
            <button type="button" className="qh-btn" aria-current={sel === v.version} data-testid={`text-topic-version-${v.version}`} onClick={() => setSel(v.version)}>
              <span className="qh-dot" aria-hidden />
              <span className="qh-title">v{v.version} → v{v.version + 1}</span>
              <span className="qh-meta">
                {shortTime(v.editedAt)} · <Who name={v.editedBy} plain />
                {topicSourceLabel(history.find((h) => h.version === v.version + 1)?.source ?? (v.version + 1 === current ? d.topicSource : undefined)) ? ` · ${topicSourceLabel(history.find((h) => h.version === v.version + 1)?.source ?? (v.version + 1 === current ? d.topicSource : undefined))}` : ''}
              </span>
            </button>
            <div className="qh-reason">{v.reason}</div>
          </li>
        ))}
      </ol>
      {picked ? (
        <div className="topic-compare" data-testid="text-topic-view">
          <div className="topic-compare-side">
            <div className="qdiff-legend">
              v{picked.version}
              {picked.version === current ? '（当前）' : '（修改前）'} 全文
              {typeof content === 'string' ? <CopyButton text={content} label={`复制 v${picked.version}`} className="copy-head" /> : null}
            </div>
            {content === undefined ? <div className="hint">加载中…</div> : content === null ? <div className="empty-hint">该版本的内容读不到。</div> : <CodeView text={content} testid="text-topic-version-code" language={codeLanguageOf(d.repoPath ?? '', content)} />}
          </div>
        </div>
      ) : null}
    </div>
  )
}
