import { useEffect, useState } from 'react'
import type { ClaudeMemoryView } from '@shared/ipc'
import { Markdown } from './Markdown'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 把家目录缩写成 ~，路径更短。 */
const shortDir = (dir: string): string => dir.replace(/^\/Users\/[^/]+/, '~')

/** Claude Code 自动 memory（只读）：同一仓库的所有会话共用，来自 ~/.claude/projects/<slug>/memory/。 */
export function ClaudeMemorySection({ role }: { role: string }): React.JSX.Element {
  const [view, setView] = useState<ClaudeMemoryView | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    window.flagship
      .readClaudeMemory(role)
      .then((v) => alive && setView(v))
      .catch((e: unknown) => alive && setError(`读取自动 memory 失败：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [role])

  const empty = view !== null && view.index === undefined && view.files.length === 0

  return (
    <section className="drawer-section" data-testid="claude-memory">
      <h4>Claude Code 自动 memory（本仓库所有会话共用，只读）</h4>
      {error ? <div className="composer-error">{error}</div> : null}
      {view === null && !error ? <div className="empty-hint">加载中…</div> : null}
      {view !== null ? (
        <>
          <div className="hint">
            目录：
            <button type="button" className="link-btn mono" title="在 Finder 中打开" onClick={() => void window.flagship.openClaudeMemoryDir(role)}>
              {shortDir(view.dir)}
            </button>
          </div>
          {empty ? <div className="empty-hint">暂无</div> : null}
          {view.index !== undefined ? (
            <details className="claude-memory-item" open>
              <summary>MEMORY.md（索引）</summary>
              <Markdown>{view.index}</Markdown>
            </details>
          ) : null}
          {view.files.map((f) => (
            <details key={f.file} className="claude-memory-item">
              <summary>
                <b>{f.name}</b>
                {f.type || f.description ? <span className="hint"> · {[f.type, f.description].filter(Boolean).join(' · ')}</span> : null}
              </summary>
              <Markdown>{f.body}</Markdown>
            </details>
          ))}
        </>
      ) : null}
    </section>
  )
}
