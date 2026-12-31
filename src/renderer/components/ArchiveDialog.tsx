import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { SubRepoRisks, useDiscard } from './SubRepoRisks'
import { archiveInfoText, archiveResultLines, branchText, groupWorktrees, progressText, restoreResultLines } from '../archiveLogic'
import { formatBytes, type ArchiveInfo, type ArchivePreview, type ArchiveProgress } from '@shared/projectArchive'
import type { ArchivePlanView, ArchiveRequest, ArchiveStartResult } from '@shared/archiveRequest'
import { useActiveArchiveRequest } from '../archiveRequests'

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; value: T }

/**
 * 项目归档 / 恢复弹窗（D-69，TK-372）：
 * - 归档：先调 archivePreview，列出 worktree（会话、分支、大小）、醒目标出会打包保存的未提交改动、预计释放空间与压缩包位置；
 *   预检失败（如目标卷空间不足）时禁用确认并说明原因；确认后按后端推送的进度显示阶段与当前项，完成后显示结果；
 * - 归档前沟通（§11）：有 Architect 的项目先建归档请求与话题（沟通中视图），清单定论后弹确认框（打包 / 清理清单、各项大小、预计压缩包与释放空间），
 *   用户确认才归档；「稍后再说」保留请求（总览 / 侧栏显示「继续归档」），「放弃归档」取消请求并关闭话题。没有 Architect 的项目走原来的预检确认；
 * - 恢复：显示归档时间、释放空间与压缩包路径，确认后同样显示进度与结果（跳过的 worktree 及原因、保留的压缩包路径）；恢复成功后自动打开项目（TK-523）。
 */
export function ArchiveDialog(): React.JSX.Element | null {
  const dialog = useStore((s) => s.archiveDialog)
  if (!dialog) return null
  return dialog.mode === 'archive' ? <ArchiveView key={`a-${dialog.slug}`} slug={dialog.slug} /> : <RestoreView key={`r-${dialog.slug}`} slug={dialog.slug} />
}

/** 订阅归档 / 恢复进度（只收本项目的）。 */
function useArchiveProgress(slug: string, active: boolean): ArchiveProgress | null {
  const [progress, setProgress] = useState<ArchiveProgress | null>(null)
  useEffect(() => {
    if (!active) return undefined
    return window.flagship.onArchiveProgress((p) => {
      if (p.slug === slug) setProgress(p)
    })
  }, [slug, active])
  return progress
}

function Sizes({ bytes, loading }: { bytes: number; loading: boolean }): React.JSX.Element {
  return <span className="mono">{loading ? '计算中…' : formatBytes(bytes)}</span>
}

/** 结果视图（归档 / 按清单归档共用）。 */
function ResultView({ name, lines, onDone }: { name: string; lines: string[]; onDone: () => void }): React.JSX.Element {
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal archive-dialog" role="dialog" aria-label="归档结果" data-testid="archive-result">
        <h3>已归档项目 {name}</h3>
        <ul className="delete-summary">
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <div className="row actions">
          <button type="button" className="btn primary" onClick={onDone}>
            完成
          </button>
        </div>
      </div>
    </div>
  )
}

/** 点「归档」：先问主进程走哪条路——没有 Architect 直接预检确认；有则进入归档请求（沟通中 / 待确认）。 */
function ArchiveView({ slug }: { slug: string }): React.JSX.Element {
  const close = useStore((s) => s.closeArchiveDialog)
  const name = useStore((s) => s.projects.find((p) => p.slug === slug)?.name ?? slug)
  const [start, setStart] = useState<Loaded<ArchiveStartResult>>({ state: 'loading' })
  const live = useActiveArchiveRequest(slug)
  // 一旦进入确认视图就停在那里（归档完成后请求不再是进行中，仍要显示结果）
  const [confirmMode, setConfirmMode] = useState(false)

  useEffect(() => {
    let alive = true
    window.flagship
      .archiveRequestStart(slug)
      .then((value) => alive && setStart({ state: 'ready', value }))
      .catch((e: unknown) => alive && setStart({ state: 'error', message: errMsg(e) }))
    return () => {
      alive = false
    }
  }, [slug])

  const started = start.state === 'ready' && start.value.kind === 'request' ? start.value.request : undefined
  const request = live ?? started
  // 渲染期派生状态（React 推荐写法）：进入过待确认就一直停在确认视图
  if (request?.status === 'confirming' && !confirmMode) setConfirmMode(true)

  if (start.state === 'loading') {
    return (
      <div className="modal-backdrop" role="presentation">
        <div className="modal archive-dialog" role="dialog" aria-label={`归档项目 ${name}`} data-testid="archive-dialog">
          <h3>归档项目 {name}</h3>
          <p className="hint" data-testid="archive-loading">正在准备归档…</p>
        </div>
      </div>
    )
  }
  if (start.state === 'error') {
    return (
      <div className="modal-backdrop" role="presentation">
        <div className="modal archive-dialog" role="dialog" aria-label={`归档项目 ${name}`} data-testid="archive-dialog">
          <h3>归档项目 {name}</h3>
          <div className="form-error" role="alert" data-testid="archive-preview-error">
            无法归档：{start.message}
          </div>
          <div className="row actions">
            <button type="button" className="btn" onClick={close} data-testid="archive-cancel">
              关闭
            </button>
          </div>
        </div>
      </div>
    )
  }
  if (start.value.kind === 'direct') return <DirectArchiveView slug={slug} />
  if (confirmMode && started) return <PlanConfirmView slug={slug} requestId={started.id} />
  return <DiscussingView slug={slug} request={live} started={started} />
}

