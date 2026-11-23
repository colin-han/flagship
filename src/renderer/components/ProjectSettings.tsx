import { useState } from 'react'
import { changedExtraKeys, rolesAffectedBy } from '@shared/extraPrompts'
import { useStore } from '../store'
import { Markdown } from './Markdown'
import { ReleaseBranchSelect } from './ReleaseBranchSelect'
import { IconPicker } from './IconPicker'
import { THEME_COLORS, themeColorOf } from '@shared/projectTheme'
import { errMsg, settingsFormOf, settingsFormProblem, settingsPatchOf, type ProjectSettingsForm } from '../newProjectLogic'

/** 项目设置：名称、目标、worktree 初始化命令（非破坏性字段）。修改只影响之后新建的 worktree。 */
export function ProjectSettings(): React.JSX.Element | null {
  const project = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug))
  const close = useStore((s) => s.closeProjectSettings)
  const [form, setForm] = useState<ProjectSettingsForm | null>(() => (project ? settingsFormOf(project) : null))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [tab, setTab] = useState('common')
  const [preview, setPreview] = useState(false)
  const [restartRoles, setRestartRoles] = useState<string[]>([])
  const sessionAction = useStore((s) => s.sessionAction)
  const allProjects = useStore((s) => s.projects)
  const closeProject = useStore((s) => s.closeProject)
  const setProjectArchived = useStore((s) => s.setProjectArchived)
  const openDeleteDialog = useStore((s) => s.openDeleteDialog)
  const modelProfiles = useStore((s) => s.settings?.settings.modelProfiles)
  const profileNames = Object.keys(modelProfiles ?? {})
  if (!project || !form) return null
  const autoColor = themeColorOf({ slug: project.slug }, allProjects.map((p) => (p.slug === project.slug ? { slug: p.slug } : p)))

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
      // 附加提示词变化：受影响的会话需重启才会读到新提示词
      const roles = new Set(changedExtraKeys(project.extraPrompts, next.extraPrompts).flatMap((k) => rolesAffectedBy(k, next.sessions)))
      setRestartRoles([...roles])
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
      <div className="field">
        <span className="field-head">项目图标</span>
        <IconPicker slug={project.slug} name={form.name} repoPath={project.repoPath} value={form.icon} onChange={(icon) => patch({ icon })} disabled={saving} />
        <em className="hint">保存后该项目的所有窗口立即更新。</em>
      </div>
      <div className="field">
        <span className="field-head">主题色</span>
        <ThemeColorPicker value={form.themeColor} auto={autoColor} onChange={(themeColor) => patch({ themeColor })} disabled={saving} />
        <em className="hint">用于窗口顶栏、左栏色条与主入口输入框边框，帮助一眼认出当前项目；留空按项目自动分配。</em>
      </div>
      <label>
        <span>模型 Profile（绑定槽位的会话跟随它切换模型与 modelProvider；不使用 = 各会话按自身配置）</span>
        <select value={form.modelProfile} onChange={(e) => patch({ modelProfile: e.target.value })} disabled={saving} data-testid="project-model-profile">
          <option value="">不使用</option>
          {profileNames.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
          {form.modelProfile !== '' && !profileNames.includes(form.modelProfile) ? <option value={form.modelProfile}>{form.modelProfile}（已删除）</option> : null}
        </select>
        <em className="hint">引用后，绑定 Profile 槽位的会话按对应槽位的模型 / modelProvider 运行；Profile 内容或引用变更即时保存，运行中的会话在当前任务完成后自动应用并重启。</em>
      </label>
      <label>
        <span>匹配词（防发错项目：用逗号 / 顿号 / 换行分隔，可留空）</span>
        <input value={form.keywords} onChange={(e) => patch({ keywords: e.target.value })} disabled={saving} placeholder="例如 卡片、停靠" />
        <em className="hint">在别的窗口发送的消息提到「项目名、标识或这些词」（而没提到当前项目）时，发送前会提示是否发错了项目。</em>
      </label>
      <label>
        <span>项目目标（Markdown，会写入各会话的提示词）</span>
        <textarea rows={6} value={form.goal} onChange={(e) => patch({ goal: e.target.value })} disabled={saving} />
      </label>
      <label>
        <span>发布分支（留空 = 与主工作分支相同）</span>
        <ReleaseBranchSelect repoPath={project.repoPath} value={form.releaseBranch} onChange={(releaseBranch) => patch({ releaseBranch })} disabled={saving} />
        <em className="hint">自动更新与发布脚本以它为准；Git 状态段显示主工作分支与它的差异。</em>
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
      <label className="row">
        <input type="checkbox" checked={form.hibernateEnabled} onChange={(e) => patch({ hibernateEnabled: e.target.checked })} disabled={saving} />
        <span>项目空闲自动休眠（所有会话停止，有新消息时自动唤醒）</span>
      </label>
      <label>
        <span>空闲多少分钟后休眠（留空为 10）</span>
        <input value={form.hibernateIdleMin} onChange={(e) => patch({ hibernateIdleMin: e.target.value })} disabled={saving || !form.hibernateEnabled} inputMode="numeric" />
      </label>
      <fieldset className="extra-prompts">
        <legend>附加提示词（项目约定）</legend>
        <p className="hint">
          追加到会话提示词中“本项目约定”一节，<strong>与通用规则冲突时以它为准</strong>（git 纪律中的禁止项不可覆盖）。通用 → 所有会话；worker → 所有 worker；其余按角色名。
        </p>
        <div className="extra-tabs" role="tablist">
          {[
            { key: 'common', label: '通用' },
            { key: 'worker', label: 'worker' },
            ...project.sessions.map((s) => ({ key: s.role, label: s.role }))
          ].map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`btn small${tab === t.key ? ' primary' : ''}${(form.extra[t.key] ?? '').trim() !== '' ? ' has-content' : ''}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              {(form.extra[t.key] ?? '').trim() !== '' ? ' •' : ''}
            </button>
          ))}
          <button type="button" className="btn small" onClick={() => setPreview((p) => !p)}>
            {preview ? '编辑' : '预览'}
          </button>
        </div>
        {preview ? (
          <div className="goal-preview">{(form.extra[tab] ?? '').trim() ? <Markdown>{form.extra[tab] ?? ''}</Markdown> : <p className="empty-hint">（空）</p>}</div>
        ) : (
          <textarea
            rows={10}
            value={form.extra[tab] ?? ''}
            onChange={(e) => patch({ extra: { ...form.extra, [tab]: e.target.value } })}
            disabled={saving}
            placeholder="markdown；例如：开任务分支用 scripts/create-branch.sh <分支> --base <主工作分支>"
          />
        )}
      </fieldset>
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
      <div className="project-danger-zone" data-testid="project-danger-zone">
        <span className="field-head">关闭 / 归档 / 删除</span>
        <p className="hint">关闭：停止全部 agent 并移出已打开项目，数据保留、随时可重新打开。归档：关闭后在项目列表里默认隐藏。删除：关闭后删除看板、事件、memory、附件，需输入项目名确认。</p>
        <div className="row actions">
          <button type="button" className="btn" disabled={saving} onClick={() => void closeProject(project.slug)}>
            关闭项目
          </button>
          <button type="button" className="btn" disabled={saving} onClick={() => void setProjectArchived(project.slug, true)}>
            归档项目
          </button>
          <button type="button" className="btn danger" disabled={saving} onClick={() => openDeleteDialog(project.slug)}>
            删除项目…
          </button>
        </div>
      </div>
      {restartRoles.length > 0 ? (
        <div className="hint" role="status">
          附加提示词已保存，需重启对应会话后生效：<span className="mono">{restartRoles.join('、')}</span>{' '}
          <button
            type="button"
            className="btn small"
            onClick={() => {
              const roles = restartRoles
              setRestartRoles([])
              for (const r of roles) void sessionAction(r, 'restart')
            }}
          >
            重启这些会话
          </button>
        </div>
      ) : null}
    </form>
  )
}

/** 主题色选择：预设色块 + 自定义取色 + 恢复自动。value 为空表示自动，auto 是此时实际生效的颜色。 */
function ThemeColorPicker({ value, auto, onChange, disabled }: { value: string; auto: string; onChange: (c: string) => void; disabled?: boolean }): React.JSX.Element {
  const shown = value || auto
  return (
    <div className="theme-picker" data-testid="theme-picker">
      {THEME_COLORS.map((c) => (
        <button key={c} type="button" className={`theme-swatch${shown.toLowerCase() === c ? ' on' : ''}`} style={{ background: c }} aria-label={`主题色 ${c}`} aria-pressed={value.toLowerCase() === c} disabled={disabled} onClick={() => onChange(c)} />
      ))}
      <input type="color" aria-label="自定义主题色" value={shown} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
      <button type="button" className="btn small" disabled={disabled || value === ''} onClick={() => onChange('')}>
        自动
      </button>
    </div>
  )
}
