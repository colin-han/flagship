import { IntegrationSetupRow } from './IntegrationSetupRow'
import { MODEL_SLOTS, SLOT_LABEL, type ModelSlot } from '@shared/modelProfiles'
import { DEFAULT_RESEARCH_SLOT } from '@shared/research'
import { useEffect, useRef, useState } from 'react'
import { PROJECT_SETTING_ITEMS, projectSettingLabel } from '@shared/projectSettingsCatalog'
import { flashSetting } from '../flashSetting'
import { changedExtraKeys, rolesAffectedBy } from '@shared/extraPrompts'
import { useStore } from '../store'
import { Markdown } from './Markdown'
import { ReleaseBranchSelect } from './ReleaseBranchSelect'
import { IconPicker } from './IconPicker'
import { THEME_COLORS, themeColorOf } from '@shared/projectTheme'
import { PROJECT_SETTINGS_SECTIONS, extraTabsWithContent, projectSettingsDirty, type ProjectSettingsSection } from '../projectSettingsLogic'
import { PROJECT_SETTINGS_ENTRY_KEY, SETTINGS_PAGE_KEY, gotoSettingsPage } from '../settingsLayout'
import { DangerZone, SettingsSaveBar, SettingsSectionNav } from './settingsKit'
import { BranchPushStatus } from './BranchPushStatus'
import { CheckSetupPanel } from './CheckSetupPanel'
import { MergeChecksEditor } from './MergeChecksEditor'
import { RepoSettingsSection } from './RepoSettingsSection'
import { useFullTest } from '../fullTestStore'
import { mergeChecksFormOf, mergeChecksOfForm, sameMergeChecks } from '../mergeChecksLogic'
import { switchOn } from '@shared/roleSwitches'
import { sameSubRepos, SUB_REPOS_NEED_APP_MERGE } from '@shared/subRepos'
import { SubReposEditor } from './SubReposEditor'
import { rebaseSubRepos } from '../subReposLogic'
import { USE_DEFAULT } from '@shared/modelProfiles'
import { defaultProfileOptionText, errMsg, settingsFormOf, settingsFormProblem, formAppMerge, reposWithoutChecks, settingsPatchOf, type ProjectSettingsForm } from '../newProjectLogic'

