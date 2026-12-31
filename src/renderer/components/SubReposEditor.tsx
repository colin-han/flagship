import { useEffect, useState } from 'react'
import type { GoneSubRepo, LegacyBranch, SubReposView } from '@shared/subRepos'
import type { ProjectConfig } from '@shared/types'
import { errMsg } from '../newProjectLogic'
import type { SubRepoForm } from '../subReposLogic'
import { AddSubRepo, BranchCheckLine, SubRepoOptions } from './SubRepoFields'

const REFRESH_MS = 1500

/** 以前单独填过别的工作分支名的：列出还不在同名分支里的提交，由用户决定 */
function LegacyDecision({ path, legacy, mainBranch, disabled, onDecide }: { path: string; legacy: LegacyBranch; mainBranch: string; disabled: boolean; onDecide: (create: boolean) => void }): React.JSX.Element {
  return (
    <div className="hint warn sub-repo-legacy" data-testid="sub-repo-legacy">
      <div>
        以前填的工作分支是 <code>{legacy.branch}</code>，现在一律用 <code>{mainBranch}</code>。决定之前，改了这个仓库的任务不能合并。原分支不会改名或删除。
      </div>
      {legacy.problem ? <div>{legacy.problem}</div> : (
        <div>
          {legacy.total === 0 ? `${legacy.branch} 上的提交都已经在${legacy.comparedTo ?? ''}里。` : `${legacy.branch} 上有 ${legacy.total} 个提交${legacy.comparedTo ? `还不在${legacy.comparedTo}里` : ''}：`}
          {legacy.commits.length > 0 ? <ul>{legacy.commits.map((c) => <li key={c}>{c}</li>)}</ul> : null}
          {legacy.total > legacy.commits.length ? <div>……另有 {legacy.total - legacy.commits.length} 个</div> : null}
        </div>
      )}
      {legacy.targetExists ? <div>本地已经有 {mainBranch}，不能再从 {legacy.branch} 建。要带上这些提交，改用 {mainBranch} 后派一个任务合进去。</div> : null}
      <div className="row">
        {legacy.targetExists || legacy.problem ? null : <button type="button" className="btn small" disabled={disabled} aria-label={`${path} 从原分支建`} onClick={() => onDecide(true)}>从 {legacy.branch} 建出 {mainBranch}</button>}
        <button type="button" className="btn small" disabled={disabled} aria-label={`${path} 直接用同名分支`} onClick={() => onDecide(false)}>不带这些提交，直接用 {mainBranch}</button>
      </div>
    </div>
  )
}

