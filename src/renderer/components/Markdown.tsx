import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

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
  img({ alt, src }) {
    return <span className="md-dead-link">{`[图片：${alt ?? ''}${src ? ` ${src}` : ''}]`}</span>
  }
}

export function Markdown({ children }: { children: string }): React.JSX.Element {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  )
}
