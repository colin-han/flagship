import { useEffect, useMemo, useRef, useState } from 'react'
import { AgentGrantList } from './AgentConfirmDialog'
import type { SettingEffect, SettingsView } from '@shared/ipc'
import { usesGlmModels, withGlmContextWindows } from '@shared/glmProfile'
import type { CustomModelProvider, ExecStatsView, SettingsPatch } from '@shared/types'
import { RUN_MODES, RUN_MODE_LABEL, TIERS, tierLevelsText, type RunMode } from '@shared/dispatchRules'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { ModelProfilesSection } from './ModelProfilesSection'
import { JevKeySettings } from './JevKeySettings'
import { JEV_KEY_NAME } from '@shared/jev'
import { MAIN_ENTRY_VIEWS, MAIN_ENTRY_VIEW_LABEL, type MainEntryView } from '@shared/conversationGroups'
import { DEFAULT_JEV_CONFIDENCE, MAX_JEV_CONFIDENCE, MIN_JEV_CONFIDENCE, TRIAGE_ROUTERS, TRIAGE_ROUTER_LABEL, type TriageRouter } from '@shared/triageRouter'
import { execStatsText } from '../loadLogic'
import { SETUP_SIGNING_COMMAND, signingLabel } from '@shared/signing'
import { ResourceSettings } from './ResourceSettings'
import { ExternalSettings } from './ExternalSettings'
import { ITEMS, MODELS_TABS, PROJECT_SETTINGS_ENTRY_KEY, SECTIONS, SECTION_GROUP_TITLE, SETTINGS_PAGE_KEY, groupOfSection, dirtyFields, dirtySections, matchItemIds, pageHasForm, pageLabel, restartNeeded, restorePage, visibleSections, type ModelsTab, type SectionId, type SettingItem } from '../settingsLayout'
import { flashSetting } from '../flashSetting'
import { buildPatch, formOf, WATCHDOG_FIELDS, type SettingsForm } from '../settingsLogic'
import { Effect, Hint, metaOf } from './settingsParts'
import { ProviderTab } from './ProviderSettings'

/** 在 provider 卡片里编辑、没有独立输入行的项：定位到卡片区 */
const anchorOfSetting = (id: string): string => (id === 'secrets' || id === 'coserImport' || id === 'modelLimits' ? 'modelProviders' : id)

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
function Check({ id, effect, checked, disabled, onChange }: { id: string; effect?: SettingEffect; checked: boolean; disabled?: boolean; onChange(v: boolean): void }): React.JSX.Element {
  const m = metaOf(id)
  return (
    <label className="settings-check" data-setting-id={id}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="settings-check-text">
        <span className="settings-check-label">
          {m.label} <Effect kind={effect} />
        </span>
        {m.hint ? <Hint text={m.hint} /> : null}
      </span>
    </label>
  )
}