/** 沟通中：话题在项目看板上，定论后弹确认框；可以关闭弹窗（请求保留）或取消归档。 */
function DiscussingView({ slug, request, started }: { slug: string; request: ArchiveRequest | undefined; started: ArchiveRequest | undefined }): React.JSX.Element {
  const close = useStore((s) => s.closeArchiveDialog)
  const name = useStore((s) => s.projects.find((p) => p.slug === slug)?.name ?? slug)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cancel = async (): Promise<void> => {
    if (!request) return
    setBusy(true)
    try {
      await window.flagship.archiveRequestCancel(request.id)
      close()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const disc = (request ?? started)?.discussionId
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal archive-dialog" role="dialog" aria-label={`归档项目 ${name}`} data-testid="archive-request-dialog">
        <h3>归档项目 {name}</h3>
        {request ? (
          <>
            <p className="hint" data-testid="archive-request-discussing">
              已在项目「{name}」的话题 <strong className="mono">{disc ?? '（创建中）'}</strong>「归档准备」里请 Architect 和你确认<strong>要一起打包的内容</strong>与<strong>要删除清理的内容</strong>（运行日志、测试产物、缓存、会话记录等）。
            </p>
            <p className="hint">话题定论后会弹出确认框，你确认后才开始归档。可以先关掉这个弹窗，总览和侧栏会显示「归档沟通中」。</p>
          </>
        ) : (
          <p className="hint" data-testid="archive-request-gone">
            归档请求 {started?.id ?? ''} 已结束（可能已取消），项目没有归档。
          </p>
        )}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          {request ? (
            <button type="button" className="btn danger" disabled={busy} onClick={() => void cancel()} data-testid="archive-request-cancel">
              取消归档
            </button>
          ) : null}
          <button type="button" className="btn" disabled={busy} onClick={close} data-testid="archive-cancel">
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}

/** 清单的一张表：每行路径、理由、大小。 */
function PlanTable({ rows, testId, empty }: { rows: Array<{ key: string; what: string; reason: string; bytes: number; mono?: boolean }>; testId: string; empty: string }): React.JSX.Element {
  return (
    <table className="archive-table" data-testid={testId}>
      <thead>
        <tr>
          <th>内容</th>
          <th>说明</th>
          <th>大小</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td className={r.mono ? 'mono archive-path-cell' : undefined} title={r.what}>
              {r.what}
            </td>
            <td>{r.reason}</td>
            <td>
              <Sizes bytes={r.bytes} loading={false} />
            </td>
          </tr>
        ))}
        {rows.length === 0 ? (
          <tr>
            <td colSpan={3} className="hint">
              {empty}
            </td>
          </tr>
        ) : null}
      </tbody>
    </table>
  )
}

