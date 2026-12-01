import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { classifyImageSrc } from '@shared/attachments'
import { InlineImage, SentThumb } from './Attachments'
import { MermaidBlock } from './MermaidBlock'
import { mermaidSourceOf } from '../mermaidLogic'
import { createContext, useContext } from 'react'
import { resolveRelativeImage } from '../artifactLogic'

/** Artifact 文档预览（TK-340）：md 里相对路径的图片以预览协议地址为基准解析；其他场景为 undefined（图片仍只认附件白名单）。 */
const ImageBaseContext = createContext<string | undefined>(undefined)

/**
 * 链接绝不在窗口内导航：http(s) 经 window.open 交给主进程的 setWindowOpenHandler
 * （由它调用 shell.openExternal）；其他协议只显示文字与地址，不可点击。
 */
const components: Components = {
  a({ href, children }) {
    if (href && /^https?:\/\//i.test(href)) {
      return (
        <a
          href={href}
          title={href}
          onClick={(e) => {
            e.preventDefault()
            window.open(href, '_blank', 'noopener')
          }}
        >
          {children}
        </a>
      )
    }
    return (
      <span className="md-dead-link" title={href}>
        {children}
        {href ? ` (${href})` : null}
      </span>
    )
  },
  // ```mermaid 围栏代码块渲染成图（TK-225）；其他代码块照常
  pre({ node, children }) {
    const source = mermaidSourceOf(node)
    return source !== undefined ? <MermaidBlock source={source} /> : <pre>{children}</pre>
  },
  img({ alt, src }) {
    // 只加载项目附件目录里的图片（TK-225 白名单）：`attachments/<文件名>`（agent 附图）与 `file://`（用户粘贴的附件，TK-168，main 校验在附件目录内）；
    // 外链与其他路径一律不加载。
    const ref = classifyImageSrc(src)
    if (ref.kind === 'file') return <SentThumb attachment={{ n: Number(/#(\d+)/.exec(alt ?? '')?.[1] ?? 0), path: ref.path, mime: '' }} />
    if (ref.kind === 'attachment') return <InlineImage path={ref.path} alt={alt ?? ''} />
    return <DocImage src={ref.src} alt={alt ?? ''} />
  }
}

/** 其余图片：在文档预览里（有 imageBase）按相对路径走预览协议，否则显示“图片不可用”。 */
function DocImage({ src, alt }: { src: string; alt: string }): React.JSX.Element {
  const base = useContext(ImageBaseContext)
  const resolved = base ? resolveRelativeImage(base, src) : undefined
  if (resolved) return <img className="md-doc-img" src={resolved} alt={alt} data-testid="artifact-md-image" />
  return <span className="md-dead-link" data-testid="image-unavailable">{`图片不可用：${src}`}</span>
}

export function Markdown({ children, imageBase }: { children: string; imageBase?: string }): React.JSX.Element {
  return (
    <div className="markdown">
      <ImageBaseContext.Provider value={imageBase}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={(url) => (url.startsWith('file://') ? url : defaultUrlTransform(url))}>
          {children}
        </ReactMarkdown>
      </ImageBaseContext.Provider>
    </div>
  )
}
