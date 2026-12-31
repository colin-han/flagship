import { MAIN_REPO } from '@shared/repoBranch'
import type { RepoBranches } from '../useRepoBranches'
import { AddSubRepo, BranchCheckLine, SubRepoOptions } from './SubRepoFields'

/** 创建页：主仓库和每个子仓库的工作分支在远端有没有、创建时会怎么做；子仓库可以手工添加。 */
export function RepoBranchPanel({ state, branch, repoPath, worktreeRoot, disabled }: { state: RepoBranches; branch: string; repoPath: string; worktreeRoot: string; disabled: boolean }): React.JSX.Element {
  const line = (path: string): React.JSX.Element => {
    const check = state.checkOf(path)
    return check ? <BranchCheckLine check={check} sub={path !== MAIN_REPO} done={false} disabled={disabled} onRetry={(o) => state.retry(path, o)} /> : <div className="hint">正在查远端…</div>
  }
  return (
    <div className="preflight repo-branches" data-testid="repo-branches">
      <div className="field-head"><span>远端的工作分支</span></div>
      <em className="hint">创建项目时会这样处理每个仓库的 {branch}；只新建分支或更新到远端最新，不删除、不推送。</em>
      <div className="sub-repo-item" data-testid="repo-branch-row" data-path={MAIN_REPO}>
        <div className="sub-repo-row"><span>主仓库</span></div>
        {line(MAIN_REPO)}
      </div>
      {state.subs.map((r) => (
        <div className="sub-repo-item" key={r.path} data-testid="repo-branch-row" data-path={r.path}>
          <div className="sub-repo-row">
            <span>子仓库</span>
            <span className="mono">{r.path}</span>
            {r.manual ? <button type="button" className="btn small" disabled={disabled} aria-label={`移除 ${r.path}`} onClick={() => state.setSubs(state.subs.filter((x) => x.path !== r.path))}>移除</button> : null}
          </div>
          {line(r.path)}
          <SubRepoOptions value={r} disabled={disabled} onChange={(v) => state.setSubs(state.subs.map((x) => (x.path === r.path ? v : x)))} />
        </div>
      ))}
      {state.scanError ? <div className="field-error">扫描子仓库失败：{state.scanError}</div> : null}
      <AddSubRepo repoPath={repoPath} worktreeRoot={worktreeRoot} value={state.subs} disabled={disabled} onChange={state.setSubs} />
    </div>
  )
}
