import { useEffect, useState } from 'react'
import type { CoserProfileInfo, SettingEffect, SettingsView } from '@shared/ipc'
import { GLM_ENDPOINTS, GLM_PROFILE_NAME, glmProfileTemplate, type GlmEndpoint } from '@shared/glmProfile'
import { DEFAULT_MODEL_PROVIDER } from '@shared/modelProfiles'
import type { CustomModelProvider } from '@shared/types'
import { errMsg } from '../newProjectLogic'
import { connectionResultText, contextModelsToText, foreignKeys, isSecretOverwriteError, mergeScoped, parseContextModels, parsePrices, pricesToText, providerModels, scopedEntries, secretWrites } from '../settingsLogic'
import { addChips, draftOf, HEALTH_LABEL, newRow, profilesUsingProvider, providerHealth, providerOfDraft, rowsOfText, rowsToText, splitSecretPaste, usageText, type KvRow, type ProviderDraft } from '../providerForm'
import { CardState, Effect, Hint, Row } from './settingsParts'

/**
 * 模型页「Model Provider」标签（TK-327 重排）：先列已有 provider（每个一张卡片：标题行状态 / 引用方 / 操作，正文摘要与密钥），
 * 「＋ 新增 provider」等入口在列表末尾，点了才展开表单；编辑表单是结构化输入（键值表格、置空变量标签、密钥逐行）。
 * provider 与密钥的保存都在卡片内完成，立即写入，不经底部保存栏。
 */

const BLANK: CustomModelProvider = { set: {}, clear: [], secretKeys: [] }

/** 一个密钥变量：变量名、状态、粘贴框、保存。值只进密钥库，界面不回显。 */
function SecretRow({ name, present, disabled }: { name: string; present: boolean; disabled?: boolean }): React.JSX.Element {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const save = async (): Promise<void> => {
    setBusy(true)
    setMsg(null)
    try {
      await window.flagship.setEnvSecret(name, value)
      setValue('')
      setMsg({ ok: true, text: '已加密保存' })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="secret-row" data-testid={`secret-row-${name}`}>
      <span className="mono">{name}</span>
      <span className={`tag ${present ? 'tag-ok' : 'tag-missing'}`}>{present ? '已设置' : '未设置'}</span>
      <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={present ? '粘贴新值以替换' : '粘贴密钥'} disabled={busy || disabled} aria-label={`${name} 的密钥值`} />
      <button type="button" className="btn" disabled={busy || disabled || value.trim() === ''} onClick={() => void save()}>
        保存密钥
      </button>
      {msg ? <span className={msg.ok ? 'hint' : 'field-error'}>{msg.text}</span> : null}
    </div>
  )
}

/** 设置值：键值表格（每行 key / value，可增删），可切换成「以文本编辑」（每行 KEY=value）。 */
function KvTable({ rows, onChange, disabled }: { rows: KvRow[]; onChange(rows: KvRow[]): void; disabled: boolean }): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const patch = (id: number, p: Partial<KvRow>): void => onChange(rows.map((r) => (r.id === id ? { ...r, ...p } : r)))
  if (text !== null) {
    return (
      <div className="kv-text">
        <textarea className="mono" rows={Math.max(4, text.split('\n').length + 1)} value={text} onChange={(e) => setText(e.target.value)} disabled={disabled} placeholder="ANTHROPIC_BASE_URL=https://…" aria-label="设置值（文本）" />
        {error ? <em className="field-error">{error}</em> : null}
        <div className="row-inline">
          <button
            type="button"
            className="btn small"
            onClick={() => {
              const r = rowsOfText(text)
              if ('error' in r) return setError(r.error)
              onChange(r.rows)
              setText(null)
              setError(null)
            }}
          >
            改回表格
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="kv-table-wrap">
      <table className="kv-table" data-testid="kv-table">
        <thead>
          <tr>
            <th>变量名</th>
            <th>值</th>
            <th aria-label="操作" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>
                <input className="mono" value={r.key} onChange={(e) => patch(r.id, { key: e.target.value })} placeholder="ANTHROPIC_BASE_URL" disabled={disabled} aria-label="变量名" />
              </td>
              <td>
                <input className="mono" value={r.value} onChange={(e) => patch(r.id, { value: e.target.value })} placeholder="值（非敏感）" disabled={disabled} aria-label={`${r.key || '变量'} 的值`} />
              </td>
              <td>
                <button type="button" className="btn-icon" title="删除这一行" aria-label="删除这一行" onClick={() => onChange(rows.filter((x) => x.id !== r.id))} disabled={disabled}>
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row-inline">
        <button type="button" className="btn small" onClick={() => onChange([...rows, newRow()])} disabled={disabled}>
          ＋ 添加一行
        </button>
        <button type="button" className="btn small" onClick={() => setText(rowsToText(rows))} disabled={disabled}>
          以文本编辑
        </button>
      </div>
    </div>
  )
}

/** 置空变量：标签输入（回车 / 逗号添加，× 删除）。 */
function ChipInput({ values, onChange, disabled, placeholder }: { values: string[]; onChange(v: string[]): void; disabled: boolean; placeholder: string }): React.JSX.Element {
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const commit = (): void => {
    if (input.trim() === '') return
    const r = addChips(values, input)
    onChange(r.list)
    setInput('')
    setError(r.invalid.length > 0 ? `${r.invalid.length} 个不合法的变量名没有加入（字母、数字、下划线，不以数字开头）` : null)
  }
  return (
    <div className="chip-input" data-testid="chip-input">
      {values.map((v) => (
        <span key={v} className="chip mono">
          {v}
          <button type="button" aria-label={`移除 ${v}`} onClick={() => onChange(values.filter((x) => x !== v))} disabled={disabled}>
            ×
          </button>
        </span>
      ))}
      <input
        className="mono"
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault()
            commit()
          } else if (e.key === 'Backspace' && input === '' && values.length > 0) onChange(values.slice(0, -1))
        }}
        onBlur={commit}
        placeholder={values.length === 0 ? placeholder : '继续添加…'}
        disabled={disabled}
        aria-label="添加置空变量"
      />
      {error ? <em className="field-error">{error}</em> : null}
    </div>
  )
}

