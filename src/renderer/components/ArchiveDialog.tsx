import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { archiveInfoText, archiveResultLines, branchText, groupWorktrees, progressText, restoreResultLines } from '../archiveLogic'
import { formatBytes, type ArchiveInfo, type ArchivePreview, type ArchiveProgress } from '@shared/projectArchive'

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; value: T }

/**
 * 项目归档 / 恢复弹窗（D-69，TK-372）：
 * - 归档：先调 archivePreview，列出 worktree（会话、分支、大小）、醒目标出会打包保存的未提交改动、预计释放空间与压缩包位置；
 *   预检失败（如目标卷空间不足）时禁用确认并说明原因；确认后按后端推送的进度显示阶段与当前项，完成后显示结果；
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

function ArchiveView({ slug }: { slug: string }): React.JSX.Element {
  const close = useStore((s) => s.closeArchiveDialog)
  const refreshProjects = useStore((s) => s.refreshProjects)
  const name = useStore((s) => s.projects.find((p) => p.slug === slug)?.name ?? slug)
  const [preview, setPreview] = useState<Loaded<ArchivePreview>>({ state: 'loading' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string[] | null>(null)
  const progress = useArchiveProgress(slug, busy)

  useEffect(() => {
    let alive = true
    window.flagship
      .archivePreview(slug)
      .then((value) => alive && setPreview({ state: 'ready', value }))
      .catch((e: unknown) => alive && setPreview({ state: 'error', message: errMsg(e) }))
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
        <div className="modal archive-dialog" role="dialog" aria-label="归档结果" data-testid="archive-result">
          <h3>已归档项目 {name}</h3>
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
    if (busy || preview.state !== 'ready') return
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.archiveProject(slug)
      if ('cancelled' in r) setError('已取消归档')
      else setDone(archiveResultLines(r))
    } catch (e) {
      setError(errMsg(e))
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
          会先关闭项目（停止全部 agent），把项目数据打包成压缩包，再<strong>删除各 agent 的 worktree</strong>来释放磁盘空间。主仓库、全部分支与提交、Claude 会话记录都不动；以后可以随时恢复。
        </p>
        {loading ? <p className="hint" data-testid="archive-loading">正在检查 worktree 与目录大小…</p> : null}
        {preview.state === 'error' ? (
          <div className="form-error" role="alert" data-testid="archive-preview-error">
            无法归档：{preview.message}
          </div>
        ) : null}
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
          <button type="button" className="btn danger" disabled={busy || preview.state !== 'ready'} onClick={() => void submit()} data-testid="archive-confirm">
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
