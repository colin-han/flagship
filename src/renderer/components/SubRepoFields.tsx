import { useState } from 'react'
import { branchPlanText, isBranchProblem, type RepoBranchCheck } from '@shared/repoBranch'
import { errMsg } from '../newProjectLogic'
import { newSubRepoForm, sortSubRepos, subRepoOptionsText, type SubRepoForm } from '../subReposLogic'

/** 一个仓库的工作分支情况：会怎么做，或有什么问题、可以怎么选（创建页和项目设置共用）。 */
export function BranchCheckLine({ check, sub, done, disabled, onRetry }: { check: RepoBranchCheck; sub: boolean; /** 已经按它做完 */ done: boolean; disabled: boolean; onRetry: (o: { remote?: string; lastFetch?: boolean }) => void }): React.JSX.Element {
  const problem = isBranchProblem(check, sub)
  // 没有 origin 时必选；有几个远端时可以改选
  const pickable = check.state === 'choose-remote' || check.remotes.length > 1
  return (
    <div className={`hint sub-repo-branch${problem ? ' warn' : ''}`} data-testid="repo-branch-check" data-state={check.state}>
      <div>{branchPlanText(check, sub, done)}</div>
      {check.state === 'diverged' ? (
        <ul>
          {(check.onlyLocal ?? []).map((c) => <li key={`l${c}`}>只在本地：{c}</li>)}
          {(check.onlyRemote ?? []).map((c) => <li key={`r${c}`}>只在 {check.remote}：{c}</li>)}
        </ul>
      ) : null}
      {problem || pickable || check.fromLastFetch ? (
        <div className="row">
          {problem || check.fromLastFetch ? <button type="button" className="btn small" disabled={disabled} onClick={() => onRetry({})}>重试</button> : null}
          {check.state === 'unreachable' ? <button type="button" className="btn small" disabled={disabled} onClick={() => onRetry({ lastFetch: true })}>按上次拉取的结果继续</button> : null}
          {pickable ? (
            <select value={check.remote ?? ''} disabled={disabled} aria-label="用哪个远端" onChange={(e) => e.target.value && onRetry({ remote: e.target.value })}>
              {check.remote === undefined ? <option value="">选择远端…</option> : null}
              {check.remotes.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** 一个子仓库的检查命令与合入方式 */
export function SubRepoOptions({ value, disabled, onChange }: { value: SubRepoForm; disabled: boolean; onChange: (v: SubRepoForm) => void }): React.JSX.Element {
  return (
    <details className="sub-repo-options">
      <summary>{subRepoOptionsText(value)}</summary>
      <textarea
        className="mono"
        rows={2}
        value={value.checks}
        disabled={disabled || value.noChecks}
        placeholder="合并前在这个仓库里运行的检查命令，每行一条"
        aria-label={`${value.path} 的检查命令`}
        onChange={(e) => onChange({ ...value, checks: e.target.value })}
      />
      <label className="row">
        <input type="checkbox" checked={value.noChecks} disabled={disabled} aria-label={`${value.path} 不需要检查`} onChange={(e) => onChange({ ...value, noChecks: e.target.checked })} />
        <span>不需要检查</span>
      </label>
      <label className="row">
        <span>合入方式</span>
        <select value={value.landing} disabled={disabled} aria-label={`${value.path} 的合入方式`} onChange={(e) => onChange({ ...value, landing: e.target.value === 'rebase' ? 'rebase' : 'merge' })}>
          <option value="merge">合并提交</option>
          <option value="rebase">变基（不允许合并提交的仓库）</option>
        </select>
      </label>
    </details>
  )
}

/** 手工添加：自动扫描只看两层，更深的或被跳过的目录在这里加 */
export function AddSubRepo({ repoPath, worktreeRoot, value, disabled, onChange }: { repoPath: string; worktreeRoot: string; value: SubRepoForm[]; disabled: boolean; onChange: (v: SubRepoForm[]) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const add = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.subRepoAddCheck({ repoPath, ...(worktreeRoot ? { worktreeRoot } : {}), input, listed: value.map((v) => v.path) })
      if (!r.ok) return setError(r.reason)
      onChange(sortSubRepos([...value, newSubRepoForm(r.path, true)]))
      setInput('')
      setOpen(false)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const pick = async (): Promise<void> => {
    try {
      const dir = await window.flagship.pickDirectory()
      if (dir) setInput(dir)
    } catch (e) {
      setError(errMsg(e))
    }
  }
  if (!open) return <button type="button" className="btn small" disabled={disabled} onClick={() => setOpen(true)} data-testid="sub-repo-add">添加子仓库…</button>
  return (
    <div className="sub-repo-add" data-testid="sub-repo-add-form">
      <div className="row">
        <input
          autoFocus
          className="mono"
          value={input}
          disabled={disabled || busy}
          placeholder="仓库目录里的子目录，如 vendor/deep/lib"
          aria-label="子仓库目录"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
            // 不提交外层表单
            e.preventDefault()
            if (!busy) void add()
          }}
        />
        <button type="button" className="btn small" disabled={disabled || busy} onClick={() => void pick()}>选择…</button>
        <button type="button" className="btn small" disabled={disabled || busy || input.trim() === ''} onClick={() => void add()}>添加</button>
        <button type="button" className="btn small" disabled={busy} onClick={() => { setOpen(false); setError(null) }}>取消</button>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </div>
  )
}