/** 主题：目前只跟随系统，给出不可改的选择框，让它看起来是一个设置项而不是一行说明。 */
function ThemeRow(): React.JSX.Element {
  const m = metaOf('theme')
  return (
    <label className="settings-row" data-setting-id="theme">
      <span className="settings-label">{m.label}</span>
      <select value="system" disabled aria-label="主题">
        <option value="system">跟随系统</option>
      </select>
      {m.hint ? <Hint text={m.hint} /> : null}
    </label>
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
  const gotoReq = useStore((s) => s.settingsGoto)
  const [active, setActive] = useState<SectionId>(gotoReq?.section ?? restored.section)
  // 从别处（如顶部资源状态条）指定落在某一页：渲染期同步，不用 effect（TK-493）
  const [seenGoto, setSeenGoto] = useState(0)
  const [tab, setTab] = useState<ModelsTab>(restored.tab)
  const flashRef = useRef<string | null>(null)
  const [thresholdsOpen, setThresholdsOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(() => groupOfSection(restored.section) === 'advanced')
  const searchRef = useRef<HTMLInputElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  if (gotoReq && gotoReq.seq !== seenGoto) {
    setSeenGoto(gotoReq.seq)
    setActive(gotoReq.section)
    setQuery('')
    if (groupOfSection(gotoReq.section) === 'advanced') setAdvancedOpen(true)
    const item = ITEMS.find((i) => i.id === gotoReq.itemId)
    if (item?.tab) setTab(item.tab)
    if (item?.group === 'thresholds') setThresholdsOpen(true)
  }

  // 视图到达（或被别处更新）且本地没有未保存修改时，用它重置表单。
  if (view && formFor !== view && (form === null || formFor === null || JSON.stringify(formOf(formFor)) === JSON.stringify(form))) {
    setForm(formOf(view))
    setFormFor(view)
  } else if (view && formFor !== view && form !== null && JSON.stringify(formOf(view)) === JSON.stringify(form)) {
    // 表单恰好就是刚保存的内容：以新视图为基准。否则基准停在保存前的旧视图，之后把字段改回旧值（如 Jev 改回 Haiku）会被误判为「没有本地修改」而重置成已保存的值（TK-467）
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
    flashSetting(contentRef.current, anchorOfSetting(id))
  }, [searching, active, tab])
  // 从别处指定了设置项（⌘P）：内容渲染出来后定位一次
  const flashedSeq = useRef(0)
  const loaded = form !== null
  useEffect(() => {
    if (!gotoReq?.itemId || flashedSeq.current === gotoReq.seq || !loaded) return
    if (flashSetting(contentRef.current, anchorOfSetting(gotoReq.itemId))) flashedSeq.current = gotoReq.seq
  }, [gotoReq, loaded, active, tab, thresholdsOpen, advancedOpen])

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
    if (groupOfSection(id) === 'advanced') setAdvancedOpen(true)
    setActive(id)
    setQuery('')
  }
  const jumpTo = (it: SettingItem): void => {
    if (groupOfSection(it.section) === 'advanced') setAdvancedOpen(true)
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
  // 底部保存栏只管表单项；本页没有表单项（如模型页）且没有别页的未保存修改时，只说明本页在卡片内保存
  const barIdle = dirtyCount === 0 && !searching && !pageHasForm(active)

  const submit = async (): Promise<void> => {
    const { patch, errors: errs } = buildPatch(view, form)
    setErrors(errs)
    if (Object.keys(errs).length > 0 || Object.keys(patch).length === 0) return
    try {
      await save(patch)
      const restart = restartNeeded(Object.keys(patch), view.effects)
      setSaved(restart.length > 0 ? `已保存。重启 app 后生效：${restart.join('、')}${restart.includes(metaOf('mcpPort').label) ? '（运行中的会话也需重启才能连上新端口）' : ''}` : '已保存，已生效。')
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
          {(['common', 'advanced'] as const).map((g) => {
            const secs = SECTIONS.filter((s) => groupOfSection(s.id) === g)
            const expanded = g === 'common' || advancedOpen || searching
            const groupDirty = secs.some((s) => dirtyPages.has(s.id))
            return (
              <div key={g} className="settings-nav-group" data-testid={`settings-group-${g}`}>
                {g === 'advanced' ? (
                  <button type="button" className="settings-nav-group-head" aria-expanded={expanded} onClick={() => setAdvancedOpen((v) => !v)} data-testid="settings-advanced-toggle">
                    <span className="caret">{expanded ? '▾' : '▸'}</span> {SECTION_GROUP_TITLE[g]}
                    {!expanded && groupDirty ? <span className="settings-nav-dot" role="img" aria-label="有未保存的修改" title="有未保存的修改" /> : null}
                  </button>
                ) : (
                  <div className="settings-nav-group-title">{SECTION_GROUP_TITLE[g]}</div>
                )}
                {expanded
                  ? secs.map((s) => (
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
                    ))
                  : null}
              </div>
            )
          })}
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
            {show('showActivity') ? <Check id="showActivity" effect={eff('showActivity')} checked={form.showActivity} onChange={(v) => patchForm({ showActivity: v })} /> : null}
            {show('coordinator') ? <Check id="coordinator" effect={eff('coordinator')} checked={form.coordinator} onChange={(v) => patchForm({ coordinator: v })} /> : null}
            {show('preventIdleSleep') ? <Check id="preventIdleSleep" effect={eff('preventIdleSleep')} checked={form.preventIdleSleep} onChange={(v) => patchForm({ preventIdleSleep: v })} /> : null}
            {show('sleepGuardNotBeforeHours') ? (
              <Field id="sleepGuardNotBeforeHours" effect={eff('sleepGuardNotBeforeHours')} error={errors['sleepGuardNotBeforeHours']} extra={blank(2)}>
                <input value={form.sleepGuardNotBeforeHours} onChange={(e) => patchForm({ sleepGuardNotBeforeHours: e.target.value })} inputMode="decimal" placeholder="2" />
              </Field>
            ) : null}
            {show('hangGuard') ? <Check id="hangGuard" effect={eff('hangGuard')} checked={form.hangGuard} onChange={(v) => patchForm({ hangGuard: v })} /> : null}
            {show('theme') ? <ThemeRow /> : null}
          </SectionBlock>

          <SectionBlock on={sections} id="models">
            <div className="settings-model-note" data-testid="models-note">
              <span>只用官方 Claude 登录时无需配置；要接其他模型服务时再新增 Provider。</span>
              {currentSlug !== null ? (
                <button
                  type="button"
                  className="btn small"
                  data-testid="goto-project-models"
                  title="每个项目选用哪个 Profile，在项目设置的「模型」页里设置"
                  onClick={() => {
                    try {
                      window.sessionStorage.setItem(PROJECT_SETTINGS_ENTRY_KEY, 'model')
                    } catch {
                      /* 存储不可用：回到项目设置第一页 */
                    }
                    close()
                    openProjectSettings()
                  }}
                >
                  去项目设置的模型页 →
                </button>
              ) : null}
            </div>
            <div className="settings-tabs" role="tablist" aria-label="模型页">
              {MODELS_TABS.map((t) => (
                <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`settings-tab${tab === t.id ? ' active' : ''}`} onClick={() => setTab(t.id)} data-testid={`models-tab-${t.id}`}>
                  {t.title}
                </button>
              ))}
            </div>
            {tab === 'provider' ? (
              <div data-setting-id="modelProviders">
                <ProviderTab view={view} eff={eff} onSave={saveProfile} onDelete={deleteProfile} />
              </div>
            ) : (
              <div data-setting-id="modelProfiles">
                <ModelProfilesSection view={view} />
              </div>
            )}
          </SectionBlock>

          <SectionBlock on={sections} id="sessions">
            {show('defaultModel') ? (
              <Field id="defaultModel" effect={eff('defaultModel')} error={errors['defaultModel']} extra={blank(d.defaultModel)}>
                <input value={form.defaultModel} onChange={(e) => patchForm({ defaultModel: e.target.value })} placeholder={d.defaultModel} />
              </Field>
            ) : null}
            {show('autoRestartStaleSessions') ? <Check id="autoRestartStaleSessions" effect={eff('autoRestartStaleSessions')} checked={form.autoRestartStaleSessions} onChange={(v) => patchForm({ autoRestartStaleSessions: v })} /> : null}
            {show('backgroundStatusLine') ? <Check id="backgroundStatusLine" effect={eff('backgroundStatusLine')} checked={form.backgroundStatusLine} onChange={(v) => patchForm({ backgroundStatusLine: v })} /> : null}
            {show('triageRouter') ? (
              <Field id="triageRouter" effect={eff('triageRouter')} error={errors['jevConfidence']}>
                <select className="ui-select" value={form.triageRouter} onChange={(e) => patchForm({ triageRouter: e.target.value as TriageRouter })} data-testid="settings-triage-router">
                  {TRIAGE_ROUTERS.map((r) => (
                    <option key={r} value={r}>
                      {TRIAGE_ROUTER_LABEL[r]}
                    </option>
                  ))}
                </select>
                <div className="row" title={`Jev 的置信度达到这个值才由 app 直接投递，否则交给 triage 会话（${MIN_JEV_CONFIDENCE}–${MAX_JEV_CONFIDENCE}）`}>
                  <span className="muted">置信度阈值</span>
                  <input value={form.jevConfidence} onChange={(e) => patchForm({ jevConfidence: e.target.value })} inputMode="decimal" placeholder={String(DEFAULT_JEV_CONFIDENCE)} disabled={form.triageRouter !== 'jev'} data-testid="settings-jev-confidence" style={{ width: 72 }} />
                </div>
                {form.triageRouter === 'jev' && !view.secretKeys.includes(JEV_KEY_NAME) ? (
                  <div className="settings-warn" data-testid="settings-triage-router-nokey">
                    还没有配置 Jev API key（{JEV_KEY_NAME}）：保存后仍按 Haiku 会话分诊。请先在「高级与诊断」里填写。
                  </div>
                ) : null}
                {form.triageRouter === 'jev' ? <div className="settings-warn">选 Jev 后，用户输入原文和看板任务标题会发送给第三方服务 TypeSafe。</div> : null}
              </Field>
            ) : null}
            {show('agentGrants') ? (
              <div className="settings-row" data-setting-id="agentGrants">
                <span className="settings-label">{metaOf('agentGrants').label}</span>
                <AgentGrantList />
                <Hint text={metaOf('agentGrants').hint ?? ''} />
              </div>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="tasks">
            {show('runMode') ? (
              <Field id="runMode" effect={eff('runMode')}>
                <select className="ui-select" value={form.runMode} onChange={(e) => patchForm({ runMode: e.target.value as RunMode })} data-testid="settings-run-mode">
                  {RUN_MODES.map((m) => (
                    <option key={m} value={m}>
                      {RUN_MODE_LABEL[m]}
                    </option>
                  ))}
                </select>
                <RunModeTable current={form.runMode} />
              </Field>
            ) : null}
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
          </SectionBlock>

          <SectionBlock on={sections} id="appearance">
            {show('mainEntryView') ? (
              <Field id="mainEntryView" effect={eff('mainEntryView')}>
                <select className="ui-select" value={form.mainEntryView} onChange={(e) => patchForm({ mainEntryView: e.target.value as MainEntryView })} data-testid="settings-main-entry-view">
                  {MAIN_ENTRY_VIEWS.map((v) => (
                    <option key={v} value={v}>
                      {MAIN_ENTRY_VIEW_LABEL[v]}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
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

          <SectionBlock on={sections} id="resources">
            {show('coordinatorResources') ? <Check id="coordinatorResources" effect={eff('coordinatorResources')} checked={form.coordinatorResources} disabled={!form.coordinator} onChange={(v) => patchForm({ coordinatorResources: v })} /> : null}
            {show('resources') ? (
              <div data-setting-id="resources">
                <ResourceSettings />
              </div>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="external">
            {show('external') ? (
              <div data-setting-id="external">
                <ExternalSettings />
              </div>
            ) : null}
          </SectionBlock>

          <SectionBlock on={sections} id="advanced">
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
            {show('claudePath') ? (
              <Field id="claudePath" effect={eff('claudePath')}>
                <input value={form.claudePath} onChange={(e) => patchForm({ claudePath: e.target.value })} placeholder="/usr/local/bin/claude" />
              </Field>
            ) : null}
            {show('disabledPlugins') ? (
              <Field id="disabledPlugins" effect={eff('disabledSessionPlugins')} error={errors['disabledPlugins']}>
                <textarea rows={3} value={form.disabledPlugins} onChange={(e) => patchForm({ disabledPlugins: e.target.value })} placeholder="cc-plugin-you-should-know@builtin" />
              </Field>
            ) : null}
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
            {show('archiveDir') ? (
              <Field id="archiveDir" effect={eff('archiveDir')} error={errors['archiveDir']}>
                <div className="row">
                  <input value={form.archiveDir} onChange={(e) => patchForm({ archiveDir: e.target.value })} placeholder="默认：<数据目录>/archives/" data-testid="archive-dir-input" />
                  <button
                    type="button"
                    className="btn"
                    data-testid="archive-dir-pick"
                    onClick={() =>
                      void window.flagship.pickDirectory().then((dir) => {
                        if (dir !== undefined) patchForm({ archiveDir: dir })
                      })
                    }
                  >
                    选择…
                  </button>
                </div>
              </Field>
            ) : null}
            {show('execStats') ? <ExecStats /> : null}
            {show('jevKey') ? <JevKeySettings keyPresent={view.secretKeys.includes(JEV_KEY_NAME)} /> : null}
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
              表单设置 <strong>{dirtyCount}</strong> 项未保存
              {[...dirtyPages].some((p) => p !== active) ? <span className="hint">（含其他页，见左侧圆点）</span> : null}
            </>
          ) : barIdle ? (
            <span className="hint">本页的修改在各卡片内保存，保存即写入</span>
          ) : (
            (saved ?? '没有未保存的表单设置')
          )}
        </span>
        {barIdle ? null : (
          <>
            <button type="button" className="btn" onClick={discard} disabled={saving || dirtyCount === 0}>
              放弃
            </button>
            <button type="button" className="btn primary" onClick={() => void submit()} disabled={saving || dirtyCount === 0} title="保存各页表单里的设置项（不含卡片内单独保存的内容）">
              {saving ? '保存中…' : '保存表单设置'}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** 运行模式对照表（TK-456）：模式 × H / M / L 可做级别，取自 dispatchRules；当前选中的模式高亮。 */
function RunModeTable({ current }: { current: RunMode }): React.JSX.Element {
  return (
    <table className="run-mode-table" data-testid="run-mode-table">
      <thead>
        <tr>
          <th>模式</th>
          {TIERS.map((t) => (
            <th key={t}>{t} 档可做级别</th>
          ))}
          <th>特点</th>
        </tr>
      </thead>
      <tbody>
        {RUN_MODES.map((m) => (
          <tr key={m} className={m === current ? 'current' : undefined} data-mode={m}>
            <td>{RUN_MODE_LABEL[m]}</td>
            {TIERS.map((t) => (
              <td key={t}>{tierLevelsText(t, m)} 级</td>
            ))}
            <td>{RUN_MODE_NOTE[m]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
const RUN_MODE_NOTE: Record<RunMode, string> = { default: '原规则', poor: '省成本：贵模型只接最难的活', efficiency: '效率：M 档多接 5 级，干活的人更多' }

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