/** 编辑表单里的密钥变量：逐行（变量名 / 状态 / 粘贴框 / 移除），末尾可添加新变量名。值在保存 provider 时写入密钥库。 */
function SecretEditor({ names, values, secretKeys, onNames, onValues, disabled }: { names: string[]; values: Record<string, string>; secretKeys: readonly string[]; onNames(n: string[]): void; onValues(v: Record<string, string>): void; disabled: boolean }): React.JSX.Element {
  const [input, setInput] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const add = (raw: string): void => {
    // 误把 KEY=value 粘进变量名框：名字留下，值移到密钥框（不显示）
    const pasted = splitSecretPaste(raw)
    const name = (pasted?.name ?? raw).trim()
    if (name === '') return
    if (pasted) {
      onValues({ ...values, [pasted.name]: pasted.value })
      setNotice('已把值移到密钥框，不会显示或存进设置')
    }
    if (!names.includes(name)) onNames([...names, name])
    setInput('')
  }
  return (
    <div className="secret-editor">
      {names.map((k) => {
        const present = secretKeys.includes(k)
        return (
          <div key={k} className="secret-row" data-testid={`secret-edit-${k}`}>
            <span className="mono">{k}</span>
            <span className={`tag ${present ? 'tag-ok' : 'tag-missing'}`}>{present ? '已设置' : '未设置'}</span>
            <input
              type="password"
              autoComplete="off"
              value={values[k] ?? ''}
              onChange={(e) => onValues({ ...values, [k]: e.target.value })}
              placeholder={present ? '粘贴新值以替换（留空不改）' : '粘贴密钥，保存 provider 时加密存入钥匙串'}
              disabled={disabled}
              aria-label={`${k} 的密钥值`}
            />
            <button type="button" className="btn-icon" title="不再作为密钥变量" aria-label={`移除 ${k}`} onClick={() => onNames(names.filter((x) => x !== k))} disabled={disabled}>
              ×
            </button>
          </div>
        )
      })}
      <div className="row-inline">
        <input
          className="mono"
          value={input}
          onChange={(e) => {
            const pasted = splitSecretPaste(e.target.value)
            if (pasted) add(e.target.value)
            else setInput(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              add(input)
            }
          }}
          placeholder="添加密钥变量名，如 ANTHROPIC_AUTH_TOKEN"
          disabled={disabled}
          aria-label="添加密钥变量"
        />
        <button type="button" className="btn small" onClick={() => add(input)} disabled={disabled || input.trim() === ''}>
          添加
        </button>
      </div>
      {notice ? <div className="hint tag-ok">{notice}</div> : null}
    </div>
  )
}

