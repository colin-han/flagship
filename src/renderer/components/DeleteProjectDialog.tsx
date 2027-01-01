import { useEffect, useState } from 'react'
import type { SubRepoRisk } from '@shared/subRepoRisk'
import { SubRepoRisks, useDiscard } from './SubRepoRisks'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { deleteConfirmed, summarizeDelete, type ProjectDeleteReport } from '@shared/projectRemoval'

/**
 * 删除项目对话框（TK-209 / E1）：输入项目名二次确认；可选删除 worktree / 已合入的 task 分支（默认不勾）。
 * 删除完成后显示汇总：哪些删了、哪些跳过及原因。仓库目录与主工作分支绝不触碰。
 */
export function DeleteProjectDialog(): React.JSX.Element | null {
  const slug = useStore((s) => s.deleteDialog)
  const close = useStore((s) => s.closeDeleteDialog)
  const project = useStore((s) => s.projects.find((p) => p.slug === s.deleteDialog))
  const refreshProjects = useStore((s) => s.refreshProjects)
  const [name, setName] = useState('')
  const [worktrees, setWorktrees] = useState(false)
  const [branches, setBranches] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [report, setReport] = useState<{ report: ProjectDeleteReport; failed: string[] } | null>(null)
  // 勾选删除 worktree 后检查子仓库（TK-665）；null = 还没查完。失败后重新查
  const [checked, setChecked] = useState<{ slug: string; attempt: number; risks: SubRepoRisk[] } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const current = checked && checked.slug === slug && checked.attempt === attempt ? checked : null
  const risks = worktrees ? current?.risks : undefined
  const discard = useDiscard(risks)
  useEffect(() => {
    if (!slug || !worktrees) return undefined
    let alive = true
    window.flagship
      .deletePreview(slug)
      .then((found) => alive && setChecked({ slug, attempt, risks: found }))
      .catch((e: unknown) => alive && setError(`检查子仓库失败：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [slug, worktrees, attempt])
  if (!slug) return null

  const reset = (): void => {
    setName('')
    setWorktrees(false)
    setBranches(false)
    setError(null)
    setReport(null)
    close()
  }

  if (report) {
    const { removed, skipped } = summarizeDelete(report.report)
    return (
      <div className="modal-backdrop" role="presentation">
        <div className="modal" role="dialog" aria-label="删除结果" data-testid="delete-project-result">
          <h3>已删除项目 {report.report.name}</h3>
          <p className="hint">已删除：</p>
          <ul className="delete-summary">{removed.length > 0 ? removed.map((r) => <li key={r}>{r}</li>) : <li>（无）</li>}</ul>
          {skipped.length > 0 ? (
            <>
              <p className="hint">已跳过：</p>
              <ul className="delete-summary">
                {skipped.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </>
          ) : null}
          {report.failed.length > 0 ? <div className="form-error">以下会话未能停止，请用 claude agents 检查：{report.failed.join('、')}</div> : null}
          <div className="row actions">
            <button type="button" className="btn primary" onClick={reset}>
              完成
            </button>
          </div>
        </div>
      </div>
    )
  }

  const label = project?.name ?? slug
  const ok = project !== undefined && deleteConfirmed(name, project.name)
  const blocked = worktrees && (!current || discard.pending)
  const submit = async (): Promise<void> => {
    if (!ok || busy || blocked) return
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.deleteProject(slug, name, { worktrees, branches, ...(discard.ids.length > 0 ? { discard: discard.ids } : {}) })
      if (r.ok) setReport({ report: r.report, failed: r.failed })
    } catch (e) {
      setError(errMsg(e))
      setAttempt((n) => n + 1)
    } finally {
      setBusy(false)
      void refreshProjects()
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal" role="dialog" aria-label={`删除项目 ${label}`} data-testid="delete-project-dialog">
        <h3>删除项目 {label}</h3>
        <p className="hint">
          会先停止项目（停止全部 agent），再删除它在 Flagship 里的全部数据：看板、事件、memory、附件。<strong>无法撤销。</strong>
          仓库目录与 develop / main 等长期分支不会被改动。
        </p>
        <label className="row">
          <input type="checkbox" checked={worktrees} disabled={busy} onChange={(e) => setWorktrees(e.target.checked)} aria-label="删除各 agent 的 worktree" />
          <span>同时删除各 agent 的 worktree（不干净的会列出并跳过，不强删）</span>
        </label>
        <label className="row">
          <input type="checkbox" checked={branches} disabled={busy} onChange={(e) => setBranches(e.target.checked)} aria-label="删除已合入的 task 分支" />
          <span>同时删除 task/* 分支（只删已合入主工作分支的，未合入的列出并跳过）</span>
        </label>
        {worktrees && !current && !error ? <p className="hint">正在检查子仓库…</p> : null}
        <SubRepoRisks risks={risks} ids={discard.ids} toggle={discard.toggle} disabled={busy} />
        <label className="form-field">
          输入项目名 <span className="mono">{label}</span> 以确认
          <input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} aria-label="输入项目名确认删除" data-testid="delete-project-name" onKeyDown={(e) => e.key === 'Enter' && void submit()} />
        </label>
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn danger" disabled={!ok || busy || blocked} onClick={() => void submit()} data-testid="delete-project-confirm">
            {busy ? '正在删除…' : '删除'}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={reset}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