/** 会话目录里是独立克隆的：列出来，确认后换成 worktree */
function CloneList({ path, clones, disabled, onConvert }: { path: string; clones: Array<{ role: string; name: string }>; disabled: boolean; onConvert: (role: string) => void }): React.JSX.Element {
  const [asking, setAsking] = useState<string | null>(null)
  return (
    <div className="hint warn sub-repo-clones" data-testid="sub-repo-clones">
      <div>这些会话目录里的它是独立克隆，里面的提交 app 合不了，worker 接受任务时 app 也不会替它更新。可以换成 worktree，工作区里的文件不会变。</div>
      {clones.map((c) => (
        <div key={c.role}>
          <div className="row">
            <span>{c.name}</span>
            {asking === c.role ? null : <button type="button" className="btn small" disabled={disabled} aria-label={`把 ${c.name} 的 ${path} 换成 worktree`} onClick={() => setAsking(c.role)}>换成 worktree</button>}
          </div>
          {asking === c.role ? (
            <div role="alertdialog" aria-label={`确认把 ${c.name} 的 ${path} 换成 worktree`}>
              <div>app 先把里面还没有的提交取到仓库目录的那份里并核对，再换。有没提交的改动、有 git stash 或取不全时不换。换下来的 .git 会留一份备份。</div>
              <div className="row">
                <button type="button" className="btn small primary" disabled={disabled} onClick={() => { setAsking(null); onConvert(c.role) }}>确认更换</button>
                <button type="button" className="btn small" disabled={disabled} onClick={() => setAsking(null)}>先不动</button>
              </div>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}

/** 重新扫描后少了的：先说明影响，确认后才移出列表 */
function GoneConfirm({ gone, disabled, onRemove, onCancel }: { gone: GoneSubRepo[]; disabled: boolean; onRemove: () => void; onCancel: () => void }): React.JSX.Element {
  return (
    <div className="form-error" role="alertdialog" data-testid="sub-repos-gone">
      <p>仓库目录里已经没有这些子仓库，要移出列表吗？只改列表，不删任何文件；移出后，合并时不再检查它们。</p>
      <ul>
        {gone.map((g) => (
          <li key={g.path}>
            <code>{g.path}</code>
            <div>{g.tasks.length > 0 ? `改过它、还没做完的任务：${g.tasks.map((t) => `${t.id} ${t.title}`).join('、')}` : g.unknown.length > 0 ? '能查到的地方，没有发现改过它、还没做完的任务' : '没有发现改过它、还没做完的任务'}</div>
            {g.dirs.length > 0 ? <div>这些目录里还有它：{g.dirs.join('、')}</div> : null}
            {g.unknown.map((u) => <div key={u}>{u}</div>)}
          </li>
        ))}
      </ul>
      <div className="row actions">
        <button type="button" className="btn primary" disabled={disabled} onClick={onRemove}>移出列表</button>
        <button type="button" className="btn" disabled={disabled} onClick={onCancel}>先不动</button>
      </div>
    </div>
  )
}

/** 项目设置「子仓库」。检查命令、合入方式、手工添加和移除随表单保存；重新扫描、重试、移出和原分支的决定马上生效。 */
export function SubReposEditor({ project, value, disabled, onChange }: { project: ProjectConfig; value: SubRepoForm[]; disabled: boolean; onChange: (v: SubRepoForm[]) => void }): React.JSX.Element {
  const [view, setView] = useState<SubReposView>()
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [gone, setGone] = useState<GoneSubRepo[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [viewError, setViewError] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  const reload = (): void => setRound((n) => n + 1)
  const saved = JSON.stringify(project.subRepos ?? [])
  useEffect(() => {
    let alive = true
    window.flagship
      .subReposView()
      .then((v) => {
        if (!alive) return
        setView(v)
        setViewError(null)
      })
      .catch((e: unknown) => alive && setViewError(`查不了子仓库的情况：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [saved, round])
  // 后台还在联网检查：过一会儿再看
  useEffect(() => {
    if (!view?.repos.some((r) => r.checking)) return
    const t = setTimeout(() => setRound((n) => n + 1), REFRESH_MS)
    return () => clearTimeout(t)
  }, [view])

  const act = async (what: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(what)
    setError(null)
    setMessage(null)
    try {
      await fn()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      reload()
      setBusy(null)
    }
  }
  const rescan = (): Promise<void> =>
    act('正在重新扫描…', async () => {
      const r = await window.flagship.subReposRescan()
      setGone(r.gone)
      setMessage([r.added.length > 0 ? `已加入：${r.added.join('、')}` : '没有多出来的', ...(r.gone.length > 0 ? [] : ['也没有少的'])].join('，'))
    })
  const off = disabled || busy !== null
  const isSaved = (path: string): boolean => project.subRepos?.some((x) => x.path === path) === true
  const { mainBranch } = project
  return (
    <div className="sub-repos" data-testid="sub-repos-editor">
      {view && view.added.length > 0 ? <div className="hint warn" data-testid="sub-repos-added">仓库目录里多了 {view.added.join('、')}，点「重新扫描」加入。</div> : null}
      {value.map((r) => {
        const s = view?.repos.find((x) => x.path === r.path)
        return (
          <div className="sub-repo-item" key={r.path} data-testid="sub-repo-row" data-path={r.path}>
            <div className="sub-repo-row">
              <span className="mono">{r.path}</span>
              <span className="hint">{r.manual ? '手工添加' : '自动找到'}</span>
              {r.manual ? <button type="button" className="btn small" disabled={off || (s === undefined && isSaved(r.path))} aria-label={`移除 ${r.path}`} onClick={() => (s?.gone ? void rescan() : onChange(value.filter((x) => x.path !== r.path)))}>移除</button> : null}
            </div>
            {s === undefined ? view ? <div className="hint">{isSaved(r.path) ? '正在查看…' : '保存后检查远端的工作分支。'}</div> : null : s.gone ? (
              <div className="hint warn">仓库目录里已经没有它。点「重新扫描」查看影响并移出列表。</div>
            ) : (
              <>
                {s.checking ? <div className="hint">正在查远端…</div> : s.branch ? (
                  <BranchCheckLine check={s.branch} sub done disabled={off} onRetry={(o) => void act('正在查远端…', () => window.flagship.subRepoRetry(r.path, o))} />
                ) : (
                  <div className="hint">
                    还没查过远端 <button type="button" className="btn small" disabled={off} onClick={() => void act('正在查远端…', () => window.flagship.subRepoRetry(r.path, {}))}>检查</button>
                  </div>
                )}
                {s.legacy ? <LegacyDecision path={r.path} legacy={s.legacy} mainBranch={mainBranch} disabled={off} onDecide={(create) => void act('正在处理…', () => window.flagship.subRepoLegacy(r.path, create))} /> : null}
                {s.clones ? <CloneList path={r.path} clones={s.clones} disabled={off} onConvert={(role) => void act('正在换成 worktree…', async () => { await window.flagship.subRepoConvert(r.path, role); setMessage('已换成 worktree') })} /> : null}
                {s.problems.length > 0 || s.unknown !== undefined || s.willMount !== undefined ? (
                  <div className={`hint sub-repo-check${s.problems.length > 0 ? ' warn' : ''}`} data-testid="sub-repo-check">
                    {s.problems.map((p) => <div key={p}>{p}</div>)}
                    {s.problems.length > 0 ? <div>处理之前，worker 请求合并会被拒绝。</div> : null}
                    {s.willMount !== undefined ? <div>这些会话目录里还缺它，app 会自动补上：{s.willMount.join('、')}</div> : null}
                    {s.unknown !== undefined ? <div>{s.unknown}</div> : null}
                  </div>
                ) : null}
              </>
            )}
            <SubRepoOptions value={r} disabled={disabled} onChange={(v) => onChange(value.map((x) => (x.path === r.path ? v : x)))} />
          </div>
        )
      })}
      {view && value.length === 0 ? <div className="hint">仓库目录里没有找到子仓库。</div> : null}
      {view === undefined && !viewError ? <div className="hint">正在查看…</div> : null}
      {gone.length > 0 ? <GoneConfirm gone={gone} disabled={off} onCancel={() => setGone([])} onRemove={() => void act('正在移出…', async () => { await window.flagship.subReposRemoveGone(gone.map((g) => g.path)); setGone([]) })} /> : null}
      {error ?? viewError ? <div className="composer-error" role="alert">{error ?? viewError}</div> : null}
      {busy ?? message ? <div className="hint" role="status">{busy ?? message}</div> : null}
      <div className="row">
        <button type="button" className="btn small" disabled={off} onClick={() => void rescan()} data-testid="sub-repos-rescan">重新扫描</button>
        <AddSubRepo repoPath={project.repoPath} worktreeRoot={project.worktreeRoot} value={value} disabled={off} onChange={onChange} />
      </div>
    </div>
  )
}
