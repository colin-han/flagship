import type { ReactNode } from 'react'
import { CopyButton } from './CopyButton'

/** 带复制按钮的代码块（TK-569）：按钮放在代码滚动区之外的右上角，不遮挡代码，横向滚动时不动。 */
export function CodeBlock({ source, children, marks }: { source: string; children: ReactNode; marks?: Record<string, string> }): React.JSX.Element {
  return (
    <div className="code-block" {...marks}>
      <pre>{children}</pre>
      <CopyButton text={source} label="复制代码" className="code-copy" />
    </div>
  )
}
