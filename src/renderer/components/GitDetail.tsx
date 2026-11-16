import { useEffect, useState } from 'react'
import type { BranchCompare, GitCommit, RepoStatus } from '@shared/git'
import { useStore } from '../store'
import { formatDiff, parseGitRef, summarizeCounts } from '../gitLogic'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function CommitList({ title, commits, total }: { title: string; commits: GitCommit[]; total: number }): React.JSX.Element {
  return (
    <div>
      <h4>
        {title}（{total}）
      </h4>
      {commits.length === 0 ? (
        <div className="empty-hint">无</div>
      ) : (
        <ul className="git-commits">
          {commits.map((c) => (
            <li key={c.sha}>
              <span className="sha">{c.sha}</span>
              {c.merge ? <span className="merge">合并</span> : null}
              <span className="subj" title={c.subject}>
                {c.subject}
              </span>
            </li>
          ))}
        </ul>
      )}
      {total > commits.length ? <div className="hint">仅显示最近 {commits.length} 条</div> : null}
    </div>
  )
}

/** 比较两个分支并列出双方独有的提交（切换对象时重新拉取）。 */
function CompareView({ dir, a, b, labelA, labelB }: { dir: string | null; a: string; b: string; labelA: string; labelB: string }): React.JSX.Element {
  const compare = useStore((s) => s.compareGit)
  const [state, setState] = useState<{ key: string; data?: BranchCompare; error?: string }>({ key: '' })
  const key = `${dir ?? ''}\n${a}\n${b}`
  useEffect(() => {
    let alive = true
    compare(dir, a, b)
      .then((data) => alive && setState({ key, data }))
      .catch((e: unknown) => alive && setState({ key, error: errMsg(e) }))
    return () => {
      alive = false
    }
  }, [compare, dir, a, b, key])
  if (state.key !== key) return <div className="empty-hint">正在读取提交…</div>
  if (state.error !== undefined) return <div className="git-error">{state.error}</div>
  const d = state.data
  if (!d) return <></>
  return (
    <>
      <CommitList title={labelA} commits={d.onlyA} total={d.ahead} />
      <CommitList title={labelB} commits={d.onlyB} total={d.behind} />
    </>
  )
}

function CopyPath({ path }: { path: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <div className="git-path">
      <span>{path}</span>
      <button
        type="button"
        className="btn small"
        onClick={() => {
          void navigator.clipboard
            .writeText(path)
            .then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
            .catch(() => undefined)
        }}
      >
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  )
}

function RepoDetail({ s, mainBranch }: { s: RepoStatus; mainBranch: string }): React.JSX.Element {
  return (
    <div className="git-detail">
      <div>
        <h4>分支</h4>
        <div className="mono">{s.branch ?? `(detached ${s.sha ?? ''})`}</div>
        <div className="hint">
          工作区 {summarizeCounts(s.counts)} · 相对 {mainBranch}：{formatDiff(s.vsMain)}
        </div>
        {s.last ? (
          <div className="hint mono">
            最近提交 {s.last.sha} {s.last.subject}
          </div>
        ) : null}
        {s.error !== undefined ? <div className="git-error">{s.error}</div> : null}
      </div>
      <div>
        <h4>worktree 路径</h4>
        <CopyPath path={s.path} />
      </div>
      <div>
        <h4>变更文件（{s.files.length}）</h4>
        {s.files.length === 0 ? (
          <div className="empty-hint">工作区干净</div>
        ) : (
          <ul className="git-files">
            {s.files.map((f) => (
              <li key={`${f.status}${f.path}`}>
                <span className={`st${f.status.includes('U') ? ' conflict' : ''}`}>{f.status}</span>
                <span title={f.path}>{f.path}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {s.vsMain?.missing ? <div className="empty-hint">该仓库没有 {mainBranch} 分支，无法比较</div> : <CompareView dir={s.path} a={mainBranch} b="HEAD" labelA={`${mainBranch} 独有（落后）`} labelB="本分支独有（领先）" />}
    </div>
  )
}

/** 详情抽屉里的 Git 引用：会话 worktree / 子仓库、主工作分支与远端、与 git 主分支。 */
export function GitDetail({ gitRef }: { gitRef: string }): React.JSX.Element {
  const snap = useStore((s) => s.git.snapshot)
  const target = parseGitRef(gitRef)
  if (!target || !snap) return <div className="empty-hint">{snap ? '无法显示该引用的详情' : '正在读取 Git 状态…'}</div>
  if (target.kind === 'remote') {
    const r = snap.remote
    if (r.remoteRef === undefined) return <div className="empty-hint">{r.error ?? '该仓库没有远端'}</div>
    return (
      <div className="git-detail">
        <div className="hint">
          {snap.mainBranch} ↔ {r.remoteRef}：{formatDiff(r)}
        </div>
        <CompareView dir={null} a={snap.mainBranch} b={r.remoteRef} labelA={`${snap.mainBranch} 独有（未推送）`} labelB={`${r.remoteRef} 独有（未拉取）`} />
      </div>
    )
  }
  if (target.kind === 'release') {
    const v = snap.vsRelease
    if (!v) return <div className="empty-hint">项目没有单独的发布分支（与主工作分支相同）</div>
    return (
      <div className="git-detail">
        <div className="hint">
          {snap.mainBranch} ↔ {v.branch}：{v.error ?? formatDiff(v.diff)}
        </div>
        {v.diff?.missing || v.error !== undefined ? null : (
          <CompareView dir={null} a={snap.mainBranch} b={v.branch} labelA={`${snap.mainBranch} 独有（领先）`} labelB={`${v.branch} 独有（落后）`} />
        )}
      </div>
    )
  }
  const entry = snap.sessions.find((e) => e.session === target.session)
  if (!entry) return <div className="empty-hint">未找到该会话的 worktree</div>
  const repo = target.rel === undefined ? entry.status : entry.status.nested.find((n) => n.rel === target.rel)
  if (!repo) return <div className="empty-hint">未找到该子仓库</div>
  return <RepoDetail s={repo} mainBranch={snap.mainBranch} />
}
