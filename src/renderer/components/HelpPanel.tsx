import { useEffect, useMemo, useRef, useState } from 'react'
import { PROJECT_FLOW_MERMAID, PROJECT_FLOW_NOTE, elementIdForAnchor, glossaryElementId, searchHelp } from '@shared/helpContent'
import { MermaidBlock } from './MermaidBlock'
import { useStore } from '../store'

/**
 * 帮助面板（TK-458）：术语表（读 glossary.ts，与界面 tooltip 同源，可搜索）+「一个项目如何运转」流程图 + 常见问题。
 * 在详情面板里显示，引用为 `help` 或 `help:<锚点>`；带锚点时滚动到对应条目并高亮（FAQ 条目自动展开）。
 */
export function HelpPanel({ anchor }: { anchor?: string }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const result = useMemo(() => searchHelp(query), [query])
  const searching = query.trim() !== ''
  const targetId = anchor ? elementIdForAnchor(anchor) : undefined
  const reopenWelcome = (): void => useStore.setState({ welcomeOpen: true, shortcutsOpen: false })

  // 打开 / 换锚点：清掉搜索（避免目标被过滤掉），渲染后滚动到目标条目
  useEffect(() => {
    if (!targetId) return
    const frame = requestAnimationFrame(() => {
      const el = rootRef.current?.querySelector<HTMLElement>(`#${CSS.escape(targetId)}`)
      el?.scrollIntoView({ block: 'start' })
    })
    return () => cancelAnimationFrame(frame)
  }, [targetId])

  return (
    <div className="drawer-scroll help-panel" data-testid="help-panel" ref={rootRef}>
      <input
        type="search"
        className="help-search"
        data-testid="help-search"
        placeholder="搜索术语或问题"
        aria-label="搜索帮助"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {searching && result.glossary.length === 0 && result.faq.length === 0 ? <div className="empty-hint" data-testid="help-empty">没有找到匹配的术语或问题</div> : null}

      {searching ? null : (
        <section className="drawer-section" data-testid="help-flow">
          <h4>一个项目如何运转</h4>
          <MermaidBlock source={PROJECT_FLOW_MERMAID} />
          <div className="hint">{PROJECT_FLOW_NOTE}</div>
        </section>
      )}

      {result.faq.length > 0 ? (
        <section className="drawer-section" data-testid="help-faq">
          <h4>常见问题</h4>
          {result.faq.map((f) => (
            <details key={f.id} id={`help-${f.id}`} className={`help-faq${targetId === `help-${f.id}` ? ' help-target' : ''}`} open={targetId === `help-${f.id}` ? true : undefined} data-testid={`help-${f.id}`}>
              <summary>{f.question}</summary>
              {f.answer.split('\n\n').map((para, i) => (
                <p key={i} className="help-para">
                  {para}
                </p>
              ))}
              {f.id === 'faq-welcome' ? (
                <button type="button" className="btn small" onClick={reopenWelcome} data-testid="help-open-welcome">
                  打开欢迎页
                </button>
              ) : null}
            </details>
          ))}
        </section>
      ) : null}

      {result.glossary.length > 0 ? (
        <section className="drawer-section" data-testid="help-glossary">
          <h4>术语表</h4>
          <dl className="help-glossary">
            {result.glossary.map((e) => {
              const id = glossaryElementId(e.key)
              return (
                <div key={e.key} id={id} className={`help-term${targetId === id ? ' help-target' : ''}`} data-testid={id}>
                  <dt>{e.term}</dt>
                  <dd>
                    {e.brief}
                    {e.detail ? <div className="hint">{e.detail}</div> : null}
                  </dd>
                </div>
              )
            })}
          </dl>
        </section>
      ) : null}
    </div>
  )
}
