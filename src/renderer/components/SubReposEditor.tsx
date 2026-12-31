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
  // 核对范围：已登记的按表单里的工作分支（含没保存的改动）；扫描到还没勾选的按主工作分支（TK-704）
  const checkList = [
    ...value.map((v) => ({ path: v.path, branch: v.branch.trim() })),
    ...(found ?? []).filter((f) => !value.some((v) => v.path === f.path)).map((f) => ({ path: f.path, branch: '' }))
  ]
  const listKey = JSON.stringify(checkList)
  // 结果记着它对应的 key：表单改了就不显示旧结论，直到新结果回来（不闪现上一个分支的问题）
  const [checks, setChecks] = useState<{ key: string; byPath: Record<string, SubRepoRegistrationCheck> }>()
  useEffect(() => {
    const list = JSON.parse(listKey) as { path: string; branch: string }[]
    let alive = true
    const t = setTimeout(() => {
      window.flagship
        .subReposCheck(list.map((v) => ({ path: v.path, ...(v.branch ? { branch: v.branch } : {}) })))
        .then((l) => alive && setChecks({ key: listKey, byPath: Object.fromEntries(l.map((c) => [c.path, c])) }))
        .catch((e: unknown) => alive && setChecks({ key: listKey, byPath: Object.fromEntries(list.map((v) => [v.path, { path: v.path, problems: [], unknown: `查不了：${errMsg(e)}` }])) }))
    }, 300)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [listKey])
  const byPath = checks?.key === listKey ? checks.byPath : {}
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
        {byPath[r.path] !== undefined && (byPath[r.path].problems.length > 0 || byPath[r.path].unknown !== undefined) ? (
          <div className={`hint sub-repo-check${byPath[r.path].problems.length > 0 ? ' warn' : ''}`} data-testid="sub-repo-check">
            {byPath[r.path].problems.map((p) => (
              <div key={p}>{p}</div>
            ))}
            {byPath[r.path].problems.length > 0 ? <div>登记后，worker 请求合并会被拒绝。</div> : null}
            {byPath[r.path].unknown !== undefined ? <div>{byPath[r.path].unknown}</div> : null}
          </div>
        ) : null}
        </Fragment>
      ))}
      {found !== undefined && rows.length === 0 ? <div className="hint">主工作目录和各会话目录里没有找到子仓库。</div> : null}
      {found === undefined && !error ? <div className="hint">正在扫描…</div> : null}
    </div>
  )
}