/** 项目设置：名称、目标、worktree 初始化命令（非破坏性字段）。修改只影响之后新建的 worktree。 */
export function ProjectSettings(): React.JSX.Element | null {
  const project = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug))
  const close = useStore((s) => s.closeProjectSettings)
  const [form, setForm] = useState<ProjectSettingsForm | null>(() => (project ? settingsFormOf(project) : null))
  const releaseUnavailable = useFullTest((s) => s.view?.releaseUnavailable)
  // 重新扫描等操作马上改了子仓库列表：没保存的修改接到新列表上
  const [subReposBase, setSubReposBase] = useState(project?.subRepos)
  if (project && form && !sameSubRepos(project.subRepos, subReposBase)) {
    setSubReposBase(project.subRepos)
    setForm({ ...form, subRepos: rebaseSubRepos(form.subRepos, subReposBase, project.subRepos) })
  }
  // 开关和 Architect 的配置马上生效：没改过的部分跟着变，正在改的留着
  const [checksBase, setChecksBase] = useState({ mergeChecks: project?.mergeChecks, appMerge: project?.appMerge })
  if (project && form && (project.mergeChecks !== checksBase.mergeChecks || project.appMerge !== checksBase.appMerge)) {
    setChecksBase({ mergeChecks: project.mergeChecks, appMerge: project.appMerge })
    const typed = mergeChecksOfForm(form.mergeChecks)
    setForm({
      ...form,
      ...(typed.ok && sameMergeChecks(typed.value, checksBase.mergeChecks) ? { mergeChecks: mergeChecksFormOf(project.mergeChecks) } : {}),
      ...(form.appMerge === (checksBase.appMerge === true) ? { appMerge: project.appMerge === true } : {})
    })
  }
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [section, setSection] = useState<ProjectSettingsSection>(() => {
    // 从全局设置的模型页跳来时直接落在「模型」页（读取后清除）
    try {
      const entry = window.sessionStorage.getItem(PROJECT_SETTINGS_ENTRY_KEY)
      window.sessionStorage.removeItem(PROJECT_SETTINGS_ENTRY_KEY)
      return entry === 'model' ? 'model' : 'basic'
    } catch {
      return 'basic'
    }
  })
  // 从 ⌘P 指定了设置项：切到它所在的分区，渲染出来后定位一次
  const goto = useStore((s) => s.projectSettingsGoto)
  const [seenGoto, setSeenGoto] = useState(0)
  if (goto && goto.seq !== seenGoto) {
    setSeenGoto(goto.seq)
    const item = PROJECT_SETTING_ITEMS.find((i) => i.id === goto.itemId)
    if (item) setSection(item.section)
  }
  const formRef = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!goto) return
    // 调研槽位只在打开调研后出现
    if (flashSetting(formRef.current, goto.itemId) || (goto.itemId === 'researchSlot' && flashSetting(formRef.current, 'research'))) useStore.setState({ projectSettingsGoto: null })
  }, [goto, section])
  const [tab, setTab] = useState('common')
  const [preview, setPreview] = useState(false)
  const [restartRoles, setRestartRoles] = useState<string[]>([])
  const sessionAction = useStore((s) => s.sessionAction)
  const openQuarantineDialog = useStore((s) => s.openQuarantineDialog)
  const allProjects = useStore((s) => s.projects)
  const stopProjectAndClose = useStore((s) => s.stopProjectAndClose)
  const openSettings = useStore((s) => s.openSettings)
  const openArchiveDialog = useStore((s) => s.openArchiveDialog)
  const openDeleteDialog = useStore((s) => s.openDeleteDialog)
  const modelProfiles = useStore((s) => s.settings?.settings.modelProfiles)
  const staticProfileNames = Object.keys(modelProfiles ?? {})
  // 智能 Profile（TK-333）也可被项目引用，下拉里带「智能」标识
  const smartProfileNames = Object.keys(useStore((s) => s.settings?.settings.smartProfiles) ?? {})
  const profileNames = [...staticProfileNames, ...smartProfileNames]
  const defaultProfile = useStore((s) => s.settings?.settings.defaultModelProfile)
  if (!project || !form) return null
  const autoColor = themeColorOf({ slug: project.slug }, allProjects.map((p) => (p.slug === project.slug ? { slug: p.slug } : p)))

  const patch = (p: Partial<ProjectSettingsForm>): void => {
    setForm({ ...form, ...p })
  }
  const problem = settingsFormProblem(form)
  const byApp = formAppMerge(form)
  const unchecked = reposWithoutChecks(form)
  const change = settingsPatchOf(project, form)

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (problem || !change || saving) return
    setSaving(true)
    setError(null)
    try {
      const next = await window.flagship.updateProjectSettings(change)
      setForm(settingsFormOf(next))
      // 附加提示词 / 合并检查变化：受影响的会话需重启才会读到新提示词（合并检查写进 reviewer 与 worker 的提示词）
      const keys = changedExtraKeys(project.extraPrompts, next.extraPrompts)
      if (!sameMergeChecks(project.mergeChecks, next.mergeChecks)) keys.push('worker', ...(switchOn(next, 'appMerge') ? [] : ['reviewer']))
      if (!sameSubRepos(project.subRepos, next.subRepos)) keys.push('worker')
      const roles = new Set(keys.flatMap((k) => rolesAffectedBy(k, next.sessions)))
      setRestartRoles([...roles])
    } catch (err) {
      setError(errMsg(err))
    } finally {
      setSaving(false)
    }
  }

  const dirty = projectSettingsDirty(project, form)
  const discard = (): void => {
    setForm(settingsFormOf(project))
    setError(null)
  }
  const restartHint =
    restartRoles.length > 0 ? (
      <div className="hint" role="status">
        提示词已更新，需重启对应会话后生效：<span className="mono">{restartRoles.join('、')}</span>{' '}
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
    ) : null
  const contentTabs = extraTabsWithContent(form.extra)
  const tabs = [{ key: 'common', label: '通用' }, { key: 'worker', label: 'worker' }, ...project.sessions.map((s) => ({ key: s.role, label: s.role }))]

  return (
    <form ref={formRef} className="new-project project-settings" onSubmit={(e) => void save(e)}>
      <header className="settings-head">
        <h2>项目设置</h2>
        <button type="button" className="btn" onClick={close} disabled={saving}>
          返回
        </button>
      </header>
      <div className="settings-body">
        <SettingsSectionNav sections={PROJECT_SETTINGS_SECTIONS} active={section} onSelect={setSection} dirty={dirty.sections} dangerId="danger" label="项目设置分区" testIdPrefix="project-nav-" />
        <div className="settings-content">
          {section === 'basic' ? (
            <section className="settings-section" aria-label="基本信息">
              <h3>基本信息</h3>
              <label data-setting-id="name">
                <span>{projectSettingLabel('name')}</span>
                <input value={form.name} onChange={(e) => patch({ name: e.target.value })} disabled={saving} />
              </label>
              <div className="field" data-setting-id="icon">
                <span className="field-head">{projectSettingLabel('icon')}</span>
                <IconPicker slug={project.slug} name={form.name} repoPath={project.repoPath} value={form.icon} onChange={(icon) => patch({ icon })} disabled={saving} />
                <Hint short="保存后该项目的所有窗口立即更新。" />
              </div>
              <div className="field" data-setting-id="themeColor">
                <span className="field-head">{projectSettingLabel('themeColor')}</span>
                <ThemeColorPicker value={form.themeColor} auto={autoColor} onChange={(themeColor) => patch({ themeColor })} disabled={saving} />
                <Hint short="用于顶栏、左栏色条与主入口输入框边框；留空按项目自动分配。" />
              </div>
              <label data-setting-id="goal">
                <span>{projectSettingLabel('goal')}（Markdown，写入各会话提示词）</span>
                <textarea rows={6} value={form.goal} onChange={(e) => patch({ goal: e.target.value })} disabled={saving} />
              </label>
              <div className="field project-main-branch" data-setting-id="mainBranch">
                <span className="field-head">{projectSettingLabel('mainBranch')}</span>
                <span className="mono project-main-branch-value" data-testid="project-main-branch">
                  {project.mainBranch}
                </span>
                <Hint short="建项目时确定，之后不能修改；团队的改动最终合并进这个分支。" />
              </div>
              <label data-setting-id="releaseBranch">
                <span>{projectSettingLabel('releaseBranch')}（留空 = 与主工作分支相同）</span>
                <ReleaseBranchSelect repoPath={project.repoPath} value={form.releaseBranch} onChange={(releaseBranch) => patch({ releaseBranch })} disabled={saving} />
                <Hint short="自动更新与发布脚本以它为准。" more="Git 状态段显示主工作分支与它的差异。" />
              </label>
            </section>
          ) : null}

          {section === 'model' ? (
            <section className="settings-section" aria-label="模型">
              <h3>模型</h3>
              <div className="settings-model-note" data-testid="project-models-note">
                <span>这里选本项目用哪个 Profile；Profile 与 Provider 本身（含密钥）在全局设置的「模型」页管理，只用官方 Claude 登录时无需配置。</span>
                <button
                  type="button"
                  className="btn small"
                  data-testid="goto-global-models"
                  onClick={() => {
                    try {
                      window.sessionStorage.setItem(SETTINGS_PAGE_KEY, gotoSettingsPage('models', 'profile'))
                    } catch {
                      /* 存储不可用：回到全局设置的默认页 */
                    }
                    openSettings()
                  }}
                >
                  去全局设置的模型页 →
                </button>
              </div>
              <label data-setting-id="modelProfile">
                <span>{projectSettingLabel('modelProfile')}（不使用 = 各会话按自身配置）</span>
                <select value={form.modelProfile} onChange={(e) => patch({ modelProfile: e.target.value })} disabled={saving} data-testid="project-model-profile">
                  <option value="">不使用</option>
                  <option value={USE_DEFAULT}>{defaultProfileOptionText(defaultProfile)}</option>
                  {staticProfileNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                  {smartProfileNames.map((n) => (
                    <option key={n} value={n}>
                      {n}（智能）
                    </option>
                  ))}
                  {form.modelProfile !== '' && form.modelProfile !== USE_DEFAULT && !profileNames.includes(form.modelProfile) ? <option value={form.modelProfile}>{form.modelProfile}（已删除）</option> : null}
                </select>
                <Hint
                  short="绑定 Profile 槽位的会话跟随它切换模型与 modelProvider；选「默认 Profile」则随设置页里的默认 Profile 变化。"
                  more="引用变更点「保存」后生效；运行中的会话在当前任务完成后自动应用并重启。Profile 本身的内容在全局设置里编辑，改动即时保存。"
                />
              </label>
            </section>
          ) : null}

          {section === 'sleep' ? (
            <section className="settings-section" aria-label="会话与休眠">
              <h3>会话与休眠</h3>
              <label className="row" data-setting-id="hibernate">
                <input type="checkbox" checked={form.hibernateEnabled} onChange={(e) => patch({ hibernateEnabled: e.target.checked })} disabled={saving} />
                <span>{projectSettingLabel('hibernate')}（所有会话停止，有新消息时自动唤醒）</span>
              </label>
              <label>
                <span>空闲多少分钟后休眠（留空为 10）</span>
                <input value={form.hibernateIdleMin} onChange={(e) => patch({ hibernateIdleMin: e.target.value })} disabled={saving || !form.hibernateEnabled} inputMode="numeric" />
              </label>
              <label className="row" data-setting-id="directToArchitect">
                <input type="checkbox" checked={form.directToArchitect} onChange={(e) => patch({ directToArchitect: e.target.checked, ...(e.target.checked ? {} : { research: false }) })} disabled={saving} data-testid="setting-direct-to-architect" />
                <span>{projectSettingLabel('directToArchitect')}</span>
              </label>
              <Hint
                short="停用 triage 与 task-manager：你的消息由 app 直接送给 Architect 或你 @ 的会话，对方正忙时也立即送达。"
                more="打开后两个会话先处理完手上的消息再停止，并从左栏和 @ 列表里隐藏；看板操作、重启会话由 Architect 处理，不再定期走查看板。它们的配置和 memory 都保留，关掉开关即恢复。"
              />
              <label className="row" data-setting-id="research">
                <input type="checkbox" checked={form.research} onChange={(e) => patch({ research: e.target.checked })} disabled={saving || !form.directToArchitect} data-testid="setting-research" />
                <span>{projectSettingLabel('research')}</span>
              </label>
              <Hint
                short="要查代码、日志或数据才能回答的问题，由 Architect 派一个用完就退出的「调研助手」去查，结果直接发给你。需要先打开「消息直达 Architect」。"
                more="调研助手只能读当前项目，脚本在系统沙箱里运行：不能改文件、不能联网、读不到密钥。同时最多 2 个，每个最长 10 分钟；进行中的在左栏显示，可以取消。"
              />
              {form.research ? (
                <label data-setting-id="researchSlot">
                  <span>{projectSettingLabel('researchSlot')}</span>
                  <select value={form.researchSlot} onChange={(e) => patch({ researchSlot: e.target.value as ModelSlot })} disabled={saving} data-testid="setting-research-slot">
                    {MODEL_SLOTS.map((s) => (
                      <option key={s} value={s}>
                        {SLOT_LABEL[s]}
                        {s === DEFAULT_RESEARCH_SLOT ? '（默认）' : ''}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </section>
          ) : null}

          {section === 'prompts' ? (
            <section className="settings-section" aria-label="附加提示词">
              <h3 data-setting-id="extraPrompts">{projectSettingLabel('extraPrompts')}</h3>
              <Hint
                short={
                  <>
                    追加到会话提示词的“本项目约定”一节，<strong>与通用规则冲突时以它为准</strong>（git 纪律禁止项不可覆盖）。
                  </>
                }
                more="通用 → 所有会话；worker → 所有 worker；其余按角色名。"
              />
              <div className="extra-tabs" role="tablist">
                {tabs.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={tab === t.key}
                    className={`btn small${tab === t.key ? ' primary' : ''}${contentTabs.includes(t.key) ? ' has-content' : ''}`}
                    onClick={() => setTab(t.key)}
                  >
                    {t.label}
                    {contentTabs.includes(t.key) ? ' •' : ''}
                  </button>
                ))}
                <button type="button" className={`btn small extra-preview${preview ? ' primary' : ''}`} onClick={() => setPreview((p) => !p)} data-testid="extra-preview-toggle">
                  {preview ? '编辑' : '预览'}
                </button>
              </div>
              <span className="hint">{contentTabs.length > 0 ? `有内容（•）：${contentTabs.join('、')}` : '各页签暂无内容'}</span>
              {preview ? (
                <div className="goal-preview">{(form.extra[tab] ?? '').trim() ? <Markdown>{form.extra[tab] ?? ''}</Markdown> : <p className="empty-hint">（空）</p>}</div>
              ) : (
                <textarea
                  rows={12}
                  value={form.extra[tab] ?? ''}
                  onChange={(e) => patch({ extra: { ...form.extra, [tab]: e.target.value } })}
                  disabled={saving}
                  placeholder="markdown；例如：开任务分支用 scripts/create-branch.sh <分支> --base <主工作分支>"
                />
              )}
              {restartHint}
            </section>
          ) : null}

          {section === 'worktree' ? (
            <section className="settings-section" aria-label="worktree 初始化">
              <h3>worktree 初始化</h3>
              <label data-setting-id="worktreeSetup">
                <span>初始化命令（留空表示不配置）</span>
                <input value={form.worktreeSetup} onChange={(e) => patch({ worktreeSetup: e.target.value })} disabled={saving} placeholder="例如 ./scripts/bootstrap.sh" />
              </label>
              <label data-setting-id="worktreeTimeout">
                <span>{projectSettingLabel('worktreeTimeout')}（秒，留空为 900）</span>
                <input value={form.timeoutSec} onChange={(e) => patch({ timeoutSec: e.target.value })} disabled={saving} inputMode="numeric" />
              </label>
              <Hint
                short={
                  <>
                    修改后只影响<strong>之后新建</strong>的 worktree；已有的可在会话详情里手动重新运行，主工作目录在下面重新运行（按已保存的命令）。
                  </>
                }
                more="脚本环境变量：FLAGSHIP_PROJECT、FLAGSHIP_ROLE、FLAGSHIP_WORKTREE、FLAGSHIP_MAIN_BRANCH、FLAGSHIP_REPO，另有 CI=1、BOOTSTRAP_NO_LIVE=1；在主工作目录里运行时另有 FLAGSHIP_INTEGRATION=1（子仓库的同名分支可能已被别的目录检出，此时可改用 git worktree add --detach）。主工作目录新建后自动执行；已存在而没执行过的，打开项目时补跑一次（仓库目录除外），失败不自动重试。"
              />
              <IntegrationSetupRow />
            </section>
          ) : null}

          {section === 'merge' ? (
            <section className="settings-section" aria-label="合并检查">
              <h3 data-setting-id="mergeChecks">{projectSettingLabel('mergeChecks')}</h3>
              <Hint short="打开开关后，由 Architect 看仓库填好命令，你确认、app 试跑通过后生效。开关马上生效，不用保存。" />
              <CheckSetupPanel project={project} locked={change?.mergeChecks !== undefined || change?.appMerge !== undefined || change?.subRepos !== undefined ? '这一页有没保存的修改：先保存或放弃，再用上面的开关。' : undefined} />
              <details className="field merge-checks-step" data-testid="merge-checks-advanced">
              <summary className="field-head">高级设置：自己填写命令</summary>
              <Hint
                short={
                  <>
                    {byApp ? 'app' : 'reviewer'} 合并前按这里的命令检查，任一失败即打回；worker 请求合并前也会先跑一遍。
                    {byApp ? null : <><strong>全部留空</strong> = 不声明，reviewer 改读仓库 CLAUDE.md 的「合并前必须通过的检查」。</>}
                  </>
                }
                more="分档按顺序匹配：任务分支改动的文件全部命中某档的 glob（* 不跨 /，** 匹配多层目录）时用这一档的命令，都不命中用默认命令。在这里保存的命令直接生效，不试跑。保存后需重启会话生效。"
              />
              <MergeChecksEditor appMerge={byApp} value={form.mergeChecks} onChange={(mergeChecks) => patch({ mergeChecks })} disabled={saving} autoRelease={{ unavailable: releaseUnavailable }} />
              </details>
              {restartHint}
              <h3>自动合并</h3>
              <label className="row" data-setting-id="appMerge">
                <input type="checkbox" checked={byApp} onChange={(e) => patch({ appMerge: e.target.checked })} disabled={saving || form.subRepos.length > 0} data-testid="setting-app-merge" />
                <span>{projectSettingLabel('appMerge')}</span>
              </label>
              {form.subRepos.length > 0 ? <div className="hint" data-testid="app-merge-forced">{SUB_REPOS_NEED_APP_MERGE}。</div> : <Hint
                short="停用 reviewer，由 app 自己合并、执行上面的检查。需要先设置合并检查。合并后还要部署或验证的项目不适合打开。"
                more="检查失败会重跑一次，仍失败才打回；关联了话题的任务会先核对有没有违背你的决定。进度、命令输出和取消在左栏的「合并」里。打开或关闭时，正在进行的合并先按原方式做完；reviewer 的配置和 memory 都保留，关掉开关即恢复。"
              />}
              {unchecked.length > 0 ? <div className="hint warn" data-testid="app-merge-unchecked">还没设置检查命令：{unchecked.join('、')}。改了它们的任务会停在待合并，设置好后自动继续；子仓库在下面设置，也可以选「不需要检查」。</div> : null}
              <h3>推送</h3>
              <label className="row" data-setting-id="pushAfterMerge">
                <input type="checkbox" checked={form.pushAfterMerge} onChange={(e) => patch({ pushAfterMerge: e.target.checked })} disabled={saving} data-testid="setting-push-after-merge" />
                <span>{projectSettingLabel('pushAfterMerge')}</span>
              </label>
              <Hint
                short={`任务合入后，app 把主仓库和全部子仓库的工作分支（${project.mainBranch}）推到远端，远端没有的就新建。关闭时都不推。`}
                more="推送前先查一遍：有一个仓库的远端有本地没有的提交，或连不上，就都不推并告诉你。从不强制推送，只推工作分支，不推任务分支和标签。没有远端的仓库跳过。推送失败不影响已合入的结果，下次合入时会补推。"
              />
              {project.pushAfterMerge ? <BranchPushStatus slug={project.slug} /> : null}
              <h3 data-setting-id="subRepos">{projectSettingLabel('subRepos')}</h3>
              <Hint
                short={`仓库目录里的其他 git 仓库（向下两层）自动列在这里，工作分支一律和主工作分支同名（${project.mainBranch}）。合并时，任务改过的仓库各跑各的检查，都通过才一起合入各自的工作分支。`}
                more="更深的、或在被跳过的目录里的，用「添加子仓库…」手工添加；不支持 submodule。自动找到的只要还在仓库目录里就不能移除。worker 请求合并时，app 查它目录里每个子仓库：有没提交的改动、提交不在任务分支上、仓库缺失，都会拒绝。列表变了以后，重启 worker 才会读到新的提示词。"
              />
              <SubReposEditor project={project} value={form.subRepos} disabled={saving} onChange={(subRepos) => patch({ subRepos })} />
              <h3 data-setting-id="quarantine">{projectSettingLabel('quarantine')}</h3>
              <Hint short="主工作目录里混进了未跟踪文件（如外部进程写出的临时文件）时，可在异常提示里把它们移到隔离区；这里查看隔离区的批次并恢复。" />
              <div className="row actions">
                <button type="button" className="btn" data-testid="open-quarantine" onClick={() => openQuarantineDialog()}>
                  隔离区…
                </button>
              </div>
            </section>
          ) : null}

          {section === 'repo' ? (
            <div data-setting-id="repoSettings">
              <RepoSettingsSection project={project} dirtyCount={dirty.count} onApplied={(cfg) => setForm(settingsFormOf(cfg))} />
            </div>
          ) : null}

          {section === 'danger' ? (
            <DangerZone testId="project-danger-zone">
              <Hint short="停止项目：停止全部 agent，窗口一起关闭，下次打开可接着做。归档：打包数据并删除各 worktree 以释放磁盘空间（未提交的改动会打包保存，恢复时放回），可随时恢复。" more="删除：停止项目后删除看板、事件、memory、附件，需输入项目名确认。" />
              <div className="row actions">
                <button type="button" className="btn" disabled={saving} title="停止全部 agent 和 Monitor 脚本，窗口一起关闭，下次打开可接着做" onClick={() => void stopProjectAndClose(project.slug)}>
                  停止项目
                </button>
                <button type="button" className="btn" disabled={saving} onClick={() => openArchiveDialog(project.slug, 'archive')}>
                  归档项目…
                </button>
                <button type="button" className="btn danger" disabled={saving} onClick={() => openDeleteDialog(project.slug)}>
                  删除项目…
                </button>
              </div>
            </DangerZone>
          ) : null}
        </div>
      </div>
      <SettingsSaveBar count={dirty.count} saving={saving} problem={problem} error={error} canSave={problem === null && !!change} onDiscard={discard} />
    </form>
  )
}

/** 一句话提示 + 悬停全文；有补充说明时附“详情”折叠。 */
function Hint({ short, more }: { short: React.ReactNode; more?: string }): React.JSX.Element {
  return (
    <em className="hint project-hint" title={more}>
      {short}
      {more ? (
        <details>
          <summary>详情</summary>
          {more}
        </details>
      ) : null}
    </em>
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
