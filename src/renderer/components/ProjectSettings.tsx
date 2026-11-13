import { useState } from 'react'
import { useStore } from '../store'
import { errMsg, settingsFormOf, settingsFormProblem, settingsPatchOf, type ProjectSettingsForm } from '../newProjectLogic'

/** 项目设置：名称、目标、worktree 初始化命令（非破坏性字段）。修改只影响之后新建的 worktree。 */
export function ProjectSettings(): React.JSX.Element | null {
  const project = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug))
  const close = useStore((s) => s.closeProjectSettings)
  const [form, setForm] = useState<ProjectSettingsForm | null>(() => (project ? settingsFormOf(project) : null))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  if (!project || !form) return null

  const patch = (p: Partial<ProjectSettingsForm>): void => {
    setForm({ ...form, ...p })
    setSaved(false)
  }
  const problem = settingsFormProblem(form)
  const change = settingsPatchOf(project, form)

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (problem || !change || saving) return
    setSaving(true)
    setError(null)
    try {
      const next = await window.flagship.updateProjectSettings(change)
      setForm(settingsFormOf(next))
      setSaved(true)
    } catch (err) {
      setError(errMsg(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="new-project" onSubmit={(e) => void save(e)}>
      <h2>项目设置</h2>
      <label>
        <span>名称</span>
        <input value={form.name} onChange={(e) => patch({ name: e.target.value })} disabled={saving} />
      </label>
      <label>
        <span>项目目标（Markdown，会写入各会话的提示词）</span>
        <textarea rows={6} value={form.goal} onChange={(e) => patch({ goal: e.target.value })} disabled={saving} />
      </label>
      <label>
        <span>worktree 初始化命令（留空表示不配置）</span>
        <input
          value={form.worktreeSetup}
          onChange={(e) => patch({ worktreeSetup: e.target.value })}
          disabled={saving}
          placeholder="例如 ./scripts/bootstrap.sh"
        />
      </label>
      <label>
        <span>初始化超时（秒，留空为 900）</span>
        <input value={form.timeoutSec} onChange={(e) => patch({ timeoutSec: e.target.value })} disabled={saving} inputMode="numeric" />
      </label>
      <p className="hint">
        初始化命令修改后只影响<strong>之后新建</strong>的 worktree；已有 worktree 可在会话详情里手动“重新运行 worktree 初始化”。
        脚本环境变量：FLAGSHIP_PROJECT、FLAGSHIP_ROLE、FLAGSHIP_WORKTREE、FLAGSHIP_MAIN_BRANCH、FLAGSHIP_REPO，另有 CI=1、BOOTSTRAP_NO_LIVE=1。
      </p>
      {problem ? <div className="field-error">{problem}</div> : null}
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="row actions">
        <button type="submit" className="btn primary" disabled={saving || problem !== null || !change}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button type="button" className="btn" onClick={close} disabled={saving}>
          返回
        </button>
        {saved ? <span className="hint">已保存</span> : null}
      </div>
    </form>
  )
}
