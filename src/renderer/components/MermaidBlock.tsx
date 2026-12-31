import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { CodeBlock } from './CodeBlock'
import { CopyButton } from './CopyButton'
import { PopMenu } from './PopMenu'
import { diagramAt, HostedDiagramMenu, useCopyDiagram } from './useCopyDiagram'
import { renderDiagram, type DiagramResult, type MermaidLike } from '../mermaidLogic'

/** mermaid 按需动态加载：主入口首屏不引入（TK-225）。 */
const loadMermaid = async (): Promise<MermaidLike> => (await import('mermaid')).default as unknown as MermaidLike

const cache = new Map<string, Promise<DiagramResult>>()

type DiagramMenu = { x: number; y: number; svg: SVGSVGElement }

/** 图自己的右键菜单：只有「复制图片」。 */
function CopyImageMenu({ menu, onClose, onCopy }: { menu: DiagramMenu; onClose(): void; onCopy(svg: SVGSVGElement, at: { x: number; y: number }): void }): React.JSX.Element {
  useEffect(() => {
    // Esc 只关菜单：在捕获阶段接住，不让外层（详情抽屉等）一起关掉
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return <PopMenu anchor={menu} items={[{ label: '复制图片', testId: 'diagram-copy-image', onClick: () => onCopy(menu.svg, menu) }]} onClose={onClose} />
}

/** 点击图放大：全屏遮罩里显示同一份 svg，点击或 Esc 关闭；右键复制图片（菜单开着时点击、Esc 只关菜单）。 */
function SvgLightbox({ svg, onClose }: { svg: string; onClose(): void }): React.JSX.Element {
  const [menu, setMenu] = useState<DiagramMenu | null>(null)
  const { copy, hint } = useCopyDiagram()
  const menuOpen = useRef(false)
  useLayoutEffect(() => {
    menuOpen.current = menu !== null
  }, [menu])
  // 按下时菜单还开着：这次点击只用来关菜单
  const closingMenu = useRef(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented && !menuOpen.current) onClose()
    }
    // 捕获阶段：要在菜单自己的 Esc 处理之前看菜单是否开着
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return (
    // 遮罩、菜单上的点击和右键都不再往外传（外层有自己的右键菜单和点击处理）
    <div onClick={(e) => e.stopPropagation()} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }}>
      <div
        className="lightbox lightbox-svg"
        role="dialog"
        aria-label="图预览"
        data-testid="lightbox"
        onMouseDown={() => (closingMenu.current = menuOpen.current)}
        onClick={() => {
          if (!closingMenu.current) onClose()
          closingMenu.current = false
        }}
        onContextMenu={(e) => {
          const target = diagramAt(e.target)
          e.preventDefault()
          e.stopPropagation()
          setMenu(target ? { x: e.clientX, y: e.clientY, svg: target } : null)
        }}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      {menu ? (
        <div className="over-lightbox">
          <CopyImageMenu menu={menu} onClose={() => setMenu(null)} onCopy={copy} />
        </div>
      ) : null}
      {hint}
    </div>
  )
}

/** ```mermaid 代码块：渲染成图；失败显示源码与错误；图下可切换“查看源码”，点击图放大。 */
export function MermaidBlock({ source, marks }: { source: string; marks?: Record<string, string> }): React.JSX.Element {
  const rid = useId().replace(/[^A-Za-z0-9]/g, '')
  const [result, setResult] = useState<DiagramResult | null>(null)
  const [showSource, setShowSource] = useState(false)
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState<DiagramMenu | null>(null)
  const { copy, hint } = useCopyDiagram()
  const hosted = useContext(HostedDiagramMenu)
  useEffect(() => {
    let live = true
    let p = cache.get(source)
    if (!p) {
      // 应用界面固定深色（01-base-layout.css 的 color-scheme: dark），图也固定用深色主题；
      // 不能跟随系统：系统是浅色时 mermaid 用浅色主题，连线文字与时序消息是深色字叠在深色底上，看不见（TK-708）
      p = renderDiagram(source, loadMermaid, { id: `mmd${rid}`, prefersDark: true })
      cache.set(source, p)
    }
    void p.then((r) => live && setResult(r))
    return () => {
      live = false
    }
  }, [source, rid])
  if (!result) return <div className="mermaid-block hint" {...marks}>图渲染中…</div>
  if (!result.ok) {
    return (
      <div className="mermaid-block mermaid-failed" data-testid="mermaid-failed" {...marks}>
        <div className="hint">mermaid 图渲染失败：{result.error}</div>
        <CodeBlock source={source}>{source}</CodeBlock>
      </div>
    )
  }
  return (
    <div className="mermaid-block" data-testid="mermaid-block" {...marks}>
      <div
        className="mermaid-svg"
        title="点击放大"
        onClick={() => setOpen(true)}
        onContextMenu={(e) => {
          const target = diagramAt(e.target)
          if (hosted || !target) return
          e.preventDefault()
          e.stopPropagation()
          setMenu({ x: e.clientX, y: e.clientY, svg: target })
        }}
        dangerouslySetInnerHTML={{ __html: result.svg }}
      />
      {menu ? <CopyImageMenu menu={menu} onClose={() => setMenu(null)} onCopy={copy} /> : null}
      {hint}
      <div className="mermaid-actions">
        <button type="button" className="link-btn" onClick={() => setShowSource((v) => !v)}>
          {showSource ? '隐藏源码' : '查看源码'}
        </button>
        <CopyButton text={source} label="复制 mermaid 源码" idle="复制源码" className="link-btn" />
      </div>
      {showSource ? <pre>{source}</pre> : null}
      {open ? <SvgLightbox svg={result.svg} onClose={() => setOpen(false)} /> : null}
    </div>
  )
}
