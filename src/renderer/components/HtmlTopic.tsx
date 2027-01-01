import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { shortTime } from '@flagship/board-core'
import { TOPIC_HEIGHT_TIMEOUT_MS, type DiscussionTopicInfo } from '@shared/discussionTopic'
import type { Discussion } from '@shared/types'
import { dragRatio, fixedFrameSize, flowFrameHeight, loadFixedRatio, parseTopicHeightMessage, saveFixedRatio } from '../topicLayoutLogic'
import { codeLanguageOf } from '../codeLanguage'
import { CodeView } from './CodeView'
import { OldVersionBanner, TopicBaselineSelect, TopicVersionBody, TopicVersionCopy } from './TopicVersionViews'
import type { TopicVersions } from '../useTopicVersions'
import { htmlToText } from '@shared/htmlText'

/** html 正文的预览信息（D-73）：当前版本；版本号变化（正文被更新）时重新取。null = 不是 html / 取不到。 */
export function useTopicInfo(d: Discussion, of?: number, enabled?: boolean): DiscussionTopicInfo | null {
  const version = d.questionVersion ?? 1
  const isHtml = enabled ?? d.topicFormat === 'html'
  const key = `${d.id}:${version}:${of ?? 'cur'}:${isHtml}`
  const [loaded, setLoaded] = useState<{ key: string; info: DiscussionTopicInfo | null } | null>(null)
  useEffect(() => {
    if (!isHtml) return
    let alive = true
    window.flagship
      .discussionTopicInfo(d.id, of)
      .then((info) => alive && setLoaded({ key, info }))
      .catch(() => alive && setLoaded({ key, info: null }))
    return () => {
      alive = false
    }
  }, [d.id, isHtml, key, of])
  return isHtml && loaded?.key === key ? loaded.info : null
}

