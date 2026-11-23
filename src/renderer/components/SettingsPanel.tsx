import { useEffect, useMemo, useRef, useState } from 'react'
import type { CoserProfileInfo, SettingEffect, SettingsView } from '@shared/ipc'
import { GLM_ENDPOINTS, GLM_PROFILE_NAME, glmProfileTemplate, usesGlmModels, withGlmContextWindows, type GlmEndpoint } from '@shared/glmProfile'
import type { CustomModelProvider, ExecStatsView, SettingsPatch } from '@shared/types'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { RemoteSettings } from './RemoteSettings'
import { ModelProfilesSection } from './ModelProfilesSection'
import { execStatsText } from '../loadLogic'
import { SETUP_SIGNING_COMMAND, signingLabel } from '@shared/signing'
import { ITEMS, MODELS_TABS, SECTIONS, SETTINGS_PAGE_KEY, dirtyFields, dirtySections, isLongHint, matchItemIds, pageLabel, restorePage, visibleSections, type ModelsTab, type SectionId, type SettingItem } from '../settingsLayout'
import { buildPatch, connectionResultText, contextModelsToText, EFFECT_LABEL, foreignKeys, isSecretOverwriteError, formOf, mergeScoped, scopedEntries, parseContextModels, parsePrices, parseProfileText, pricesToText, profileToText, secretStatus, secretWrites, splitPastedSecrets, WATCHDOG_FIELDS, type SettingsForm } from '../settingsLogic'

function Effect({ kind }: { kind: SettingEffect | undefined }): React.JSX.Element | null {
  if (!kind) return null
  return <span className={`tag effect-${kind}`}>{EFFECT_LABEL[kind]}</span>
}