/** 待确认：按定论的清单展示打包项、清理项与大小；确认才归档，「稍后再说」保留请求，「放弃归档」取消请求。 */
function PlanConfirmView({ slug, requestId }: { slug: string; requestId: string }): React.JSX.Element {
  const close = useStore((s) => s.closeArchiveDialog)
  const refreshProjects = useStore((s) => s.refreshProjects)
  const name = useStore((s) => s.projects.find((p) => p.slug === slug)?.name ?? slug)
  const [view, setView] = useState<Loaded<ArchivePlanView>>({ state: 'loading' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string[] | null>(null)
  const progress = useArchiveProgress(slug, busy)
  // 归档失败后重新预检：子仓库内容可能变了
  const [attempt, setAttempt] = useState(0)
  const risks = view.state === 'ready' ? view.value.preview.risks : undefined
  const discard = useDiscard(risks)

  useEffect(() => {
    let alive = true
    window.flagship
      .archivePlanView(requestId)
      .then((value) => alive && setView({ state: 'ready', value }))
      .catch((e: unknown) => alive && setView({ state: 'error', message: errMsg(e) }))
    return () => {
      alive = false
    }
  }, [requestId, attempt])

  if (done) {
    return (
      <ResultView
        name={name}
        lines={done}
        onDone={() => {
          close()
          void refreshProjects()
        }}
      />
    )
  }

  const submit = async (): Promise<void> => {
    if (busy || view.state !== 'ready') return
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.archiveRequestConfirm(requestId, discard.ids)
      if ('cancelled' in r) setError('已取消归档（请求保留，可以稍后再确认）')
      else setDone(archiveResultLines(r))
    } catch (e) {
      setError(errMsg(e))
      setAttempt((n) => n + 1)
    } finally {
      setBusy(false)
      void refreshProjects()
    }
  }
  const abandon = async (): Promise<void> => {
    setBusy(true)
    try {
      await window.flagship.archiveRequestCancel(requestId)
      close()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const v = view.state === 'ready' ? view.value : undefined
  const groups = v ? groupWorktrees(v.preview.worktrees) : undefined
  const includeRows = v
    ? [
        { key: 'data', what: '项目数据目录', reason: '任务、话题、事件日志、附件、memory 等（默认）', bytes: v.preview.dataBytes },
        ...(groups?.dirty ?? []).map((w) => ({ key: `dirty-${w.session}`, what: `${w.label} 的未提交改动`, reason: `${w.dirtyFiles} 个文件，恢复时放回（默认）`, bytes: 0 })),
        ...v.include.map((i) => ({ key: `inc-${i.path}`, what: i.path, reason: i.reason, bytes: i.bytes, mono: true }))
      ]
    : []
  const cleanupRows = v
    ? [
        ...v.cleanup.map((i) => ({ key: `cl-${i.path}`, what: i.path, reason: i.reason, bytes: i.bytes, mono: true })),
        ...(groups?.existing ?? []).map((w) => ({ key: `wt-${w.session}`, what: `${w.label} 的 worktree`, reason: `${branchText(w)}（默认）`, bytes: w.bytes }))
      ]
    : []
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal archive-dialog archive-plan-dialog" role="dialog" aria-label={`确认归档项目 ${name}`} data-testid="archive-plan-dialog">
        <h3>确认归档项目 {name}</h3>
        <p className="hint">
          清单已在话题 <span className="mono">{v?.request.discussionId ?? ''}</span> 定论。确认后会停止项目（停止全部 agent），按清单打包，再<strong>删除清理项和各 agent 的 worktree</strong>
          。主仓库、全部分支与提交都不动；以后可以恢复，额外打包的内容会放回原路径。
        </p>
        {view.state === 'loading' ? <p className="hint" data-testid="archive-loading">正在计算各项大小…</p> : null}
        {view.state === 'error' ? (
          <div className="form-error" role="alert" data-testid="archive-preview-error">
            无法归档：{view.message}
          </div>
        ) : null}
        {v?.request.lastError ? <div className="form-error">上次归档没有完成：{v.request.lastError}</div> : null}
        <SubRepoRisks risks={risks} ids={discard.ids} toggle={discard.toggle} disabled={busy} />
        {v ? (
          <>
            <h4>打包（{includeRows.length} 项）</h4>
            <PlanTable rows={includeRows} testId="archive-plan-include" empty="没有要打包的内容" />
            <h4>清理（{cleanupRows.length} 项）</h4>
            <PlanTable rows={cleanupRows} testId="archive-plan-cleanup" empty="没有要清理的内容" />
            <dl className="archive-facts">
              <dt>预计压缩包</dt>
              <dd data-testid="archive-plan-size">{formatBytes(v.estimatedArchiveBytes)}</dd>
              <dt>预计释放</dt>
              <dd data-testid="archive-freed">{formatBytes(v.estimatedFreedBytes)}</dd>
              <dt>压缩包位置</dt>
              <dd className="mono" data-testid="archive-path">{v.preview.archivePath}</dd>
              <dt>目标卷剩余</dt>
              <dd>{formatBytes(v.preview.freeBytes)}</dd>
            </dl>
          </>
        ) : null}
        {busy ? (
          <p className="hint" role="status" data-testid="archive-progress">
            {progress ? progressText(progress) : '准备中…'}
          </p>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn danger" disabled={busy || view.state !== 'ready' || discard.pending} onClick={() => void submit()} data-testid="archive-confirm">
            {busy ? '正在归档…' : '确认归档'}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={close} data-testid="archive-later">
            稍后再说
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void abandon()} data-testid="archive-request-cancel">
            放弃归档
          </button>
        </div>
      </div>
    </div>
  )
}

/** 没有 Architect 的项目（原流程，D-69）：预检 → 确认 → 归档。 */
function DirectArchiveView({ slug }: { slug: string }): React.JSX.Element {
  const close = useStore((s) => s.closeArchiveDialog)
  const refreshProjects = useStore((s) => s.refreshProjects)
  const name = useStore((s) => s.projects.find((p) => p.slug === slug)?.name ?? slug)
  const [preview, setPreview] = useState<Loaded<ArchivePreview>>({ state: 'loading' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string[] | null>(null)
  const progress = useArchiveProgress(slug, busy)
  const [attempt, setAttempt] = useState(0)
  const risks = preview.state === 'ready' ? preview.value.risks : undefined
  const discard = useDiscard(risks)

  useEffect(() => {
    let alive = true
    window.flagship
      .archivePreview(slug)
      .then((value) => alive && setPreview({ state: 'ready', value }))
      .catch((e: unknown) => alive && setPreview({ state: 'error', message: errMsg(e) }))
    return () => {
      alive = false
    }
  }, [slug, attempt])

  const finish = (): void => {
    close()
    void refreshProjects()
  }

  if (done) return <ResultView name={name} lines={done} onDone={finish} />

  const submit = async (): Promise<void> => {
    if (busy || preview.state !== 'ready') return
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.archiveProject(slug, discard.ids)
      if ('cancelled' in r) setError('已取消归档')
      else setDone(archiveResultLines(r))
    } catch (e) {
      setError(errMsg(e))
      setAttempt((n) => n + 1)
    } finally {
      setBusy(false)
      void refreshProjects()
    }
  }

  const loading = preview.state === 'loading'
  const groups = preview.state === 'ready' ? groupWorktrees(preview.value.worktrees) : undefined
  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal archive-dialog" role="dialog" aria-label={`归档项目 ${name}`} data-testid="archive-dialog">
        <h3>归档项目 {name}</h3>
        <p className="hint">
          会先停止项目（停止全部 agent），把项目数据打包成压缩包，再<strong>删除各 agent 的 worktree</strong>来释放磁盘空间。主仓库、全部分支与提交、Claude 会话记录都不动；以后可以随时恢复。
        </p>
        {loading ? <p className="hint" data-testid="archive-loading">正在检查 worktree 与目录大小…</p> : null}
        {preview.state === 'error' ? (
          <div className="form-error" role="alert" data-testid="archive-preview-error">
            无法归档：{preview.message}
          </div>
        ) : null}
        <SubRepoRisks risks={risks} ids={discard.ids} toggle={discard.toggle} disabled={busy} />
        {groups && preview.state === 'ready' ? (
          <>
            {groups.dirty.length > 0 ? (
              <div className="archive-warn" role="alert" data-testid="archive-dirty-warning">
                <strong>以下 worktree 有未提交的改动，这些未提交的改动会打包保存，恢复时放回：</strong>
                <ul>
                  {groups.dirty.map((w) => (
                    <li key={w.session}>
                      {w.label}：{w.dirtyFiles} 个文件
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="hint">所有 worktree 都没有未提交的改动。</p>
            )}
            <table className="archive-table" data-testid="archive-worktrees">
              <thead>
                <tr>
                  <th>会话</th>
                  <th>分支</th>
                  <th>大小</th>
                </tr>
              </thead>
              <tbody>
                {groups.existing.map((w) => (
                  <tr key={w.session} className={w.dirtyFiles > 0 ? 'archive-dirty' : undefined} data-testid={`archive-wt-${w.role}`}>
                    <td title={w.path}>{w.label}</td>
                    <td className="mono">{branchText(w)}</td>
                    <td>
                      <Sizes bytes={w.bytes} loading={false} />
                    </td>
                  </tr>
                ))}
                {groups.existing.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="hint">
                      没有需要删除的 worktree
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
            {groups.missing.length > 0 ? <p className="hint">目录不存在、无需删除：{groups.missing.map((w) => w.label).join('、')}</p> : null}
            <dl className="archive-facts">
              <dt>预计释放</dt>
              <dd data-testid="archive-freed">{formatBytes(preview.value.estimatedFreedBytes)}</dd>
              <dt>项目数据</dt>
              <dd>{formatBytes(preview.value.dataBytes)}（压缩后约 {formatBytes(preview.value.estimatedArchiveBytes)}）</dd>
              <dt>压缩包位置</dt>
              <dd className="mono" data-testid="archive-path">{preview.value.archivePath}</dd>
              <dt>目标卷剩余</dt>
              <dd>{formatBytes(preview.value.freeBytes)}</dd>
            </dl>
          </>
        ) : null}
        {busy ? (
          <p className="hint" role="status" data-testid="archive-progress">
            {progress ? progressText(progress) : '准备中…'}
          </p>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn danger" disabled={busy || preview.state !== 'ready' || discard.pending} onClick={() => void submit()} data-testid="archive-confirm">
            {busy ? '正在归档…' : '归档并释放空间'}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={close} data-testid="archive-cancel">
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

function RestoreView({ slug }: { slug: string }): React.JSX.Element {
  const close = useStore((s) => s.closeArchiveDialog)
  const refreshProjects = useStore((s) => s.refreshProjects)
  const name = useStore((s) => s.projects.find((p) => p.slug === slug)?.name ?? slug)
  const [info, setInfo] = useState<Loaded<ArchiveInfo | null>>({ state: 'loading' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string[] | null>(null)
  const progress = useArchiveProgress(slug, busy)

  useEffect(() => {
    let alive = true
    window.flagship
      .archiveInfo(slug)
      .then((value) => alive && setInfo({ state: 'ready', value }))
      .catch((e: unknown) => alive && setInfo({ state: 'error', message: errMsg(e) }))
    return () => {
      alive = false
    }
  }, [slug])

  const finish = (): void => {
    close()
    void refreshProjects()
  }

  if (done) {
    return (
      <div className="modal-backdrop" role="presentation">
        <div className="modal archive-dialog" role="dialog" aria-label="恢复结果" data-testid="restore-result">
          <h3>已恢复项目 {name}</h3>
          <ul className="delete-summary">
            {done.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <div className="row actions">
            <button type="button" className="btn primary" onClick={finish}>
              完成
            </button>
          </div>
        </div>
      </div>
    )
  }

  const submit = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // 恢复成功后自动打开项目（TK-523）：总览窗口里聚焦 / 新开项目窗口，主窗口（侧栏）里在本窗口切换
      setDone(restoreResultLines(await window.flagship.restoreAndOpenProject(slug, window.location.hash === '#overview' ? 'reopen' : 'switch')))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
      void refreshProjects()
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal archive-dialog" role="dialog" aria-label={`恢复项目 ${name}`} data-testid="restore-dialog">
        <h3>恢复项目 {name}</h3>
        {info.state === 'loading' ? <p className="hint">正在读取归档记录…</p> : null}
        {info.state === 'error' ? <div className="form-error">读取归档记录失败：{info.message}</div> : null}
        {info.state === 'ready' && info.value ? (
          <dl className="archive-facts" data-testid="restore-info">
            <dt>归档</dt>
            <dd>{archiveInfoText(info.value)}</dd>
            <dt>压缩包</dt>
            <dd className="mono">{info.value.archivePath}</dd>
            <dt>worktree</dt>
            <dd>{info.value.worktreeCount} 个（恢复时按原路径、原分支重建）</dd>
            {(info.value.saved ?? []).length > 0 ? (
              <>
                <dt>打包保存的改动</dt>
                <dd>{(info.value.saved ?? []).map((d) => `${d.label} ${d.files} 个文件`).join('、')}（恢复时放回）</dd>
              </>
            ) : null}
            {info.value.discarded.length > 0 ? (
              <>
                <dt>当时丢弃的改动</dt>
                <dd>{info.value.discarded.map((d) => `${d.label} ${d.files} 个文件`).join('、')}</dd>
              </>
            ) : null}
            {info.value.failed.length > 0 ? (
              <>
                <dt>归档时删除失败</dt>
                <dd>{info.value.failed.map((f) => `${f.path}（${f.reason}）`).join('、')}</dd>
              </>
            ) : null}
          </dl>
        ) : null}
        <p className="hint" data-testid="restore-open-hint">
          恢复后会打开项目，团队继续执行。
        </p>
        {info.state === 'ready' && !info.value ? <p className="hint">这是旧式归档（没有压缩包），恢复只会取消归档标记。</p> : null}
        {busy ? (
          <p className="hint" role="status" data-testid="restore-progress">
            {progress ? progressText(progress) : '准备中…'}
          </p>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={busy || info.state === 'loading'} onClick={() => void submit()} data-testid="restore-confirm">
            {busy ? '正在恢复…' : '恢复'}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={close}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
