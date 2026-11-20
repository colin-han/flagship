import { useEffect, useState } from 'react'
import type { CoserProfileInfo, SettingEffect, SettingsView } from '@shared/ipc'
import { GLM_ENDPOINTS, GLM_PROFILE_NAME, glmProfileTemplate, usesGlmModels, withGlmContextWindows, type GlmEndpoint } from '@shared/glmProfile'
import type { CustomEnvProfile, ExecStatsView, SettingsPatch } from '@shared/types'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { execStatsText } from '../loadLogic'
import { buildPatch, connectionResultText, contextModelsToText, EFFECT_LABEL, isSecretOverwriteError, formOf, parseContextModels, parsePrices, parseProfileText, pricesToText, profileToText, secretStatus, WATCHDOG_FIELDS, type SettingsForm } from '../settingsLogic'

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

/** 密钥框（TK-189）：粘贴后加密存入系统钥匙串，界面之后只显示"已设置"，不回显值。 */
function SecretField({ secretKey, present }: { secretKey: string; present: boolean }): React.JSX.Element {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      await window.flagship.setEnvSecret(secretKey, value)
      setValue('')
      setMsg('已加密保存')
    } catch (e) {
      setMsg(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="row secret-field">
      <span className="mono">{secretKey}</span>
      <span className={`tag ${present ? 'tag-ok' : 'tag-missing'}`}>{present ? '已设置' : '未设置'}</span>
      <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={present ? '粘贴新值以替换' : '粘贴密钥'} disabled={busy} />
      <button type="button" className="btn" disabled={busy || value.trim() === ''} onClick={() => void save()}>
        保存密钥
      </button>
      {msg ? <span className="hint">{msg}</span> : null}
    </div>
  )
}

