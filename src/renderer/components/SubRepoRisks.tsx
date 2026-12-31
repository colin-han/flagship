import { useState } from 'react'
import { subRepoRiskTitle, unconfirmedRisks, type SubRepoRisk } from '@shared/subRepoRisk'

/** 逐项勾选「不要了」的状态；内容变了标识就变，原来的勾选自然失效（TK-665） */
export function useDiscard(risks: readonly SubRepoRisk[] | undefined): { ids: string[]; pending: boolean; toggle: (id: string) => void } {
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const ids = (risks ?? []).filter((r) => checked.has(r.id)).map((r) => r.id)
  return {
    ids,
    pending: unconfirmedRisks(risks ?? [], ids).length > 0,
    toggle: (id) =>
      setChecked((old) => {
        const next = new Set(old)
        if (!next.delete(id)) next.add(id)
        return next
      })
  }
}

/** 子仓库里删除 worktree 会丢的内容，逐项确认 */
export function SubRepoRisks({ risks, ids, toggle, disabled }: { risks: readonly SubRepoRisk[] | undefined; ids: readonly string[]; toggle: (id: string) => void; disabled: boolean }): React.JSX.Element | null {
  if (!risks || risks.length === 0) return null
  return (
    <div className="archive-warn sub-repo-risks" role="alert" data-testid="sub-repo-risks">
      <strong>子仓库里有删除 worktree 后会丢的内容（不会打包保存）。请先处理好再重新打开这个弹窗，或逐项勾选「不要了」：</strong>
      <ul>
        {risks.map((r) => (
          <li key={r.id}>
            <label>
              <input type="checkbox" checked={ids.includes(r.id)} disabled={disabled} onChange={() => toggle(r.id)} />
              <span>
                不要了：{subRepoRiskTitle(r)}
                {r.details.length > 0 ? <span className="mono sub-repo-risk-details">{r.details.join('\n')}</span> : null}
              </span>
            </label>
          </li>
        ))}
      </ul>
    </div>
  )
}
