import { useState } from 'react'
import type { SettingEffect, SettingsView } from '@shared/ipc'
import type { CustomEnvProfile, ExecStatsView, SettingsPatch } from '@shared/types'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { execStatsText } from '../loadLogic'
import { buildPatch, EFFECT_LABEL, formOf, parseProfileText, profileToText, secretStatus, WATCHDOG_FIELDS, type SettingsForm } from '../settingsLogic'

function Effect({ kind }: { kind: SettingEffect | undefined }): React.JSX.Element | null {
  if (!kind) return null
  return <span className={`tag effect-${kind}`}>{EFFECT_LABEL[kind]}</span>
}

function Row({ label, effect, hint, error, children }: { label: string; effect?: SettingEffect; hint?: string; error?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <label className="settings-row">
      <span className="settings-label">
        {label} <Effect kind={effect} />
      </span>
      {children}
      {hint ? <em className="hint">{hint}</em> : null}
      {error ? <em className="field-error">{error}</em> : null}
    </label>
  )
}

function ProfileEditor({
  name,
  initial,
  view,
  onSave,
  onDelete
}: {
  name: string | null
  initial: CustomEnvProfile
  view: SettingsView
  onSave(name: string, p: CustomEnvProfile): Promise<void>
  onDelete?: () => Promise<void>
}): React.JSX.Element {
  const [newName, setNewName] = useState('')
  const [text, setText] = useState(profileToText(initial))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const used = name ? (view.profileUsage[name] ?? []) : []
  const parsed = parseProfileText(text)
  const profileForStatus = 'profile' in parsed ? parsed.profile : initial

  const save = async (): Promise<void> => {
    if (!('profile' in parsed)) {
      setError(parsed.error)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onSave(name ?? newName.trim(), parsed.profile)
      if (name === null) {
        setNewName('')
        setText(profileToText({ set: {}, clear: [], secretKeys: [] }))
      }
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="profile-editor">
      {name === null ? (
        <Row label="新 profile 名称" hint="小写字母开头，仅含小写字母、数字、连字符">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="例如 my-proxy" disabled={busy} />
        </Row>
      ) : (
        <h4 className="mono">{name}</h4>
      )}
      <Row label="设置值（每行 KEY=value，只放非敏感值）">
        <textarea rows={3} value={text.set} onChange={(e) => setText({ ...text, set: e.target.value })} disabled={busy} placeholder="ANTHROPIC_BASE_URL=https://…" />
      </Row>
      <Row label="置空变量（每行一个变量名，启动时强制清空）">
        <textarea rows={2} value={text.clear} onChange={(e) => setText({ ...text, clear: e.target.value })} disabled={busy} placeholder="ANTHROPIC_API_KEY" />
      </Row>
      <Row label="密钥变量（每行一个变量名；值写在 .env.local，不会存进 settings.json）">
        <textarea rows={2} value={text.secrets} onChange={(e) => setText({ ...text, secrets: e.target.value })} disabled={busy} placeholder="ANTHROPIC_AUTH_TOKEN" />
        {secretStatus(profileForStatus, view.envLocalKeys).map((s) => (
          <span key={s.key} className={`tag ${s.present ? 'tag-ok' : 'tag-missing'}`}>
            {s.key}：{s.present ? '.env.local 已配置' : '.env.local 缺少'}
          </span>
        ))}
      </Row>
      {error ? <div className="form-error">{error}</div> : null}
      <div className="row actions">
        <button type="button" className="btn primary" disabled={busy || (name === null && newName.trim() === '')} onClick={() => void save()}>
          {name === null ? '添加 profile' : '保存 profile'}
        </button>
        {name !== null && onDelete ? (
          <button
            type="button"
            className="btn danger"
            disabled={busy || used.length > 0}
            title={used.length > 0 ? `正被使用：${used.join('、')}` : undefined}
            onClick={() => {
              setBusy(true)
              onDelete()
                .catch((e: unknown) => setError(errMsg(e)))
                .finally(() => setBusy(false))
            }}
          >
            删除
          </button>
        ) : null}
        {used.length > 0 ? <span className="hint">使用中：{used.join('、')}</span> : null}
      </div>
    </div>
  )
}

/** 应用设置（Cmd+,）：分组表单；每项标注生效方式。 */
export function SettingsPanel(): React.JSX.Element {
  const view = useStore((s) => s.settings)
  const close = useStore((s) => s.closeSettings)
  const [form, setForm] = useState<SettingsForm | null>(null)
  const [formFor, setFormFor] = useState<SettingsView | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({})
  const [saved, setSaved] = useState<string | null>(null)

  // 视图到达（或被别处更新）且本地没有未保存修改时，用它重置表单。
  if (view && formFor !== view && (form === null || formFor === null || JSON.stringify(formOf(formFor)) === JSON.stringify(form))) {
    setForm(formOf(view))
    setFormFor(view)
  }
  const dirty = view !== null && form !== null && JSON.stringify(formOf(view)) !== JSON.stringify(form)
  const blockingProps = useRestartBlocker('app-settings', dirty || saving)

  const save = async (patch: SettingsPatch): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      await window.flagship.updateSettings(patch)
      return
    } finally {
      setSaving(false)
    }
  }

  if (!view || !form) {
    return (
      <div className="new-project">
        <h2>设置</h2>
        <p className="empty-hint">加载中…</p>
        <div className="row actions">
          <button type="button" className="btn" onClick={close}>
            返回
          </button>
        </div>
      </div>
    )
  }

  const patchForm = (p: Partial<SettingsForm>): void => {
    setForm({ ...form, ...p })
    setSaved(null)
  }
  const eff = (k: string): SettingEffect | undefined => view.effects[k]
  const d = view.defaults

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const { patch, errors: errs } = buildPatch(view, form)
    setErrors(errs)
    if (Object.keys(errs).length > 0 || Object.keys(patch).length === 0) return
    try {
      await save(patch)
      const touched = Object.keys(patch)
      const needsRestart = touched.some((k) => view.effects[k] === 'restart-app')
      setSaved(needsRestart ? '已保存。部分项需重启 app 后生效（见各项标注）。' : '已保存。')
      if (touched.includes('mcpPort')) setSaved('已保存。MCP 端口修改后需重启 app，且运行中的会话需重启才能连上新端口。')
    } catch (err) {
      setError(errMsg(err))
    }
  }

  const saveProfile = async (name: string, p: CustomEnvProfile): Promise<void> => {
    await window.flagship.updateSettings({ envProfiles: { ...view.settings.envProfiles, [name]: p } })
  }
  const deleteProfile = async (name: string): Promise<void> => {
    const rest = { ...view.settings.envProfiles }
    delete rest[name]
    await window.flagship.updateSettings({ envProfiles: Object.keys(rest).length > 0 ? rest : null })
  }

  const customNames = Object.keys(view.settings.envProfiles ?? {}).sort()

  return (
    <div className="new-project settings-panel" {...blockingProps}>
      <h2>设置</h2>
      <form className="settings-form" onSubmit={(e) => void submit(e)}>
        <fieldset>
          <legend>通用</legend>
          <label className="settings-check">
            <input type="checkbox" checked={form.notifications} onChange={(e) => patchForm({ notifications: e.target.checked })} />
            <span>
              发 macOS 系统通知（待回复讨论、合并失败、会话异常） <Effect kind={eff('notifications')} />
            </span>
          </label>
          <label className="settings-check">
            <input type="checkbox" checked={form.preventIdleSleep} onChange={(e) => patchForm({ preventIdleSleep: e.target.checked })} />
            <span>
              有未完成任务时阻止系统空闲休眠（合盖休眠无法阻止；左栏底部显示 ☕） <Effect kind={eff('preventIdleSleep')} />
            </span>
          </label>
          <Row label="暂停任务多久之后才开始的，不计入未完成（小时）" effect={eff('sleepGuardNotBeforeHours')} error={errors['sleepGuardNotBeforeHours']} hint="留空 = 2">
            <input value={form.sleepGuardNotBeforeHours} onChange={(e) => patchForm({ sleepGuardNotBeforeHours: e.target.value })} inputMode="decimal" placeholder="2" />
          </Row>
          <p className="hint">主题：当前跟随系统，暂不提供手动切换。</p>
        </fieldset>

        <fieldset>
          <legend>更新与发布</legend>
          <label className="settings-check">
            <input type="checkbox" checked={form.autoUpdate} onChange={(e) => patchForm({ autoUpdate: e.target.checked })} />
            <span>
              发布分支前进时自动构建、安装并重启 <Effect kind={eff('autoUpdate')} />
            </span>
          </label>
          <label className="settings-check">
            <input type="checkbox" checked={form.hotUpdate} onChange={(e) => patchForm({ hotUpdate: e.target.checked })} />
            <span>
              只改前端时热更新（只构建界面、各窗口刷新，不重启 app；含 src/main 等改动仍完整安装） <Effect kind={eff('hotUpdate')} />
            </span>
          </label>
          <Row label="发布分支" hint="已迁移到项目设置（每个项目各自配置）；这里的全局值只作为未设置时的回退">
            <input value={form.releaseBranch === '' ? d.releaseBranch : form.releaseBranch} readOnly aria-readonly="true" />
          </Row>
          <Row label="app 自身对应的项目" effect={eff('selfProject')} hint={`留空 = ${d.selfProject}`}>
            <input value={form.selfProject} onChange={(e) => patchForm({ selfProject: e.target.value })} placeholder={d.selfProject} />
          </Row>
        </fieldset>

        <fieldset>
          <legend>会话</legend>
          <label className="settings-check">
            <input type="checkbox" checked={form.autoRestartStaleSessions} onChange={(e) => patchForm({ autoRestartStaleSessions: e.target.checked })} />
            <span>
              提示词已更新的会话在空闲时自动重启（空闲 ≥ 1 分钟、2 分钟内没人在其终端键入；关闭后保留「需重启」提示与手动重启入口） <Effect kind={eff('autoRestartStaleSessions')} />
            </span>
          </label>
          <label className="settings-check">
            <input type="checkbox" checked={form.backgroundStatusLine} onChange={(e) => patchForm({ backgroundStatusLine: e.target.checked })} />
            <span>
              后台会话跟随用户配置的状态栏（默认关闭：状态栏每次刷新都会拉起一串进程，而后台会话只有打开终端才看得到） <Effect kind={eff('backgroundStatusLine')} />
            </span>
          </label>
          <Row label="会话中禁用的插件（一行一个，name@marketplace）" effect={eff('disabledSessionPlugins')} error={errors['disabledPlugins']} hint="只影响 Flagship 启动的会话，不改 ~/.claude/settings.json；重启会话后生效。清空 = 不禁用任何插件">
            <textarea rows={3} value={form.disabledPlugins} onChange={(e) => patchForm({ disabledPlugins: e.target.value })} placeholder="cc-plugin-you-should-know@builtin" />
          </Row>
          <Row label="claude 可执行文件路径" effect={eff('claudePath')} hint="留空 = 自动查找">
            <input value={form.claudePath} onChange={(e) => patchForm({ claudePath: e.target.value })} placeholder="/usr/local/bin/claude" />
          </Row>
          <Row label="默认模型（新增 worker 时预选）" effect={eff('defaultModel')} error={errors['defaultModel']} hint={`留空 = ${d.defaultModel}`}>
            <input value={form.defaultModel} onChange={(e) => patchForm({ defaultModel: e.target.value })} placeholder={d.defaultModel} />
          </Row>
          <Row label="task-manager 走查间隔（分钟，0 = 关闭）" effect={eff('taskReviewIntervalMin')} error={errors['taskReviewIntervalMin']} hint={`留空 = ${d.taskReviewIntervalMin}`}>
            <input value={form.taskReviewIntervalMin} onChange={(e) => patchForm({ taskReviewIntervalMin: e.target.value })} inputMode="numeric" placeholder={String(d.taskReviewIntervalMin)} />
          </Row>
          <Row label="Git 状态段自动 fetch 间隔（分钟，0 = 关闭）" effect={eff('gitAutoFetchMin')} error={errors['gitAutoFetchMin']} hint={`留空 = ${d.gitAutoFetchMin}`}>
            <input value={form.gitAutoFetchMin} onChange={(e) => patchForm({ gitAutoFetchMin: e.target.value })} inputMode="numeric" placeholder={String(d.gitAutoFetchMin)} />
          </Row>
          <label className="settings-check">
            <input type="checkbox" checked={form.watchdogEnabled} onChange={(e) => patchForm({ watchdogEnabled: e.target.checked })} />
            <span>
              启用会话异常巡检 <Effect kind={eff('watchdog')} />
            </span>
          </label>
          {WATCHDOG_FIELDS.map((w) => (
            <Row key={w.key} label={`${w.label}（${w.unit}）`} effect={eff('watchdog')} error={errors[`watchdog.${w.key}`]} hint={`留空 = ${d.watchdog[w.key]}`}>
              <input
                value={form.watchdog[w.key] ?? ''}
                onChange={(e) => patchForm({ watchdog: { ...form.watchdog, [w.key]: e.target.value } })}
                inputMode="decimal"
                placeholder={String(d.watchdog[w.key])}
                disabled={!form.watchdogEnabled}
              />
            </Row>
          ))}
        </fieldset>

        <fieldset>
          <legend>终端</legend>
          <Row label="字号" effect={eff('terminal')} error={errors['fontSize']} hint={`留空 = ${d.terminal.fontSize}，范围 ${view.limits.terminal.fontSize.min}-${view.limits.terminal.fontSize.max}`}>
            <input value={form.fontSize} onChange={(e) => patchForm({ fontSize: e.target.value })} inputMode="decimal" placeholder={String(d.terminal.fontSize)} />
          </Row>
          <Row label="行高" effect={eff('terminal')} error={errors['lineHeight']} hint={`留空 = ${d.terminal.lineHeight}，范围 ${view.limits.terminal.lineHeight.min}-${view.limits.terminal.lineHeight.max}`}>
            <input value={form.lineHeight} onChange={(e) => patchForm({ lineHeight: e.target.value })} inputMode="decimal" placeholder={String(d.terminal.lineHeight)} />
          </Row>
        </fieldset>

        <fieldset>
          <legend>高级</legend>
          <Row label="MCP 端口" effect={eff('mcpPort')} error={errors['mcpPort']} hint={`留空 = ${d.mcpPort}。修改后需重启 app，且运行中的会话需重启才能连上新端口`}>
            <input value={form.mcpPort} onChange={(e) => patchForm({ mcpPort: e.target.value })} inputMode="numeric" placeholder={String(d.mcpPort)} />
          </Row>
          <ExecStats />
        </fieldset>

        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="row actions">
          <button type="submit" className="btn primary" disabled={saving || !dirty}>
            {saving ? '保存中…' : '保存设置'}
          </button>
          <button type="button" className="btn" onClick={close} disabled={saving}>
            返回
          </button>
          {saved ? <span className="hint">{saved}</span> : null}
        </div>
      </form>

      <fieldset className="settings-profiles">
        <legend>
          环境配置（env profile） <Effect kind={eff('envProfiles')} />
        </legend>
        <p className="hint">
          内置：{view.builtinProfiles.join('、')}（不可修改）。自定义 profile 可在新增 / 修改 worker 时选用。<strong>token 类变量不要写进设置</strong>：把变量名列在“密钥变量”里，值写在
          <span className="mono"> {view.envLocalPath} </span>（每行 <span className="mono">KEY=value</span>；该文件在数据目录下，不入库）。当前已配置的键：
          {view.envLocalKeys.length > 0 ? view.envLocalKeys.join('、') : '（无）'}。
        </p>
        {customNames.map((n) => (
          <ProfileEditor key={n} name={n} initial={view.settings.envProfiles?.[n] ?? { set: {}, clear: [], secretKeys: [] }} view={view} onSave={saveProfile} onDelete={() => deleteProfile(n)} />
        ))}
        <h4>新增自定义 profile</h4>
        <ProfileEditor name={null} initial={{ set: {}, clear: [], secretKeys: [] }} view={view} onSave={saveProfile} />
      </fieldset>
    </div>
  )
}

/** 主进程创建子进程的统计（TK-81）：端点安全软件会检查每次 exec，这里按来源看次数；可清零重新计数。 */
function ExecStats(): React.JSX.Element {
  const [stats, setStats] = useState<ExecStatsView | null>(null)
  const load = (reset: boolean): void => {
    window.flagship
      .getExecStats(reset)
      .then(setStats)
      .catch(() => undefined)
  }
  return (
    <div className="exec-stats">
      <div className="row">
        <button type="button" className="btn" onClick={() => load(false)}>
          查看子进程创建统计
        </button>
        <button type="button" className="btn" onClick={() => load(true)} title="返回当前统计后清零重新计数">
          读取并清零
        </button>
      </div>
      {stats ? (
        <div className="hint" data-testid="exec-stats">
          {execStatsText(stats)}
        </div>
      ) : null}
    </div>
  )
}
