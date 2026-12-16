import { useEffect, useMemo, useRef, useState } from 'react'
import { TEXT_PREVIEW_MAX_LINES, truncateLines } from '../filePreviewLogic'

/** 带行号的只读代码视图（TK-488 文件预览 / TK-37 文本主题共用）：超过 5000 行先渲染前 5000 行，给「显示全部」。 */
export function CodeView({ text, line, maxLines, testid }: { text: string; line?: number; maxLines?: number; testid?: string }): React.JSX.Element {
  const limit = maxLines ?? TEXT_PREVIEW_MAX_LINES
  const { shown, rest } = useMemo(() => truncateLines(text, limit), [text, limit])
  const [showAll, setShowAll] = useState(false)
  const display = showAll ? text : shown
  const lines = useMemo(() => display.split('\n'), [display])
  const hitRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    hitRef.current?.scrollIntoView?.({ block: 'center' })
  }, [line, display])
  return (
    <div className="file-code" data-testid={testid ?? 'file-code'}>
      {lines.map((l, i) => (
        <div key={i} ref={line === i + 1 ? hitRef : undefined} className={`file-code-line${line === i + 1 ? ' hit' : ''}`} data-line={i + 1} data-testid={line === i + 1 ? 'file-code-hit' : undefined}>
          <span className="file-code-no">{i + 1}</span>
          <code>{l === '' ? ' ' : l}</code>
        </div>
      ))}
      {rest > 0 && !showAll ? (
        <button type="button" className="group-more" data-testid="code-show-all" onClick={() => setShowAll(true)}>
          显示全部（还有 {rest} 行）
        </button>
      ) : null}
    </div>
  )
}