/** 旧的 text 正文（D-151 起只读）的全文：当前（缺省）或指定历史版本。undefined = 加载中；null = 取不到。 */
export function useTextTopic(d: Discussion, version?: number, enabled?: boolean): string | null | undefined {
  const isText = enabled ?? d.topicFormat === 'text'
  const key = `${d.id}:${version ?? `cur${d.questionVersion ?? 1}`}`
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

/** 沙箱 iframe：只给 allow-scripts（不给 allow-same-origin，正文脚本拿不到 app 的任何权限）。 */
export function TopicFrame({ info, title, style, frameRef, testid }: { info: DiscussionTopicInfo; title: string; style?: React.CSSProperties; frameRef?: React.Ref<HTMLIFrameElement>; testid?: string }): React.JSX.Element {
  return <iframe ref={frameRef} className="topic-frame" sandbox="allow-scripts" src={info.url} title={title} style={style} data-testid={testid ?? 'topic-frame'} data-layout={info.layout} />
}

/** html 正文某一版页面上的文字（TK-569）：读主文件源码后在本进程里提取，不碰沙箱 iframe、不执行脚本。 */
export const topicPageText = async (id: string, version?: number): Promise<string> => {
  const html = await window.flagship.discussionTopicHtml(id, version)
  if (html === null) throw new Error('读不到这一版正文的内容')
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
 * 当前正文的 html 渲染块（D-73）：标题行（正文 · v<n> · 更新时间，点击看历史，全屏按钮）+ iframe。
 * pinned（固定 16:9）：宽度撑满、高度 = 宽 × 9/16，最多占面板高度的比例（默认 60%），底部分隔条可拖动，按话题记住。
 */
export function HtmlTopicBlock({
  d,
  info,
  slug,
  updatedAt,
  topic
}: {
  d: Discussion
  info: DiscussionTopicInfo
  slug: string
  /** 最近一次更新正文的时间（ISO）；没改过 = 话题创建时间 */
  updatedAt: string
  topic: TopicVersions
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
        <span className="topic-title">正文</span>
        <button type="button" className="topic-version" data-testid="topic-version" aria-expanded={topic.menuOpen} title={version > 1 ? '查看历史版本与对比' : '还没有历史版本'} disabled={version <= 1} onClick={() => topic.setMenuOpen(true)}>
          v{version}
        </button>
        <time className="dcard-time" title={updatedAt}>
          {shortTime(updatedAt)}
        </time>
        <span className="topic-spacer" />
        <TopicBaselineSelect d={d} topic={topic} />
        <TopicVersionCopy d={d} topic={topic} version={topic.viewing ?? version} label="复制正文" />
        <button type="button" className="btn small" data-testid="topic-fullscreen" title="全屏显示正文（Esc 退出）" onClick={fullscreen}>
          全屏
        </button>
      </header>
      {topic.viewing !== null ? <OldVersionBanner version={topic.viewing} onBack={() => topic.setViewing(null)} /> : null}
      <div ref={bodyRef} className="topic-body">
        {topic.viewing !== null ? (
          <div className="topic-old">
            <TopicVersionBody d={d} topic={topic} version={topic.viewing} testid="topic-frame-old" />
          </div>
        ) : pinned ? (
          <div className="topic-fixed-wrap" style={{ height: fixed.height || undefined }}>
            <TopicFrame info={info} title={`${d.id} 正文`} style={{ width: fixed.width || '100%', height: fixed.height || '100%' }} testid="topic-frame-fixed" />
          </div>
        ) : (
          <FlowFrame key={`${info.url}`} info={info} title={`${d.id} 正文`} panelHeight={size.height} />
        )}
      </div>
      {pinned ? <div className="topic-divider" role="separator" aria-orientation="horizontal" aria-label="拖动调整正文高度上限" data-testid="topic-divider" title="拖动调整正文最大高度（按话题记住）" onPointerDown={onDividerDown} /> : null}
      {dragging ? <div className="topic-drag-shield" data-testid="topic-drag-shield" onPointerMove={onShieldMove} onPointerUp={onShieldUp} onPointerCancel={onShieldUp} /> : null}
    </section>
  )
}

/**
 * 旧的 text 正文（绑定过代码 / 配置文件的话题，D-151 起只读）：标题行 + 只读代码视图，可查看历史版本和复制。
 * 与 html 正文一样放话题正文的正文槽位；不参与固定布局。
 */
export function TextTopicBlock({ d, updatedAt, topic }: { d: Discussion; updatedAt: string; topic: TopicVersions }): React.JSX.Element {
  const content = useTextTopic(d)
  const version = d.questionVersion ?? 1
  return (
    <section className="topic-box topic-flow text-topic" data-testid="text-topic-box">
      <header className="topic-head">
        <span className="topic-title">文本正文（只读） · {d.repoPath ?? ''}</span>
        <button type="button" className="topic-version" data-testid="text-topic-version" aria-expanded={topic.menuOpen} title={version > 1 ? '查看历史版本' : '还没有历史版本'} disabled={version <= 1} onClick={() => topic.setMenuOpen(true)}>
          v{version}
        </button>
        <time className="dcard-time" title={updatedAt}>
          {shortTime(updatedAt)}
        </time>
        <span className="topic-spacer" />
        <TopicBaselineSelect d={d} topic={topic} />
        <TopicVersionCopy d={d} topic={topic} version={topic.viewing ?? version} currentMd={undefined} label="复制正文" />
      </header>
      {topic.viewing !== null ? <OldVersionBanner version={topic.viewing} onBack={() => topic.setViewing(null)} /> : null}
      <div className="topic-body">
        {topic.viewing !== null ? (
          <TopicVersionBody d={d} topic={topic} version={topic.viewing} />
        ) : content === undefined ? (
          <div className="hint" data-testid="text-topic-loading">正文加载中…</div>
        ) : content === null ? (
          <div className="empty-hint" data-testid="text-topic-missing">正文内容读不到。</div>
        ) : (
          <CodeView text={content} testid="text-topic-code" language={codeLanguageOf(d.repoPath ?? '', content)} />
        )}
      </div>
    </section>
  )
}
