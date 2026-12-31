import { useEffect, useId, useState } from 'react'
import { CodeBlock } from './CodeBlock'
import { CopyButton } from './CopyButton'
import { renderDiagram, type DiagramResult, type MermaidLike } from '../mermaidLogic'

/** mermaid 按需动态加载：主入口首屏不引入（TK-225）。 */
const loadMermaid = async (): Promise<MermaidLike> => (await import('mermaid')).default as unknown as MermaidLike

const cache = new Map<string, Promise<DiagramResult>>()

/** 点击图放大：全屏遮罩里显示同一份 svg，点击或 Esc 关闭。 */
function SvgLightbox({ svg, onClose }: { svg: string; onClose(): void }): React.JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  return <div className="lightbox lightbox-svg" role="dialog" aria-label="图预览" data-testid="lightbox" onClick={onClose} dangerouslySetInnerHTML={{ __html: svg }} />
}

/** ```mermaid 代码块：渲染成图；失败显示源码与错误；图下可切换“查看源码”，点击图放大。 */
export function MermaidBlock({ source, marks }: { source: string; marks?: Record<string, string> }): React.JSX.Element {
  const rid = useId().replace(/[^A-Za-z0-9]/g, '')
  const [result, setResult] = useState<DiagramResult | null>(null)
  const [showSource, setShowSource] = useState(false)
  const [open, setOpen] = useState(false)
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
      <div className="mermaid-svg" title="点击放大" onClick={() => setOpen(true)} dangerouslySetInnerHTML={{ __html: result.svg }} />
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
