import { useCallback, useEffect, useState } from 'react'
import type { ProjectConfig } from '@shared/types'
import type { SettingsDiffEntry } from '@shared/projectSettingsFile'
import { settingsDiffRows, type SettingsDiffRow } from '../projectSettingsLogic'
import { errMsg } from '../newProjectLogic'

/**
 * 仓库中的设置（D-6 / TK-22）：项目设置保存到 git 仓库 `.flagship/settings-<主工作分支>.json`。
 * 手动触发（D-6 定论）：进入分区时读取并比较；「保存到仓库」提交当前已保存的设置，
 * 「从仓库读取」确认后覆盖本地可移植设置（本机路径不变）。独立动作，不进入底部保存栏。
 */

type RepoState =
  | { t: 'loading' }
  | { t: 'missing' }
  | { t: 'invalid'; error: string }
  | { t: 'identical'; savedAt: string }
  | { t: 'diff'; savedAt: string; diff: SettingsDiffEntry[] }

/** 差异条目的展示行。 */
const toRows = (diff: SettingsDiffEntry[]): SettingsDiffRow[] => settingsDiffRows(diff)

const savedAtText = (savedAt: string): string => {
  const t = Date.parse(savedAt)
  return Number.isNaN(t) ? savedAt : new Date(t).toLocaleString()
}

/** 值摘要展示：TK-21 给的是 JSON 形式（如 `"#abcdef"`），去掉首尾引号更易读。 */
const briefText = (v: string | undefined): string => (v === undefined ? '（无）' : v.replace(/^"|"$/g, ''))

export function RepoSettingsSection({ project, dirtyCount, onApplied }: { project: ProjectConfig; dirtyCount: number; onApplied: (cfg: ProjectConfig) => void }): React.JSX.Element {
  const [state, setState] = useState<RepoState>({ t: 'loading' })
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saveResult, setSaveResult] = useState<{ commit: string | null } | null>(null)
  const [confirming, setConfirming] = useState(false)

  const load = useCallback((): void => {
    void window.flagship
      .compareRepoProjectSettings()
      .then((r): void => {
        if (r.status === 'missing') setState({ t: 'missing' })
        else if (r.status === 'invalid') setState({ t: 'invalid', error: r.error })
        else if (r.status === 'identical') setState({ t: 'identical', savedAt: r.savedAt })
        else setState({ t: 'diff', savedAt: r.savedAt, diff: r.diff })
      })
      .catch((e: unknown) => setState({ t: 'invalid', error: errMsg(e) }))
  }, [])
  useEffect(() => {
    // 状态在本轮读取完成前保持上一轮的值（首轮为「读取中」），不做同步 setState
    load()
  }, [load, reload, project.slug, project.mainBranch])

  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setSaveResult(null)
    try {
      const r = await window.flagship.saveRepoProjectSettings()
      setSaveResult({ commit: r.commit })
      setReload((n) => n + 1)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const apply = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const r = await window.flagship.applyRepoProjectSettings()
      setConfirming(false)
      onApplied(r.cfg)
      setSaveResult(null)
      setReload((n) => n + 1)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const rows = state.t === 'diff' ? toRows(state.diff) : []
  const fileName = `.flagship/settings-${project.mainBranch.replace(/\//g, '_')}.json`

  const statusLine = (() => {
    switch (state.t) {
      case 'loading':
        return <span className="hint" data-testid="repo-settings-status">读取中…</span>
      case 'missing':
        return (
          <span className="hint" data-testid="repo-settings-status">
            仓库里还没有 <span className="mono">{fileName}</span>（点「保存到仓库」首次写入）。
          </span>
        )
      case 'identical':
        return (
          <span className="hint" data-testid="repo-settings-status">
            ✓ 与本地一致（上次保存：<span className="mono">{savedAtText(state.savedAt)}</span>）
          </span>
        )
      case 'invalid':
        return (
          <span className="field-error" data-testid="repo-settings-status">
            读取失败：{state.error}
          </span>
        )
      case 'diff':
        return (
          <span className="hint" data-testid="repo-settings-status">
            仓库设置与本地有 {state.diff.length} 处差异（文件上次保存：<span className="mono">{savedAtText(state.savedAt)}</span>）：
          </span>
        )
    }
  })()

  return (
    <section className="settings-section" aria-label="仓库中的设置">
      <h3>仓库中的设置</h3>
      <span className="hint">
        把项目设置存进仓库里的 <span className="mono">{fileName}</span>（不同主工作分支互相隔离），团队其他人或新建项目时可以直接复用。
        只保存可移植设置（名称、目标、模型、提示词等）；仓库路径、本机运行状态与密钥永远不进仓库。
      </span>
      {statusLine}
      {state.t === 'diff' ? (
        <ul className="repo-settings-diff" data-testid="repo-settings-diff">
          {rows.map((r) => (
            <li key={r.label}>
              <span className="repo-settings-diff-label">{r.label}</span>
              <span className="repo-settings-diff-values">
                本地 <span className="mono">{briefText(r.local)}</span> → 仓库 <span className="mono">{briefText(r.repo)}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="row actions repo-settings-actions">
        <button
          type="button"
          className="btn"
          data-testid="repo-settings-save"
          disabled={busy || dirtyCount > 0}
          title={dirtyCount > 0 ? `有 ${dirtyCount} 项未保存的修改，先点底部「保存」再写仓库` : undefined}
          onClick={() => void save()}
        >
          保存到仓库
        </button>
        <button type="button" className="btn" data-testid="repo-settings-apply" disabled={busy || state.t !== 'diff'} onClick={() => setConfirming(true)}>
          从仓库读取…
        </button>
        {dirtyCount > 0 ? <span className="hint">页面有未保存的修改，先点底部「保存」再写仓库。</span> : null}
      </div>
      {saveResult ? (
        saveResult.commit === null ? (
          <span className="hint" data-testid="repo-settings-save-result" role="status">
            与仓库一致，无需保存。
          </span>
        ) : (
          <span className="hint" data-testid="repo-settings-save-result" role="status">
            已保存到仓库，提交 <span className="mono">{saveResult.commit}</span>
          </span>
        )
      ) : null}
      {error ? (
        <span className="form-error" data-testid="repo-settings-error" role="alert">
          {error}
        </span>
      ) : null}
      {confirming && state.t === 'diff' ? (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="dialog" aria-label="从仓库读取项目设置" data-testid="repo-settings-confirm">
            <h3>从仓库读取项目设置？</h3>
            <p className="hint">将用仓库里的设置覆盖本地以下 {state.diff.length} 项（只覆盖可移植设置，本机路径不变；模型变化按既有规则在当前任务完成后重启会话生效）：</p>
            <ul className="repo-settings-diff">
              {rows.map((r) => (
                <li key={r.label}>
                  <span className="repo-settings-diff-label">{r.label}</span>
                  <span className="repo-settings-diff-values">
                    本地 <span className="mono">{briefText(r.local)}</span> → 仓库 <span className="mono">{briefText(r.repo)}</span>
                  </span>
                </li>
              ))}
            </ul>
            {error ? (
              <span className="form-error" role="alert">
                {error}
              </span>
            ) : null}
            <div className="row actions">
              <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
                取消
              </button>
              <button type="button" className="btn primary" data-testid="repo-settings-confirm-apply" disabled={busy} onClick={() => void apply()}>
                {busy ? '读取中…' : '读取并应用'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
