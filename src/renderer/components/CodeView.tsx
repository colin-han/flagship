import { useEffect, useMemo, useRef, useState } from 'react'
import { TEXT_PREVIEW_MAX_LINES, truncateLines } from '../filePreviewLogic'
import { requestHighlight, type CodeToken } from '../codeHighlightClient'

/**
 * 带行号的只读代码视图（TK-488 文件预览 / TK-37 文本主题共用）：超过 5000 行先渲染前 5000 行，给「显示全部」。
 * 语法着色（TK-38）：`language`（来自 codeLanguageOf）非空时在 Web Worker 里着色，纯文本先行、token 就绪后换上；
 * 认不出的语言不着色（纯文本，不报错）。行号、指定行高亮、复制纯文本、分段渲染行为都不变。
 */
export function CodeView({ text, line, maxLines, testid, language, gutter }: { text: string; line?: number; maxLines?: number; testid?: string; language?: string; /** 行左侧的附加标记（主题改动标记，TK-570），行号 1 起 */ gutter?(line: number): React.ReactNode }): React.JSX.Element {
  const limit = maxLines ?? TEXT_PREVIEW_MAX_LINES
  const { shown, rest } = useMemo(() => truncateLines(text, limit), [text, limit])
  const [showAll, setShowAll] = useState(false)
  const display = showAll ? text : shown
  const lines = useMemo(() => display.split('\n'), [display])
  // 语言或内容变化：立即回落到纯文本（token 的 key 与当前内容不一致时不用），Worker 算完再换上（上次的结果不串到新文件上）
  const [hl, setHl] = useState<{ key: string; lines: CodeToken[][] | undefined } | undefined>(undefined)
  const hlKey = `${language ?? ''}\u0000${display}`
  const tokens = hl !== undefined && hl.key === hlKey ? hl.lines : undefined
  useEffect(() => {
    if (language === undefined) return
    let cancelled = false
    void requestHighlight(display, language).then((r) => {
      if (!cancelled) setHl({ key: hlKey, lines: r })
    })
    return () => {
      cancelled = true
    }
  }, [display, language, hlKey])
  const hitRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    hitRef.current?.scrollIntoView?.({ block: 'center' })
  }, [line, display])
  return (
    <div className="file-code" data-testid={testid ?? 'file-code'}>
      {lines.map((l, i) => {
        const t = tokens?.[i]
        return (
          <div key={i} ref={line === i + 1 ? hitRef : undefined} className={`file-code-line${line === i + 1 ? ' hit' : ''}`} data-line={i + 1} data-testid={line === i + 1 ? 'file-code-hit' : undefined}>
            {gutter?.(i + 1)}
            <span className="file-code-no">{i + 1}</span>
            {t !== undefined ? (
              <code>
                {t.length === 0 ? ' ' : t.map((tok, k) => (tok.cls === undefined ? <span key={k}>{tok.text}</span> : <span key={k} className={tok.cls.join(' ')}>{tok.text}</span>))}
              </code>
            ) : (
              <code>{l === '' ? ' ' : l}</code>
            )}
          </div>
        )
      })}
      {rest > 0 && !showAll ? (
        <button type="button" className="group-more" data-testid="code-show-all" onClick={() => setShowAll(true)}>
          显示全部（还有 {rest} 行）
        </button>
      ) : null}
    </div>
  )
}
