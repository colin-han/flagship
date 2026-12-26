import { useState } from 'react'

/** 用户消息气泡上的"移到其他项目…"：列出其他已打开项目，选定后原文移过去（TK-137）。 */
export function MoveToProject({ seq }: { seq: number }): React.JSX.Element {
  const [others, setOthers] = useState<Array<{ slug: string; name: string }> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const open = (): void => {
    setError(null)
    window.flagship
      .listOpenProjects()
      .then((r) => setOthers(r.others.map((o) => ({ slug: o.slug, name: o.name }))))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }
  const move = (slug: string, name: string): void => {
    if (!window.confirm(`把这条消息移到「${name}」？这里会标记为已移走，已转发的收件人会收到作废通知。`)) return
    setOthers(null)
    window.flagship.moveUserInput(seq, slug).catch((e: unknown) => setError(`移动失败：${e instanceof Error ? e.message : String(e)}`))
  }
  return (
    <span className="move-to-project">
      {others === null ? (
        <button type="button" className="btn small" data-testid="move-input" onClick={open} title="消息发错了项目？一键移到另一个已打开的项目">
          移到其他项目…
        </button>
      ) : others.length === 0 ? (
        <span className="hint">没有其他已打开的项目 <button type="button" className="btn small" onClick={() => setOthers(null)}>知道了</button></span>
      ) : (
        <>
          {others.map((o) => (
            <button key={o.slug} type="button" className="btn small" onClick={() => move(o.slug, o.name)}>
              → {o.name}
            </button>
          ))}
          <button type="button" className="btn small" onClick={() => setOthers(null)}>
            取消
          </button>
        </>
      )}
      {error ? <span className="composer-error">{error}</span> : null}
    </span>
  )
}