/** 说明：默认一行，较长时收起并可展开。 */
function Hint({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const long = isLongHint(text)
  return (
    <span className={`hint settings-hint${long && !open ? ' clamp' : ''}`}>
      {text}
      {long ? (
        <button type="button" className="settings-hint-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开'}
        </button>
      ) : null}
    </span>
  )
}

const metaOf = (id: string): SettingItem => ITEMS.find((i) => i.id === id) ?? { id, section: 'general', label: id, fields: [], keys: [] }

/** 设置项的输入行：标签与说明取自 settingsLayout 的清单，`extra` 补充随当前默认值变化的部分（如“留空 = 30”）。 */
function Field({ id, effect, error, extra, children }: { id: string; effect?: SettingEffect; error?: string; extra?: string; children: React.ReactNode }): React.JSX.Element {
  const m = metaOf(id)
  const hint = [m.hint, extra].filter((t): t is string => Boolean(t)).join('；')
  return (
    <label className="settings-row" data-setting-id={id}>
      <span className="settings-label">
        {m.label} <Effect kind={effect} />
      </span>
      {children}
      {hint ? <Hint text={hint} /> : null}
      {error ? <em className="field-error">{error}</em> : null}
    </label>
  )
}

/** 开关项：复选框 + 标签 + 生效标注，说明在下一行。 */
function Check({ id, effect, checked, onChange }: { id: string; effect?: SettingEffect; checked: boolean; onChange(v: boolean): void }): React.JSX.Element {
  const m = metaOf(id)
  return (
    <label className="settings-check" data-setting-id={id}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="settings-check-text">
        <span className="settings-check-label">
          {m.label} <Effect kind={effect} />
        </span>
        {m.hint ? <Hint text={m.hint} /> : null}
      </span>
    </label>
  )
}

function Note({ id }: { id: string }): React.JSX.Element {
  const m = metaOf(id)
  return (
    <p className="settings-note" data-setting-id={id}>
      <span className="settings-label">{m.label}</span> <span className="hint">{m.hint}</span>
    </p>
  )
}

function SectionBlock({ on, id, children }: { on: readonly SectionId[]; id: SectionId; children: React.ReactNode }): React.JSX.Element | null {
  if (!on.includes(id)) return null
  return (
    <section id={`settings-sec-${id}`} className="settings-section" aria-labelledby={`settings-h-${id}`}>
      <h3 id={`settings-h-${id}`}>{SECTIONS.find((x) => x.id === id)?.title}</h3>
      {children}
    </section>
  )
}

/** 表单内的一行（profile 编辑器等自带标签的场景）。 */
function Row({ label, effect, hint, error, children }: { label: string; effect?: SettingEffect; hint?: string; error?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <label className="settings-row">
      <span className="settings-label">
        {label} <Effect kind={effect} />
      </span>
      {children}
      {hint ? <Hint text={hint} /> : null}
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
  initial: CustomModelProvider
  /** 新建时预填的名称（套用模板） */
  initialName?: string
  view: SettingsView
  onSave(name: string, p: CustomModelProvider): Promise<void>
  onDelete?: () => Promise<void>
}): React.JSX.Element {
  const [newName, setNewName] = useState(initialName ?? '')
  const [text, setText] = useState(profileToText(initial))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 待写入密钥库的值（变量名 → 值）：新建时直接填，或从“密钥变量”框里粘贴的 KEY=value 自动移来；不显示、不存进设置 */
  const [values, setValues] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState<string | null>(null)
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
      // provider 已保存：再把填好的密钥值写进密钥库；失败时 provider 保留，提示在 provider 下重新填写（不显示底层错误）
      let secretFailed = false
      for (const [k, v] of secretWrites(parsed.profile.secretKeys, values)) {
        try {
          await window.flagship.setEnvSecret(k, v)
        } catch {
          secretFailed = true
        }
      }
      setValues({})
      setNotice(null)
      if (name === null) {
        setNewName('')
        setText(profileToText({ set: {}, clear: [], secretKeys: [] }))
      }
      if (secretFailed) setError('密钥未保存，请在 provider 下重新填写')
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="profile-editor">
      {name === null ? (
        <Row label="新 provider 名称" hint="小写字母开头，仅含小写字母、数字、连字符">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="例如 my-proxy" disabled={busy} />
        </Row>
      ) : (
        <div className="settings-own-head">
          <h4 className="mono">{name}</h4>
          <span className="tag tag-own" title="provider 的保存 / 删除立即写入，不经底部保存栏">独立保存</span>
        </div>
      )}
      <Row label="设置值（每行 KEY=value，只放非敏感值）">
        <textarea rows={3} value={text.set} onChange={(e) => setText({ ...text, set: e.target.value })} disabled={busy} placeholder="ANTHROPIC_BASE_URL=https://…" />
      </Row>
      <Row label="置空变量（每行一个变量名，启动时强制清空）">
        <textarea rows={2} value={text.clear} onChange={(e) => setText({ ...text, clear: e.target.value })} disabled={busy} placeholder="ANTHROPIC_API_KEY" />
      </Row>
      <Row label="密钥变量（每行一个变量名；值加密存入钥匙串，不会存进 settings.json）">
        <textarea
          rows={2}
          value={text.secrets}
          onChange={(e) => {
            // 误把 KEY=value 整行粘进来：KEY 留在框里，value 移到下面的密钥值输入框
            const r = splitPastedSecrets(e.target.value)
            if (r.moved > 0) {
              setValues((v) => ({ ...v, ...r.values }))
              setNotice('已把值移到密钥框，不会显示或存进设置')
            }
            setText({ ...text, secrets: r.text })
          }}
          disabled={busy}
          placeholder="ANTHROPIC_AUTH_TOKEN"
        />
        {secretStatus(profileForStatus, view.secretKeys).map((s) => (
          <span key={s.key} className={`tag ${s.present ? 'tag-ok' : 'tag-missing'}`}>
            {s.key}：{s.present ? '密钥库已配置' : '密钥库缺少'}
          </span>
        ))}
      </Row>
      {notice ? <div className="hint tag-ok">{notice}</div> : null}
      {'profile' in parsed
        ? parsed.profile.secretKeys
            .filter((k) => name === null || !initial.secretKeys.includes(k))
            .map((k) => (
              <div key={k} className="row secret-field">
                <span className="mono">{k}</span>
                <span className={`tag ${view.secretKeys.includes(k) ? 'tag-ok' : 'tag-missing'}`}>{view.secretKeys.includes(k) ? '已设置' : '未设置'}</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={values[k] ?? ''}
                  onChange={(e) => setValues({ ...values, [k]: e.target.value })}
                  placeholder={view.secretKeys.includes(k) ? '粘贴新值以替换（留空则不改）' : '粘贴密钥值，保存 provider 时加密存入钥匙串'}
                  disabled={busy}
                  aria-label={`${k} 的密钥值`}
                />
              </div>
            ))
        : null}
      {name !== null ? initial.secretKeys.map((k) => <SecretField key={k} secretKey={k} present={view.secretKeys.includes(k)} />) : null}
      {name !== null && initial.set.ANTHROPIC_BASE_URL ? <ConnectionTest name={name} /> : null}
      {error ? <div className="form-error">{error}</div> : null}
      <div className="row actions">
        <button type="button" className="btn primary" disabled={busy || (name === null && newName.trim() === '')} onClick={() => void save()}>
          {name === null ? '添加 provider' : '保存 provider'}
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

/** 从 coser 导入 provider（TK-189）：列出 ~/.config/coser/profiles/*.toml，密钥值只写加密密钥库。 */
function CoserImport({ showEmpty = false }: { showEmpty?: boolean }): React.JSX.Element | null {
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
  if (list.length === 0) {
    return showEmpty ? (
      <div className="settings-own coser-import">
        <h4>从 coser 导入</h4>
        <p className="hint">没有检测到 ~/.config/coser/profiles 下的配置。</p>
      </div>
    ) : null
  }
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
    <div className="settings-own coser-import" data-setting-id="coserImport">
      <div className="settings-own-head">
        <h4>从 coser 导入</h4>
        <span className="tag tag-own" title="导入立即写入，不经底部保存栏">独立保存</span>
      </div>
      <Hint text={`检测到 ~/.config/coser/profiles 下的配置。导入时非敏感项进 provider；${picked?.secretKeys.length ? picked.secretKeys.join('、') : 'TOKEN / KEY / SECRET 类变量'}的值只加密写入密钥库，不会进设置、日志或界面。`} />
      <div className="row">
        <select value={file} onChange={(e) => setFile(e.target.value)} disabled={busy}>
          {list.map((l) => (
            <option key={l.file} value={l.file}>
              {l.file}
              {l.baseUrl ? `（${l.baseUrl}）` : ''}
            </option>
          ))}
        </select>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`provider 名称（默认 ${file}）`} disabled={busy} />
        <button type="button" className="btn" disabled={busy || file === ''} onClick={() => void run(false)}>
          导入
        </button>
      </div>
      {msg ? <div className={msg.ok ? 'hint tag-ok' : 'form-error'}>{msg.text}</div> : null}
    </div>
  )
}