/** 测试连接按钮：用该 profile 的 env 发一次最小请求。 */
function ConnectionTest({ name }: { name: string }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [text, setText] = useState<{ ok: boolean; text: string } | null>(null)
  const run = async (): Promise<void> => {
    setBusy(true)
    setText(null)
    try {
      const r = await window.flagship.testProfileConnection(name)
      setText({ ok: r.ok, text: connectionResultText(r) })
    } catch (e) {
      setText({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="row">
      <button type="button" className="btn" disabled={busy} onClick={() => void run()}>
        {busy ? '测试中…' : '测试连接'}
      </button>
      {text ? <span className={text.ok ? 'hint tag-ok' : 'field-error'}>{text.text}</span> : null}
    </div>
  )
}

function ProfileEditor({
  name,
  initial,
  initialName,
  view,
  onSave,
  onDelete
}: {
  name: string | null
  initial: CustomEnvProfile
  /** 新建时预填的名称（套用模板） */
  initialName?: string
  view: SettingsView
  onSave(name: string, p: CustomEnvProfile): Promise<void>
  onDelete?: () => Promise<void>
}): React.JSX.Element {
  const [newName, setNewName] = useState(initialName ?? '')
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
      <Row label="密钥变量（每行一个变量名；值加密存入钥匙串，不会存进 settings.json）">
        <textarea rows={2} value={text.secrets} onChange={(e) => setText({ ...text, secrets: e.target.value })} disabled={busy} placeholder="ANTHROPIC_AUTH_TOKEN" />
        {secretStatus(profileForStatus, view.secretKeys).map((s) => (
          <span key={s.key} className={`tag ${s.present ? 'tag-ok' : 'tag-missing'}`}>
            {s.key}：{s.present ? '密钥库已配置' : '密钥库缺少'}
          </span>
        ))}
      </Row>
      {name !== null
        ? initial.secretKeys.map((k) => <SecretField key={k} secretKey={k} present={view.secretKeys.includes(k)} />)
        : null}
      {name !== null && initial.set.ANTHROPIC_BASE_URL ? <ConnectionTest name={name} /> : null}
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

/** 新增自定义 profile：可套用"智谱 GLM"模板（端点二选一）。 */
function NewProfile({ view, onSave }: { view: SettingsView; onSave(name: string, p: CustomEnvProfile): Promise<void> }): React.JSX.Element {
  const [template, setTemplate] = useState<{ key: number; name: string; profile: CustomEnvProfile } | null>(null)
  const applyGlmTemplate = (endpoint: GlmEndpoint): void => {
    const taken = new Set(Object.keys(view.settings.envProfiles ?? {}))
    const base = endpoint === 'cn' ? GLM_PROFILE_NAME : `${GLM_PROFILE_NAME}-intl`
    setTemplate((t) => ({ key: (t?.key ?? 0) + 1, name: taken.has(base) ? '' : base, profile: glmProfileTemplate(endpoint) }))
  }
  return (
    <>
        <h4>新增自定义 profile</h4>
        <div className="row">
          <span className="hint">模板：</span>
          {(Object.keys(GLM_ENDPOINTS) as GlmEndpoint[]).map((ep) => (
            <button key={ep} type="button" className="btn" onClick={() => applyGlmTemplate(ep)}>
              智谱 GLM · {GLM_ENDPOINTS[ep].label}
            </button>
          ))}
        </div>
        <p className="hint">
          选模板会预填端点、模型映射（haiku / sonnet → glm-4.7，opus → glm-5.3-flash，fable → glm-5.3）和密钥变量名；保存后在 profile 下粘贴密钥即加密存入系统钥匙串。保存时顺带预填 glm 型号的 context 上限（取自智谱定价页：glm-4.7 为 200k，glm-5.3 系列为 1M；可在下方“模型 context 上限与价格”里改）。
        </p>
        <ProfileEditor key={template?.key ?? 0} name={null} initial={template?.profile ?? { set: {}, clear: [], secretKeys: [] }} initialName={template?.name} view={view} onSave={onSave} />
    </>
  )
}

/** 从 coser 导入 profile（TK-189）：列出 ~/.config/coser/profiles/*.toml，密钥值只写加密密钥库。 */
function CoserImport(): React.JSX.Element | null {
  const [list, setList] = useState<CoserProfileInfo[]>([])
  const [file, setFile] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    window.flagship
      .listCoserProfiles()
      .then((l) => {
        setList(l)
        setFile((f) => f || (l[0]?.file ?? ''))
      })
      .catch(() => setList([]))
  }, [])
  if (list.length === 0) return null
  const picked = list.find((l) => l.file === file)
  const run = async (overwriteSecrets: boolean): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await window.flagship.importCoserProfile(file, { ...(name.trim() ? { name: name.trim() } : {}), overwriteSecrets })
      setMsg({ ok: true, text: `已导入为 ${r.name}${r.secretKeys.length > 0 ? `，密钥 ${r.secretKeys.join('、')} 已加密保存` : ''}` })
      setName('')
    } catch (e) {
      const m = errMsg(e)
      if (!overwriteSecrets && isSecretOverwriteError(m) && window.confirm(`${m}\n\n确认用 coser 里的值覆盖密钥库中的同名密钥？`)) {
        await run(true)
        return
      }
      setMsg({ ok: false, text: m })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="coser-import">
      <h4>从 coser 导入</h4>
      <p className="hint">
        检测到 ~/.config/coser/profiles 下的配置。导入时非敏感项进 profile；{picked?.secretKeys.length ? picked.secretKeys.join('、') : 'TOKEN / KEY / SECRET 类变量'}的值只加密写入密钥库，不会进设置、日志或界面。
      </p>
      <div className="row">
        <select value={file} onChange={(e) => setFile(e.target.value)} disabled={busy}>
          {list.map((l) => (
            <option key={l.file} value={l.file}>
              {l.file}
              {l.baseUrl ? `（${l.baseUrl}）` : ''}
            </option>
          ))}
        </select>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`profile 名称（默认 ${file}）`} disabled={busy} />
        <button type="button" className="btn" disabled={busy || file === ''} onClick={() => void run(false)}>
          导入
        </button>
      </div>
      {msg ? <div className={msg.ok ? 'hint tag-ok' : 'form-error'}>{msg.text}</div> : null}
    </div>
  )
}

