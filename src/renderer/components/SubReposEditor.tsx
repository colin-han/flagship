import { useEffect, useState } from 'react'
import { APP_MERGE_BLOCKS_SUB_REPOS, unregisteredSubRepos, type SubRepoCandidate } from '@shared/subRepos'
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
        <div className="sub-repo-row" key={r.path} data-testid="sub-repo-row">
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
      ))}
      {found !== undefined && rows.length === 0 ? <div className="hint">主工作目录和各会话目录里没有找到子仓库。</div> : null}
      {found === undefined && !error ? <div className="hint">正在扫描…</div> : null}
    </div>
  )
}