/**
 * 模型 context 上限与价格覆盖（D-31）：一行一个模型，保存后写 settings.json；空 = 恢复默认。
 * D-53：按 Model Provider 归属——provider 卡片里只显示 / 编辑属于它的模型（模型映射里出现的模型名），owner=null 是不属于任何 provider 的「其他模型」。
 */
function ModelLimits({ view, owner }: { view: SettingsView; owner: string | null }): React.JSX.Element {
  const providers = view.settings.modelProviders ?? {}
  const scopedCtx = scopedEntries(view.settings.contextWindow?.models, owner, providers)
  const scopedPrices = scopedEntries(view.settings.costPrices, owner, providers)
  const ctxText = contextModelsToText(scopedCtx)
  const priceText = pricesToText(scopedPrices)
  const [ctx, setCtx] = useState(ctxText)
  const [prices, setPrices] = useState(priceText)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const dirty = ctx !== ctxText || prices !== priceText
  const mismatch = (keys: string[]): string => `模型 ${keys.join('、')} ${owner ? `不在 ${owner} 的模型映射里` : '属于某个 Model Provider 的模型映射'}，请在${owner ? '对应' : '该 provider 的'}卡片里编辑`
  const save = async (): Promise<void> => {
    const c = parseContextModels(ctx)
    if ('error' in c) return setMsg({ ok: false, text: c.error })
    const p = parsePrices(prices, scopedPrices)
    if ('error' in p) return setMsg({ ok: false, text: p.error })
    const bad = [...foreignKeys(c.models, owner, providers), ...foreignKeys(p.prices, owner, providers)]
    if (bad.length > 0) return setMsg({ ok: false, text: mismatch([...new Set(bad)]) })
    setBusy(true)
    setMsg(null)
    try {
      const rest = { ...view.settings.contextWindow }
      delete rest.models
      const models = mergeScoped(view.settings.contextWindow?.models, c.models, owner, providers)
      const next = models ? { ...rest, models } : rest
      await window.flagship.updateSettings({ contextWindow: Object.keys(next).length > 0 ? next : null, costPrices: mergeScoped(view.settings.costPrices, p.prices, owner, providers) ?? null })
      setMsg({ ok: true, text: '已保存' })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="settings-own" data-setting-id={owner === null ? 'modelLimits' : undefined} data-testid={owner === null ? 'model-limits-others' : `model-limits-${owner}`}>
      <div className="settings-own-head">
        <h4>{owner === null ? '其他模型的 context 上限与价格' : 'context 上限与价格'}</h4> <Effect kind={view.effects.contextWindow} /> <Effect kind={view.effects.costPrices} />
        <span className="tag tag-own" title="本块有自己的保存按钮，不经底部保存栏">独立保存</span>
      </div>
      {owner === null ? <p className="hint">不属于任何 Model Provider 的模型（如官方模型）；各 provider 的模型在它自己的卡片里。</p> : null}
      <Row label="context 上限" hint="每行 模型前缀 = token 数，可写 200k / 1m；会话启动时注入，用于自动压缩与占用显示">
        <textarea className="mono" rows={3} value={ctx} onChange={(e) => setCtx(e.target.value)} placeholder="glm-4.7 = 200k" />
      </Row>
      <Row label="价格覆盖" hint="每行 模型 = 输入 输出 [缓存写 缓存读] [USD|CNY]，每百万 token；覆盖内置价目表">
        <textarea className="mono" rows={3} value={prices} onChange={(e) => setPrices(e.target.value)} placeholder="glm-5.3 = 8 28 0 2 CNY" />
      </Row>
      <div className="row actions">
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
          保存
        </button>
        {msg ? <span className={msg.ok ? 'hint' : 'form-error'}>{msg.text}</span> : null}
      </div>
    </div>
  )
}

/** 模型页「Model Provider」标签（D-53）：顶部三个入口 + 每个 provider 一张卡片（配置 / 密钥 / 测试连接 / 该 provider 模型的 context 与价格）+ 其他模型。 */
function ProviderTab({ view, eff, onSave, onDelete }: { view: SettingsView; eff(k: string): SettingEffect | undefined; onSave(name: string, p: CustomModelProvider): Promise<void>; onDelete(name: string): Promise<void> }): React.JSX.Element {
  const [creating, setCreating] = useState<{ key: number; name: string; profile: CustomModelProvider } | null>(null)
  const [coser, setCoser] = useState(false)
  const providers = view.settings.modelProviders ?? {}
  const customNames = Object.keys(providers).sort()
  const blankProvider: CustomModelProvider = { set: {}, clear: [], secretKeys: [] }
  const openNew = (name: string, profile: CustomModelProvider): void => setCreating((c) => ({ key: (c?.key ?? 0) + 1, name, profile }))
  const applyGlmTemplate = (endpoint: GlmEndpoint): void => {
    const base = endpoint === 'cn' ? GLM_PROFILE_NAME : `${GLM_PROFILE_NAME}-intl`
    openNew(Object.hasOwn(providers, base) ? '' : base, glmProfileTemplate(endpoint))
  }
  return (
    <>
      <div className="row provider-toolbar" data-setting-id="modelProviders">
        <button type="button" className="btn primary" onClick={() => openNew('', blankProvider)} data-testid="provider-new">
          新增 provider
        </button>
        {(Object.keys(GLM_ENDPOINTS) as GlmEndpoint[]).map((ep) => (
          <button key={ep} type="button" className="btn" onClick={() => applyGlmTemplate(ep)}>
            套用 GLM 模板 · {GLM_ENDPOINTS[ep].label}
          </button>
        ))}
        <button type="button" className="btn" aria-pressed={coser} onClick={() => setCoser(!coser)}>
          从 coser 导入
        </button>
        <Effect kind={eff('modelProviders')} />
      </div>
      <p className="hint">内置：{view.builtinProfiles.join('、')}（不可修改）。自定义 provider 可在新增 / 修改 worker 与 Model Profile 槽位里选用。</p>
      <div className="settings-own" data-setting-id="secrets">
        <div className="settings-own-head">
          <h4>密钥状态</h4>
        </div>
        <Hint text="token 类变量不要写进设置：把变量名列在 provider 的“密钥变量”里，在对应 provider 卡片下粘贴值即可——值经系统钥匙串（safeStorage）加密保存，界面不回显。" />
        <p className="hint">已配置的键：{view.secretKeys.length > 0 ? view.secretKeys.join('、') : '（无）'}</p>
        {view.secretStorageAvailable ? null : <p className="field-error">系统密钥加密当前不可用，暂时无法保存密钥。</p>}
      </div>
      {coser ? <CoserImport showEmpty /> : null}
      {creating ? (
        <div className="settings-own provider-card" data-testid="provider-new-card">
          <div className="settings-own-head">
            <h4>新增 provider</h4>
            <span className="tag tag-own" title="provider 的保存 / 删除立即写入，不经底部保存栏">独立保存</span>
            <button type="button" className="btn" onClick={() => setCreating(null)}>
              收起
            </button>
          </div>
          {creating.name !== '' || creating.profile.secretKeys.length > 0 ? <Hint text="模板已预填端点、模型映射和密钥变量名；保存后在卡片里粘贴密钥即加密存入系统钥匙串。保存时顺带预填 glm 型号的 context 上限（智谱定价页：glm-4.7 为 200k，glm-5.3 系列为 1M；可在 provider 卡片里改）。" /> : null}
          <ProfileEditor key={creating.key} name={null} initial={creating.profile} initialName={creating.name} view={view} onSave={onSave} />
        </div>
      ) : null}
      {customNames.map((n) => (
        <div key={n} className="settings-own provider-card" data-testid={`provider-card-${n}`}>
          <ProfileEditor name={n} initial={providers[n]} view={view} onSave={onSave} onDelete={() => onDelete(n)} />
          <ModelLimits key={`${n}:${JSON.stringify([view.settings.contextWindow, view.settings.costPrices, providerSig(providers)])}`} view={view} owner={n} />
        </div>
      ))}
      <ModelLimits key={`others:${JSON.stringify([view.settings.contextWindow, view.settings.costPrices, providerSig(providers)])}`} view={view} owner={null} />
    </>
  )
}

/** 影响限额归属的部分（provider 名 + 模型映射），用来在变化时重置各卡片里的编辑框。 */
const providerSig = (providers: Readonly<Record<string, CustomModelProvider>>): string[] => Object.keys(providers).sort().map((n) => `${n}:${Object.keys(providers[n].set).filter((k) => k.endsWith('MODEL')).map((k) => providers[n].set[k]).join(',')}`)

export function SettingsPanel(): React.JSX.Element {
  const view = useStore((s) => s.settings)
  const close = useStore((s) => s.closeSettings)
  const currentSlug = useStore((s) => s.currentSlug)
  const openProjectSettings = useStore((s) => s.openProjectSettings)
  const [form, setForm] = useState<SettingsForm | null>(null)
  const [formFor, setFormFor] = useState<SettingsView | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({})
  const [saved, setSaved] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const restored = useMemo(() => restorePage(() => window.sessionStorage.getItem(SETTINGS_PAGE_KEY)), [])
  const [active, setActive] = useState<SectionId>(restored.section)
  const [tab, setTab] = useState<ModelsTab>(restored.tab)
  const flashRef = useRef<string | null>(null)
  const [thresholdsOpen, setThresholdsOpen] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  // 视图到达（或被别处更新）且本地没有未保存修改时，用它重置表单。
  if (view && formFor !== view && (form === null || formFor === null || JSON.stringify(formOf(formFor)) === JSON.stringify(form))) {
    setForm(formOf(view))
    setFormFor(view)
  }
  const dirty = view !== null && form !== null && JSON.stringify(formOf(view)) !== JSON.stringify(form)
  const blockingProps = useRestartBlocker('app-settings', dirty || saving)
  const matched = useMemo(() => matchItemIds(query), [query])
  const matchedSections = useMemo(() => visibleSections(matched), [matched])
  const searching = query.trim() !== ''
  // 分页（D-53）：一次只渲染当前分区；搜索时显示跨页的结果列表
  const sections: SectionId[] = searching ? [] : [active]

  // 当前页记在本窗口（sessionStorage 不可用时静默忽略，下次回到第一页）
  useEffect(() => {
    try {
      window.sessionStorage.setItem(SETTINGS_PAGE_KEY, `${active}:${tab}`)
    } catch {
      /* 存储不可用：不记住 */
    }
  }, [active, tab])
  // 换页回到顶部
  useEffect(() => {
    contentRef.current?.scrollTo?.({ top: 0 })
  }, [active, tab])
  // 从搜索结果跳转后：滚到并高亮对应设置项
  useEffect(() => {
    const id = flashRef.current
    if (id === null || searching) return
    flashRef.current = null
    const el = contentRef.current?.querySelector<HTMLElement>(`[data-setting-id="${id}"]`)
    if (!el) return
    el.scrollIntoView?.({ block: 'center' })
    el.classList.add('settings-flash')
    window.setTimeout(() => el.classList.remove('settings-flash'), 1800)
  }, [searching, active, tab])

  // ⌘F：设置页打开期间聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'f') return
      e.preventDefault()
      e.stopPropagation()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const goSection = (id: SectionId): void => {
    setActive(id)
    setQuery('')
  }
  const jumpTo = (it: SettingItem): void => {
    setActive(it.section)
    if (it.tab) setTab(it.tab)
    if (it.group === 'thresholds') setThresholdsOpen(true)
    setQuery('')
    flashRef.current = it.id
  }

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
  const show = (id: string): boolean => !searching || matched.has(id)
  const dirtyList = dirtyFields(formOf(view), form)
  const dirtyCount = dirtyList.length
  const dirtyPages = dirtySections(dirtyList)

  const submit = async (): Promise<void> => {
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
  const discard = (): void => {
    setForm(formOf(view))
    setErrors({})
    setError(null)
    setSaved(null)
  }

  const saveProfile = async (name: string, p: CustomModelProvider): Promise<void> => {
    // 用到 glm 型号时顺带预填它们的 context 上限（只补缺失的前缀）
    const windows = usesGlmModels(p.set) ? withGlmContextWindows(view.settings.contextWindow) : undefined
    await window.flagship.updateSettings({ modelProviders: { ...view.settings.modelProviders, [name]: p }, ...(windows ? { contextWindow: windows } : {}) })
  }
  const deleteProfile = async (name: string): Promise<void> => {
    const rest = { ...view.settings.modelProviders }
    delete rest[name]
    await window.flagship.updateSettings({ modelProviders: Object.keys(rest).length > 0 ? rest : null })
  }

  const thresholdIds = ITEMS.filter((i) => i.group === 'thresholds' && show(i.id))
  const blank = (v: string | number): string => `留空 = ${v}`

  return (
    <div className="new-project settings-panel" {...blockingProps}>
      <header className="settings-head">
        <h2>设置</h2>
        <input
          ref={searchRef}
          className="settings-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query !== '') {
              e.preventDefault()
              e.stopPropagation()
              setQuery('')
            }
          }}
          placeholder="搜索设置项（名称、说明、键名）  ⌘F"
          aria-label="搜索设置项"
        />
        <button type="button" className="btn" onClick={close} disabled={saving}>
          返回
        </button>
      </header>

      <div className="settings-body">
        <nav className="settings-nav" aria-label="设置分区">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`settings-nav-item${active === s.id && !searching ? ' active' : ''}${searching && matchedSections.includes(s.id) ? ' matched' : ''}`}
              aria-current={active === s.id && !searching ? 'page' : undefined}
              onClick={() => goSection(s.id)}
            >
              {s.title}
              {dirtyPages.has(s.id) ? <span className="settings-nav-dot" role="img" aria-label="有未保存的修改" title="有未保存的修改" /> : null}
            </button>
          ))}
        </nav>

        <div className="settings-content" ref={contentRef}>
          {searching ? (
            matchedSections.length === 0 ? (
              <p className="empty-hint settings-empty">
                没有匹配“{query.trim()}”的设置项。
                <button type="button" className="btn" onClick={() => setQuery('')}>
                  清除搜索
                </button>
              </p>
            ) : (
              <ul className="settings-results" aria-label="搜索结果">
                {ITEMS.filter((i) => matched.has(i.id) && i.group !== 'thresholds').map((it) => (
                  <li key={it.id}>
                    <button type="button" className="settings-result" onClick={() => jumpTo(it)} data-testid="settings-result">
                      <span className="settings-result-label">{it.label}</span>
                      <span className="tag">{pageLabel(it)}</span>
                      {it.hint ? <span className="hint settings-result-hint">{it.hint}</span> : null}
                    </button>
                  </li>
                ))}
                {ITEMS.some((i) => matched.has(i.id) && i.group === 'thresholds') ? (
                  <li>
                    <button type="button" className="settings-result" onClick={() => jumpTo(ITEMS.find((i) => matched.has(i.id) && i.group === 'thresholds') as SettingItem)} data-testid="settings-result">
                      <span className="settings-result-label">巡检阈值（{ITEMS.filter((i) => matched.has(i.id) && i.group === 'thresholds').length} 项）</span>
                      <span className="tag">任务与巡检</span>
                    </button>
                  </li>
                ) : null}
              </ul>
            )
          ) : null}

          <SectionBlock on={sections} id="general">
            {show('notifications') ? <Check id="notifications" effect={eff('notifications')} checked={form.notifications} onChange={(v) => patchForm({ notifications: v })} /> : null}
            {show('preventIdleSleep') ? <Check id="preventIdleSleep" effect={eff('preventIdleSleep')} checked={form.preventIdleSleep} onChange={(v) => patchForm({ preventIdleSleep: v })} /> : null}
            {show('sleepGuardNotBeforeHours') ? (
              <Field id="sleepGuardNotBeforeHours" effect={eff('sleepGuardNotBeforeHours')} error={errors['sleepGuardNotBeforeHours']} extra={blank(2)}>
                <input value={form.sleepGuardNotBeforeHours} onChange={(e) => patchForm({ sleepGuardNotBeforeHours: e.target.value })} inputMode="decimal" placeholder="2" />
              </Field>
            ) : null}
            {show('theme') ? <Note id="theme" /> : null}
          </SectionBlock>

          <SectionBlock on={sections} id="models">
            <div className="settings-tabs" role="tablist" aria-label="模型页">
              {MODELS_TABS.map((t) => (
                <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`settings-tab${tab === t.id ? ' active' : ''}`} onClick={() => setTab(t.id)} data-testid={`models-tab-${t.id}`}>
                  {t.title}
                </button>
              ))}
            </div>
            {tab === 'provider' ? (
              <ProviderTab view={view} eff={eff} onSave={saveProfile} onDelete={deleteProfile} />
            ) : (
              <>
                <Field id="defaultModel" effect={eff('defaultModel')} error={errors['defaultModel']} extra={blank(d.defaultModel)}>
                  <input value={form.defaultModel} onChange={(e) => patchForm({ defaultModel: e.target.value })} placeholder={d.defaultModel} />
                </Field>
                <div data-setting-id="modelProfiles">
                  <ModelProfilesSection view={view} />
                </div>
              </>
            )}
          </SectionBlock>

          <SectionBlock on={sections} id="sessions">
            {show('autoRestartStaleSessions') ? <Check id="autoRestartStaleSessions" effect={eff('autoRestartStaleSessions')} checked={form.autoRestartStaleSessions} onChange={(v) => patchForm({ autoRestartStaleSessions: v })} /> : null}
            {show('backgroundStatusLine') ? <Check id="backgroundStatusLine" effect={eff('backgroundStatusLine')} checked={form.backgroundStatusLine} onChange={(v) => patchForm({ backgroundStatusLine: v })} /> : null}
            {show('disabledPlugins') ? (
              <Field id="disabledPlugins" effect={eff('disabledSessionPlugins')} error={errors['disabledPlugins']}>
                <textarea rows={3} value={form.disabledPlugins} onChange={(e) => patchForm({ disabledPlugins: e.target.value })} placeholder="cc-plugin-you-should-know@builtin" />
              </Field>
            ) : null}
            {show('claudePath') ? (
              <Field id="claudePath" effect={eff('claudePath')}>
                <input value={form.claudePath} onChange={(e) => patchForm({ claudePath: e.target.value })} placeholder="/usr/local/bin/claude" />
              </Field>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="tasks">
            {show('taskReviewIntervalMin') ? (
              <Field id="taskReviewIntervalMin" effect={eff('taskReviewIntervalMin')} error={errors['taskReviewIntervalMin']} extra={blank(d.taskReviewIntervalMin)}>
                <input value={form.taskReviewIntervalMin} onChange={(e) => patchForm({ taskReviewIntervalMin: e.target.value })} inputMode="numeric" placeholder={String(d.taskReviewIntervalMin)} />
              </Field>
            ) : null}
            {show('watchdogEnabled') ? <Check id="watchdogEnabled" effect={eff('watchdog')} checked={form.watchdogEnabled} onChange={(v) => patchForm({ watchdogEnabled: v })} /> : null}
            {thresholdIds.length > 0 ? (
              <details className="settings-thresholds" open={thresholdsOpen} onToggle={(e) => setThresholdsOpen(e.currentTarget.open)}>
                <summary>
                  阈值 <span className="hint">（{thresholdIds.length} 项，留空 = 默认值）</span>
                </summary>
                {WATCHDOG_FIELDS.filter((w) => show(`watchdog.${w.key}`)).map((w) => (
                  <Field key={w.key} id={`watchdog.${w.key}`} effect={eff('watchdog')} error={errors[`watchdog.${w.key}`]} extra={blank(d.watchdog[w.key])}>
                    <input
                      value={form.watchdog[w.key] ?? ''}
                      onChange={(e) => patchForm({ watchdog: { ...form.watchdog, [w.key]: e.target.value } })}
                      inputMode="decimal"
                      placeholder={String(d.watchdog[w.key])}
                      disabled={!form.watchdogEnabled}
                    />
                  </Field>
                ))}
              </details>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="release">
            {show('autoUpdate') ? <Check id="autoUpdate" effect={eff('autoUpdate')} checked={form.autoUpdate} onChange={(v) => patchForm({ autoUpdate: v })} /> : null}
            {show('hotUpdate') ? <Check id="hotUpdate" effect={eff('hotUpdate')} checked={form.hotUpdate} onChange={(v) => patchForm({ hotUpdate: v })} /> : null}
            {show('signing') ? <SigningStatus /> : null}
            {show('selfProject') ? (
              <Field id="selfProject" effect={eff('selfProject')} extra={blank(d.selfProject)}>
                <input value={form.selfProject} onChange={(e) => patchForm({ selfProject: e.target.value })} placeholder={d.selfProject} />
              </Field>
            ) : null}
            {show('releaseBranch') ? (
              <Field id="releaseBranch">
                <div className="row">
                  <input value={form.releaseBranch === '' ? d.releaseBranch : form.releaseBranch} readOnly aria-readonly="true" />
                  {currentSlug !== null ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        close()
                        openProjectSettings()
                      }}
                    >
                      去项目设置
                    </button>
                  ) : null}
                </div>
              </Field>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="appearance">
            {show('fontSize') ? (
              <Field id="fontSize" effect={eff('terminal')} error={errors['fontSize']} extra={`${blank(d.terminal.fontSize)}，范围 ${view.limits.terminal.fontSize.min}-${view.limits.terminal.fontSize.max}`}>
                <input value={form.fontSize} onChange={(e) => patchForm({ fontSize: e.target.value })} inputMode="decimal" placeholder={String(d.terminal.fontSize)} />
              </Field>
            ) : null}
            {show('lineHeight') ? (
              <Field id="lineHeight" effect={eff('terminal')} error={errors['lineHeight']} extra={`${blank(d.terminal.lineHeight)}，范围 ${view.limits.terminal.lineHeight.min}-${view.limits.terminal.lineHeight.max}`}>
                <input value={form.lineHeight} onChange={(e) => patchForm({ lineHeight: e.target.value })} inputMode="decimal" placeholder={String(d.terminal.lineHeight)} />
              </Field>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="remote">
            {show('remote') ? <RemoteSettings /> : null}
          </SectionBlock>

          <SectionBlock on={sections} id="advanced">
            {show('mcpPort') ? (
              <Field id="mcpPort" effect={eff('mcpPort')} error={errors['mcpPort']} extra={blank(d.mcpPort)}>
                <input value={form.mcpPort} onChange={(e) => patchForm({ mcpPort: e.target.value })} inputMode="numeric" placeholder={String(d.mcpPort)} />
              </Field>
            ) : null}
            {show('gitAutoFetchMin') ? (
              <Field id="gitAutoFetchMin" effect={eff('gitAutoFetchMin')} error={errors['gitAutoFetchMin']} extra={blank(d.gitAutoFetchMin)}>
                <input value={form.gitAutoFetchMin} onChange={(e) => patchForm({ gitAutoFetchMin: e.target.value })} inputMode="numeric" placeholder={String(d.gitAutoFetchMin)} />
              </Field>
            ) : null}
            {show('execStats') ? <ExecStats /> : null}
          </SectionBlock>
        </div>
      </div>

      <div className={`settings-savebar${dirtyCount > 0 ? ' dirty' : ''}`} role="region" aria-label="保存设置">
        <span className="settings-savebar-state" aria-live="polite">
          {error ? (
            <span className="field-error" role="alert">
              {error}
            </span>
          ) : dirtyCount > 0 ? (
            <>
              <strong>{dirtyCount}</strong> 项未保存
            </>
          ) : (
            (saved ?? '没有未保存的修改')
          )}
        </span>
        <button type="button" className="btn" onClick={discard} disabled={saving || dirtyCount === 0}>
          放弃
        </button>
        <button type="button" className="btn primary" onClick={() => void submit()} disabled={saving || dirtyCount === 0}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
  )
}

/** 当前 app 的代码签名状态（TK-220）：证书名 / ad-hoc；ad-hoc 时附设置证书的办法。 */
function SigningStatus(): React.JSX.Element {
  const signing = useStore((s) => s.signing)
  const meta = metaOf('signing')
  return (
    <div className="settings-row" data-testid="signing-status" data-setting-id="signing">
      <span className="settings-label">{meta.label}</span>
      <Hint text={meta.hint ?? ''} />
      <div className="hint">{signing ? signingLabel(signing) : '读取中…'}</div>
      {signing && (signing.kind === 'adhoc' || signing.kind === 'unsigned') ? <div className="hint">在终端运行 <code className="mono">{SETUP_SIGNING_COMMAND}</code> 创建证书，之后的版本会用固定证书签名。</div> : null}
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
    <div className="exec-stats settings-row" data-setting-id="execStats">
      <span className="settings-label">{metaOf('execStats').label}</span>
      <Hint text={metaOf('execStats').hint ?? ''} />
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