/** 应用设置（Cmd+,）：分组表单；每项标注生效方式。 */
/** 模型 context 上限与价格覆盖（D-31）：一行一个模型，保存后写 settings.json；空 = 恢复默认。 */
function ModelLimits({ view }: { view: SettingsView }): React.JSX.Element {
  const ctxText = contextModelsToText(view.settings.contextWindow?.models)
  const priceText = pricesToText(view.settings.costPrices)
  const [ctx, setCtx] = useState(ctxText)
  const [prices, setPrices] = useState(priceText)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const dirty = ctx !== ctxText || prices !== priceText
  const save = async (): Promise<void> => {
    const c = parseContextModels(ctx)
    if ('error' in c) return setMsg({ ok: false, text: c.error })
    const p = parsePrices(prices, view.settings.costPrices)
    if ('error' in p) return setMsg({ ok: false, text: p.error })
    setBusy(true)
    setMsg(null)
    try {
      const rest = { ...view.settings.contextWindow }
      delete rest.models
      const next = c.models ? { ...rest, models: c.models } : rest
      await window.flagship.updateSettings({ contextWindow: Object.keys(next).length > 0 ? next : null, costPrices: p.prices ?? null })
      setMsg({ ok: true, text: '已保存' })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <fieldset className="settings-profiles">
      <legend>
        模型 context 上限与价格 <Effect kind={view.effects.contextWindow} /> <Effect kind={view.effects.costPrices} />
      </legend>
      <Row label="context 上限（每行 模型前缀 = token 数，可写 200k / 1m；会话启动时注入，用于自动压缩与占用显示）">
        <textarea className="mono" rows={4} value={ctx} onChange={(e) => setCtx(e.target.value)} placeholder="glm-4.7 = 200k" />
      </Row>
      <Row label="价格覆盖（每行 模型 = 输入 输出 [缓存写 缓存读] [USD|CNY]，每百万 token；覆盖内置价目表）">
        <textarea className="mono" rows={4} value={prices} onChange={(e) => setPrices(e.target.value)} placeholder="glm-5.3 = 8 28 0 2 CNY" />
      </Row>
      <div className="row actions">
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
          保存
        </button>
        {msg ? <span className={msg.ok ? 'hint' : 'form-error'}>{msg.text}</span> : null}
      </div>
    </fieldset>
  )
}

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
    // 用到 glm 型号时顺带预填它们的 context 上限（只补缺失的前缀）
    const windows = usesGlmModels(p.set) ? withGlmContextWindows(view.settings.contextWindow) : undefined
    await window.flagship.updateSettings({ envProfiles: { ...view.settings.envProfiles, [name]: p }, ...(windows ? { contextWindow: windows } : {}) })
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
          内置：{view.builtinProfiles.join('、')}（不可修改）。自定义 profile 可在新增 / 修改 worker 时选用。<strong>token 类变量不要写进设置</strong>：把变量名列在“密钥变量”里，在对应 profile 下粘贴值即可——值经系统钥匙串（safeStorage）加密保存，界面不回显。当前已配置的键：
          {view.secretKeys.length > 0 ? view.secretKeys.join('、') : '（无）'}。
          {view.secretStorageAvailable ? null : <strong> 系统密钥加密当前不可用，暂时无法保存密钥。</strong>}
        </p>
        {customNames.map((n) => (
          <ProfileEditor key={n} name={n} initial={view.settings.envProfiles?.[n] ?? { set: {}, clear: [], secretKeys: [] }} view={view} onSave={saveProfile} onDelete={() => deleteProfile(n)} />
        ))}
        <NewProfile view={view} onSave={saveProfile} />
        <CoserImport />
      </fieldset>

      <ModelLimits key={JSON.stringify([view.settings.contextWindow, view.settings.costPrices])} view={view} />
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
