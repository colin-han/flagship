import { Fragment, useEffect, useState } from 'react'
import { APP_MERGE_BLOCKS_SUB_REPOS, unregisteredSubRepos, type SubRepoCandidate, type SubRepoRegistrationCheck } from '@shared/subRepos'
import { errMsg } from '../newProjectLogic'
import { subRepoRows, toggleSubRepo, type SubRepoForm } from '../subReposLogic'

/** 项目设置「子仓库」：列出扫描到的和已登记的，勾选 = 登记，可改工作分支。 */
export function SubReposEditor({ value, mainBranch, blocked, disabled, onChange }: { value: SubRepoForm[]; mainBranch: string; /** 打开了「app 自动合并」 */ blocked: boolean; disabled: boolean; onChange: (v: SubRepoForm[]) => void }): React.JSX.Element {
  const [found, setFound] = useState<SubRepoCandidate[]>()
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    window.flagship
      .subReposScan()
      .then((l) => alive && setFound(l))
      .catch((e: unknown) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
  }, [])
  const rows = subRepoRows(value, found)
  // 扫描到的每一行都按它的工作分支核对（未勾选的也核对，让用户勾之前就看到问题）；没勾选的按主工作分支算。
  // 结果带着它对应的列表键：列表变了（改了分支、勾选、扫描结果到了）在新结果返回前不显示旧结论（TK-705）
  const listKey = JSON.stringify(rows.map((r) => ({ path: r.path, branch: r.registered ? r.branch.trim() : '' })))
  const [checkState, setCheckState] = useState<{ key: string; map: Record<string, SubRepoRegistrationCheck> }>({ key: '', map: {} })
  useEffect(() => {
    const list = JSON.parse(listKey) as { path: string; branch: string }[]
    let alive = true
    const t = setTimeout(() => {
      window.flagship
        .subReposCheck(list.map((v) => ({ path: v.path, ...(v.branch ? { branch: v.branch } : {}) })))
        .then((l) => alive && setCheckState({ key: listKey, map: Object.fromEntries(l.map((c) => [c.path, c])) }))
        .catch((e: unknown) => alive && setCheckState({ key: listKey, map: Object.fromEntries(list.map((v) => [v.path, { path: v.path, problems: [], unknown: `查不了：${errMsg(e)}` }])) }))
    }, 300)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [listKey])
  const checks = checkState.key === listKey ? checkState.map : {}
  const missing = unregisteredSubRepos(found ?? [], value)
  return (
    <div className="sub-repos" data-testid="sub-repos-editor">
      {blocked ? <div className="hint warn" data-testid="sub-repos-blocked">{APP_MERGE_BLOCKS_SUB_REPOS}</div> : null}
      {missing.length > 0 ? (
        <div className="hint" data-testid="sub-repos-unregistered">
          有 {missing.length} 个子仓库没有登记：{missing.map((m) => m.path).join('、')}
        </div>
      ) : null}
      {error ? <div className="composer-error">扫描失败：{error}</div> : null}
      {rows.map((r) => (
        <Fragment key={r.path}>
        <div className="sub-repo-row" data-testid="sub-repo-row">
          <label className="row">
            <input type="checkbox" checked={r.registered} disabled={disabled || (blocked && !r.registered)} onChange={(e) => onChange(toggleSubRepo(value, r.path, e.target.checked))} aria-label={`登记 ${r.path}`} />
            <span className="mono sub-repo-path">{r.path}</span>
          </label>
          {r.registered ? (
            <input
              className="mono sub-repo-branch"
              value={r.branch}
              placeholder={mainBranch}
              disabled={disabled}
              aria-label={`${r.path} 的工作分支`}
              onChange={(e) => onChange(value.map((v) => (v.path === r.path ? { ...v, branch: e.target.value } : v)))}
            />
          ) : null}
          <span className="hint sub-repo-where">{found === undefined ? '' : r.foundIn.length > 0 ? `在 ${r.foundIn.join('、')}` : '各目录里都没有找到'}</span>
        </div>
        {checks[r.path] !== undefined && (checks[r.path].problems.length > 0 || checks[r.path].unknown !== undefined || checks[r.path].willMount !== undefined) ? (
          <div className={`hint sub-repo-check${checks[r.path].problems.length > 0 ? ' warn' : ''}`} data-testid="sub-repo-check">
            {checks[r.path].problems.map((p) => (
              <div key={p}>{p}</div>
            ))}
            {checks[r.path].problems.length > 0 ? <div>登记后，worker 请求合并会被拒绝。</div> : null}
            {checks[r.path].willMount !== undefined ? <div>这些 worker 目录里缺这个仓库，登记保存后自动补建：{checks[r.path].willMount?.join('、')}</div> : null}
            {checks[r.path].unknown !== undefined ? <div>{checks[r.path].unknown}</div> : null}
          </div>
        ) : null}
        </Fragment>
      ))}
      {found !== undefined && rows.length === 0 ? <div className="hint">主工作目录和各会话目录里没有找到子仓库。</div> : null}
      {found === undefined && !error ? <div className="hint">正在扫描…</div> : null}
    </div>
  )
}