/** provider 编辑表单（新建 / 编辑共用）。 */
function ProviderEditor({ name, initial, initialName, view, onSave, onDone }: { name: string | null; initial: CustomModelProvider; initialName?: string; view: SettingsView; onSave(name: string, p: CustomModelProvider): Promise<void>; onDone(): void }): React.JSX.Element {
  const [newName, setNewName] = useState(initialName ?? '')
  const [draft, setDraft] = useState<ProviderDraft>(() => draftOf(initial))
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const parsed = providerOfDraft(draft)
  const dirty = name === null || !('profile' in parsed) || JSON.stringify(parsed.profile) !== JSON.stringify(initial) || Object.values(values).some((v) => v.trim() !== '')

  const save = async (): Promise<void> => {
    if (!('profile' in parsed)) return setError(parsed.error)
    setBusy(true)
    setError(null)
    try {
      await onSave(name ?? newName.trim(), parsed.profile)
      // provider 已保存：再把填好的密钥值写进密钥库；失败时 provider 保留，提示在卡片里重新填写（不显示底层错误）
      let secretFailed = false
      for (const [k, v] of secretWrites(parsed.profile.secretKeys, values)) {
        try {
          await window.flagship.setEnvSecret(k, v)
        } catch {
          secretFailed = true
        }
      }
      setValues({})
      if (secretFailed) setError('provider 已保存，但密钥未保存，请在卡片里重新粘贴')
      else onDone()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="provider-editor" data-testid={name === null ? 'provider-editor-new' : `provider-editor-${name}`}>
      {name === null ? (
        <Row label="名称" hint="小写字母开头，仅含小写字母、数字、连字符">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="例如 my-proxy" disabled={busy} aria-label="新 provider 名称" />
        </Row>
      ) : null}
      <div className="settings-row">
        <span className="settings-label">设置值（启动会话时注入的环境变量，只放非敏感值）</span>
        <KvTable rows={draft.rows} onChange={(rows) => setDraft({ ...draft, rows })} disabled={busy} />
      </div>
      <div className="settings-row">
        <span className="settings-label">置空变量（启动时强制清空，避免继承本机同名变量）</span>
        <ChipInput values={draft.clear} onChange={(clear) => setDraft({ ...draft, clear })} disabled={busy} placeholder="输入变量名后回车，如 ANTHROPIC_API_KEY" />
      </div>
      <div className="settings-row">
        <span className="settings-label">密钥变量（值加密存入系统钥匙串，不进 settings.json，界面不回显）</span>
        <SecretEditor names={draft.secrets} values={values} secretKeys={view.secretKeys} onNames={(secrets) => setDraft({ ...draft, secrets })} onValues={setValues} disabled={busy} />
      </div>
      {error ? <div className="form-error">{error}</div> : null}
      <div className="card-actions">
        <CardState dirty={dirty} />
        <button type="button" className="btn" onClick={onDone} disabled={busy}>
          取消
        </button>
        <button type="button" className="btn primary" disabled={busy || (name === null && newName.trim() === '')} onClick={() => void save()}>
          {busy ? '保存中…' : name === null ? '添加 provider' : '保存 provider'}
        </button>
      </div>
    </div>
  )
}

/** 卡片正文（非编辑态）：端点、模型映射、其余设置，以及每个密钥一行（只出现在这里）。 */
function ProviderSummary({ p, view }: { p: CustomModelProvider; view: SettingsView }): React.JSX.Element {
  const models = providerModels(p)
  const others = Object.keys(p.set).filter((k) => k !== 'ANTHROPIC_BASE_URL' && !k.endsWith('_MODEL'))
  return (
    <div className="provider-summary">
      <dl className="provider-facts">
        <dt>端点</dt>
        <dd className="mono">{p.set.ANTHROPIC_BASE_URL || '（未设置，走官方端点）'}</dd>
        <dt>模型映射</dt>
        <dd className="mono">{models.length > 0 ? models.join('、') : '（无）'}</dd>
        <dt>其他</dt>
        <dd>
          {others.length > 0 ? <span className="mono">{others.join('、')}</span> : '无'}
          {p.clear.length > 0 ? <span className="hint">；置空 {p.clear.length} 个变量</span> : null}
        </dd>
      </dl>
      {p.secretKeys.length > 0 ? (
        <div className="provider-secrets">
          {p.secretKeys.map((k) => (
            <SecretRow key={k} name={k} present={view.secretKeys.includes(k)} disabled={!view.secretStorageAvailable} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 默认 Model Provider 标记与「设为默认」按钮（TK-332）：Profile 槽位选「默认 provider」时用它；切换默认后，依赖它的会话在当前任务完成后自动重启。 */
function DefaultProviderControls({ name, view, disabled, onError }: { name: string; view: SettingsView; disabled?: boolean; onError(msg: string | null): void }): React.JSX.Element {
  const isDefault = (view.settings.defaultModelProvider ?? DEFAULT_MODEL_PROVIDER) === name
  const [busy, setBusy] = useState(false)
  if (isDefault) {
    return (
      <span className="tag default-badge" data-testid="default-provider-badge">
        默认
      </span>
    )
  }
  return (
    <button
      type="button"
      className="btn small"
      disabled={busy || disabled}
      data-testid="provider-set-default"
      onClick={() => {
        setBusy(true)
        onError(null)
        window.flagship
          .updateSettings({ defaultModelProvider: name })
          .catch((e: unknown) => onError(errMsg(e)))
          .finally(() => setBusy(false))
      }}
    >
      设为默认
    </button>
  )
}

/** 已有的自定义 provider：标题行（名称 / 状态 / 引用方 / 操作）+ 正文（摘要或编辑表单）+ 该 provider 模型的 context 与价格。 */
function ProviderCard({ name, p, view, onSave, onDelete }: { name: string; p: CustomModelProvider; view: SettingsView; onSave(name: string, p: CustomModelProvider): Promise<void>; onDelete(): Promise<void> }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [test, setTest] = useState<{ busy: boolean; ok?: boolean; text?: string }>({ busy: false })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const sessions = view.profileUsage[name] ?? []
  const profiles = profilesUsingProvider(view.settings.modelProfiles, name, view.settings.defaultModelProvider ?? DEFAULT_MODEL_PROVIDER)
  const health = providerHealth(p, view.secretKeys, test.ok)
  const isDefault = (view.settings.defaultModelProvider ?? DEFAULT_MODEL_PROVIDER) === name
  const runTest = async (): Promise<void> => {
    setTest({ busy: true })
    try {
      const r = await window.flagship.testProfileConnection(name)
      setTest({ busy: false, ok: r.ok, text: connectionResultText(r) })
    } catch (e) {
      setTest({ busy: false, ok: false, text: errMsg(e) })
    }
  }
  const remove = async (): Promise<void> => {
    if (profiles.length > 0 && !window.confirm(`Model Profile ${profiles.join('、')} 的槽位用到了 ${name}，删除后这些槽位需要改选其他 provider。确定删除？`)) return
    setBusy(true)
    setError(null)
    try {
      await onDelete()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-card provider-card" data-testid={`provider-card-${name}`}>
      <header className="card-head">
        <h4 className="mono">{name}</h4>
        <span className={`tag health-${health}`} data-testid="provider-health">
          {HEALTH_LABEL[health]}
        </span>
        <span className="hint card-usage" data-testid="provider-usage">
          {usageText(profiles, sessions)}
        </span>
        <span className="card-head-actions">
          <DefaultProviderControls name={name} view={view} disabled={busy} onError={setError} />
          <button type="button" className="btn small" onClick={() => setEditing(!editing)} disabled={busy} aria-pressed={editing}>
            {editing ? '收起编辑' : '编辑'}
          </button>
          {p.set.ANTHROPIC_BASE_URL ? (
            <button type="button" className="btn small" onClick={() => void runTest()} disabled={test.busy || busy}>
              {test.busy ? '测试中…' : '测试连接'}
            </button>
          ) : null}
          <button type="button" className="btn small danger" onClick={() => void remove()} disabled={busy || sessions.length > 0 || isDefault} title={isDefault ? '默认 Model Provider 不能删除：请先把其他 provider 设为默认' : sessions.length > 0 ? `正被会话使用，不能删除：${sessions.join('、')}` : undefined}>
            删除
          </button>
        </span>
      </header>
      {test.text ? <div className={test.ok ? 'hint tag-ok' : 'field-error'}>{test.text}</div> : null}
      {error ? <div className="form-error">{error}</div> : null}
      {editing ? <ProviderEditor name={name} initial={p} view={view} onSave={onSave} onDone={() => setEditing(false)} /> : <ProviderSummary p={p} view={view} />}
      <ModelLimits key={limitsKey(view)} view={view} owner={name} />
    </section>
  )
}

/** 内置 provider（claude-official）：只读。 */
function BuiltinCard({ name, view }: { name: string; view: SettingsView }): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  return (
    <section className="settings-card provider-card builtin" data-testid={`provider-card-${name}`}>
      <header className="card-head">
        <h4 className="mono">{name}</h4>
        <span className="tag tag-neutral">内置 · 只读</span>
        <span className="hint card-usage" data-testid="provider-usage">
          {usageText(profilesUsingProvider(view.settings.modelProfiles, name, view.settings.defaultModelProvider ?? DEFAULT_MODEL_PROVIDER), view.profileUsage[name] ?? [])}
        </span>
        <span className="card-head-actions">
          <DefaultProviderControls name={name} view={view} onError={setError} />
        </span>
      </header>
      {error ? <div className="form-error">{error}</div> : null}
      <p className="hint">官方 Claude（本机登录态），不注入额外环境变量。</p>
    </section>
  )
}

/** 从 coser 导入 provider（TK-189）：列出 ~/.config/coser/profiles/*.toml，密钥值只写加密密钥库。 */
function CoserImport({ onClose }: { onClose(): void }): React.JSX.Element {
  const [list, setList] = useState<CoserProfileInfo[] | null>(null)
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
  const picked = list?.find((l) => l.file === file)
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
    <section className="settings-card coser-import" data-setting-id="coserImport">
      <header className="card-head">
        <h4>从 coser 导入</h4>
        <span className="card-head-actions">
          <button type="button" className="btn small" onClick={onClose}>
            收起
          </button>
        </span>
      </header>
      {list === null ? (
        <p className="hint">读取中…</p>
      ) : list.length === 0 ? (
        <p className="hint">没有检测到 ~/.config/coser/profiles 下的配置。</p>
      ) : (
        <>
          <Hint text={`非敏感项进 provider；${picked?.secretKeys.length ? picked.secretKeys.join('、') : 'TOKEN / KEY / SECRET 类变量'}的值只加密写入密钥库，不会进设置、日志或界面。`} />
          <div className="row-inline">
            <select value={file} onChange={(e) => setFile(e.target.value)} disabled={busy}>
              {list.map((l) => (
                <option key={l.file} value={l.file}>
                  {l.file}
                  {l.baseUrl ? `（${l.baseUrl}）` : ''}
                </option>
              ))}
            </select>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`provider 名称（默认 ${file}）`} disabled={busy} />
            <button type="button" className="btn primary" disabled={busy || file === ''} onClick={() => void run(false)}>
              导入
            </button>
          </div>
        </>
      )}
      {msg ? <div className={msg.ok ? 'hint tag-ok' : 'form-error'}>{msg.text}</div> : null}
    </section>
  )
}

/**
 * 模型窗口、context 上限与价格覆盖（D-31）：一行一个模型，卡内保存，空 = 恢复默认。
 * D-53：按 Model Provider 归属——provider 卡片里只编辑属于它的模型，owner=null 是不属于任何 provider 的「其他模型」。
 * D-9：这里的「模型窗口」= 模型实际能装多少 token（只用于占用百分比与校验 context 上限），不是 Profile 槽位上的压缩上限。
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
  const body = (
    <>
      <Row label="模型窗口" hint="每行 模型前缀 = token 数，可写 200k / 1m；模型实际能装多少 token；只用于占用百分比与校验 context 上限，不触发压缩">
        <textarea className="mono" rows={3} value={ctx} onChange={(e) => { setCtx(e.target.value); setMsg(null) }} placeholder="glm-4.7 = 200k" />
      </Row>
      <Row label="价格覆盖" hint="每行 模型 = 输入 输出 [缓存写 缓存读] [USD|CNY]，每百万 token；覆盖内置价目表">
        <textarea className="mono" rows={3} value={prices} onChange={(e) => { setPrices(e.target.value); setMsg(null) }} placeholder="glm-5.3 = 8 28 0 2 CNY" />
      </Row>
      <div className="card-actions">
        <CardState dirty={dirty} msg={msg} />
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
          保存
        </button>
      </div>
    </>
  )
  const effects = (
    <>
      <Effect kind={view.effects.contextWindow} />
      {view.effects.costPrices !== view.effects.contextWindow ? <Effect kind={view.effects.costPrices} /> : null}
    </>
  )
  if (owner === null) {
    return (
      <section className="settings-card" data-setting-id="modelLimits" data-testid="model-limits-others">
        <header className="card-head">
          <h4>其他模型的模型窗口、context 上限与价格</h4>
          {effects}
        </header>
        <p className="hint">不属于任何 Model Provider 的模型（如官方模型）；各 provider 的模型在它自己的卡片里。</p>
        {body}
      </section>
    )
  }
  const count = new Set([...Object.keys(scopedCtx), ...Object.keys(scopedPrices)]).size
  return (
    <details className="card-sub" data-testid={`model-limits-${owner}`} open={dirty || undefined}>
      <summary>
        模型窗口、context 上限与价格 <span className="hint">（{count > 0 ? `${count} 个模型` : '未设置'}）</span> {effects}
      </summary>
      {body}
    </details>
  )
}

/** 影响限额归属的部分（provider 名 + 模型映射 + 限额本身）：变化时重置各卡片里的编辑框。 */
const limitsKey = (view: SettingsView): string => {
  const providers = view.settings.modelProviders ?? {}
  const sig = Object.keys(providers)
    .sort()
    .map((n) => `${n}:${providerModels(providers[n]).join(',')}`)
  return JSON.stringify([view.settings.contextWindow, view.settings.costPrices, sig])
}

export function ProviderTab({ view, eff, onSave, onDelete }: { view: SettingsView; eff(k: string): SettingEffect | undefined; onSave(name: string, p: CustomModelProvider): Promise<void>; onDelete(name: string): Promise<void> }): React.JSX.Element {
  const [creating, setCreating] = useState<{ key: number; name: string; profile: CustomModelProvider } | null>(null)
  const [coser, setCoser] = useState(false)
  const providers = view.settings.modelProviders ?? {}
  const customNames = Object.keys(providers).sort()
  const openNew = (name: string, profile: CustomModelProvider): void => setCreating((c) => ({ key: (c?.key ?? 0) + 1, name, profile }))
  const applyGlmTemplate = (endpoint: GlmEndpoint): void => {
    const base = endpoint === 'cn' ? GLM_PROFILE_NAME : `${GLM_PROFILE_NAME}-intl`
    openNew(Object.hasOwn(providers, base) ? '' : base, glmProfileTemplate(endpoint))
  }
  return (
    <div className="provider-tab" data-setting-id="modelProviders">
      <p className="hint provider-intro" data-setting-id="secrets">
        provider 决定会话连哪个端点、用什么模型映射。修改在各卡片内保存并立即写入 <Effect kind={eff('modelProviders')} />；token 类变量只存系统钥匙串，界面不回显。
        {view.secretStorageAvailable ? null : <span className="field-error"> 系统密钥加密当前不可用，暂时无法保存密钥。</span>}
      </p>
      {view.builtinProfiles.map((n) => (
        <BuiltinCard key={n} name={n} view={view} />
      ))}
      {customNames.map((n) => (
        <ProviderCard key={n} name={n} p={providers[n]} view={view} onSave={onSave} onDelete={() => onDelete(n)} />
      ))}
      {creating ? (
        <section className="settings-card provider-card" data-testid="provider-new-card">
          <header className="card-head">
            <h4>新增 provider</h4>
          </header>
          {creating.profile.secretKeys.length > 0 ? <Hint text="模板已预填端点、模型映射和密钥变量名；保存时一并把粘贴的密钥加密存入系统钥匙串，并预填 glm 型号的模型窗口（智谱定价页：glm-4.7 为 200k，glm-5.3 系列为 1M）。" /> : null}
          <ProviderEditor key={creating.key} name={null} initial={creating.profile} initialName={creating.name} view={view} onSave={onSave} onDone={() => setCreating(null)} />
        </section>
      ) : (
        <div className="provider-add">
          <button type="button" className="btn primary" onClick={() => openNew('', BLANK)} data-testid="provider-new">
            ＋ 新增 provider
          </button>
          {(Object.keys(GLM_ENDPOINTS) as GlmEndpoint[]).map((ep) => (
            <button key={ep} type="button" className="btn" onClick={() => applyGlmTemplate(ep)}>
              套用 GLM 模板 · {GLM_ENDPOINTS[ep].label}
            </button>
          ))}
          <button type="button" className="btn" aria-pressed={coser} onClick={() => setCoser(!coser)}>
            从 coser 导入
          </button>
        </div>
      )}
      {coser ? <CoserImport onClose={() => setCoser(false)} /> : null}
      <ModelLimits key={`others:${limitsKey(view)}`} view={view} owner={null} />
    </div>
  )
}
