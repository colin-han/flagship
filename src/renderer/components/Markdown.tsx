import { useMemo } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { classifyImageSrc } from '@shared/attachments'
import { InlineImage, SentThumb } from './Attachments'
import { MermaidBlock } from './MermaidBlock'
import { codeSourceOf, mermaidSourceOf } from '../mermaidLogic'
import { CodeBlock } from './CodeBlock'
import { rehypeTopicMarks, type TopicChanges } from '../topicDiff'
import { COORDINATOR_REF_PREFIX, REF_HREF_PREFIX, remarkCoordinatorRefs, remarkRefLinks } from '../refLinks'
import { useRefIndex } from '../useNames'
import { useStore } from '../store'
import { useCoordinator } from '../coordinatorStore'
import { remarkFileLinks, useFileRefContext } from '../fileRefLinks'

const MARK_PROPS: Record<string, string> = { dataMarkKind: 'data-mark-kind', dataMarkLines: 'data-mark-lines', dataMarkDels: 'data-mark-dels', dataDelBefore: 'data-del-before', dataDelAfter: 'data-del-after', dataCodeMarks: 'data-code-marks' }
const markAttrs = (properties: Record<string, unknown> | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(MARK_PROPS).flatMap(([prop, attr]) => (typeof properties?.[prop] === 'string' ? [[attr, properties[prop]]] : [])))

/**
 * 链接绝不在窗口内导航：http(s) 经 window.open 交给主进程的 setWindowOpenHandler
 * （由它调用 shell.openExternal）；其他协议只显示文字与地址，不可点击。
 */
const components: Components = {
  a({ href, title, children }) {
    // 对象引用（TK-459）：remarkRefLinks 生成的 `flagship-ref:<引用>`，点击在详情面板打开（入历史栈）；title 是对象的最新标题 / 显示名
    if (href?.startsWith(REF_HREF_PREFIX)) {
      const ref = href.slice(REF_HREF_PREFIX.length)
      return (
        <a
          href={href}
          className="ref-link"
          title={title}
          data-ref={ref}
          onClick={(e) => {
            e.preventDefault()
            useStore.getState().openDetail(ref)
          }}
        >
          {children}
        </a>
      )
    }
    if (href?.startsWith(COORDINATOR_REF_PREFIX)) {
      const target = href.slice(COORDINATOR_REF_PREFIX.length)
      const [slug, ref] = target.split('/')
      return (
        <a
          href={href}
          className="ref-link"
          title={title}
          data-ref={target}
          onClick={(e) => {
            e.preventDefault()
            useCoordinator.getState().openRef(slug, ref)
          }}
        >
          {children}
        </a>
      )
    }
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
    // 主题改动标记（TK-570）写在 pre 节点上：转到实际渲染出来的外层元素
    const marks = markAttrs(node?.properties)
    const source = mermaidSourceOf(node)
    if (source !== undefined) return <MermaidBlock source={source} marks={marks} />
    const code = codeSourceOf(node)
    return code !== undefined ? <CodeBlock source={code} marks={marks}>{children}</CodeBlock> : <pre {...marks}>{children}</pre>
  },
  img({ alt, src }) {
    // 只加载项目附件目录里的图片（TK-225 白名单）：`attachments/<文件名>`（agent 附图）与 `file://`（用户粘贴的附件，TK-168，main 校验在附件目录内）；
    // 外链与其他路径一律不加载。
    const ref = classifyImageSrc(src)
    if (ref.kind === 'file') return <SentThumb attachment={{ n: Number(/#(\d+)/.exec(alt ?? '')?.[1] ?? 0), path: ref.path, mime: '' }} />
    if (ref.kind === 'attachment') return <InlineImage path={ref.path} alt={alt ?? ''} />
    return <span className="md-dead-link" data-testid="image-unavailable">{`图片不可用：${ref.src}`}</span>
  }
}

const urlTransform = (url: string): string => (url.startsWith('file://') || url.startsWith(REF_HREF_PREFIX) || url.startsWith(COORDINATOR_REF_PREFIX) ? url : defaultUrlTransform(url))

export function Markdown({ children, changes, coordinatorSlugs }: { children: string; /** 主题改动标记（TK-570）：按它给块元素打 data 属性 */ changes?: TopicChanges; /** 协调者的回答：只认 `项目标识/编号`，不按当前项目链接 */ coordinatorSlugs?: ReadonlySet<string> }): React.JSX.Element {
  const refIndex = useRefIndex()
  const fileCtx = useFileRefContext(coordinatorSlugs ? '' : children)
  // 文件引用先于对象引用：它生成的链接节点会被 remarkRefLinks 跳过
  const remarkPlugins = useMemo(() => (coordinatorSlugs ? [remarkGfm, remarkCoordinatorRefs(coordinatorSlugs)] : [remarkGfm, remarkFileLinks(fileCtx), remarkRefLinks(refIndex)]), [refIndex, fileCtx, coordinatorSlugs])
  const rehypePlugins = useMemo(() => (changes ? [rehypeTopicMarks(changes)] : []), [changes])
  return (
    <div className="markdown">
      <ReactMarkdown rehypePlugins={rehypePlugins} remarkPlugins={remarkPlugins} components={components} urlTransform={urlTransform}>
        {children}
      </ReactMarkdown>
    </div>
  )
}
