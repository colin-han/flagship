import { useEffect, useRef, useState } from 'react'
import type { SessionConfig } from '@shared/types'
import { useStore } from '../store'
import { Markdown } from './Markdown'
import { ReleaseBranchSelect } from './ReleaseBranchSelect'
import { IconPicker } from './IconPicker'
import { PreflightPanel } from './PreflightPanel'
import { MergeChecksEditor } from './MergeChecksEditor'
import { CheckSwitches } from './CheckSetupPanel'
import { DEFAULT_CHECK_SWITCHES } from '@shared/checkSetup'
import { EMPTY_MERGE_CHECKS_FORM, mergeChecksOfForm } from '../mergeChecksLogic'
import type { PreflightItem } from '@shared/projectPreflight'
import { repoSettingsNotice } from '@shared/projectSettingsFile'
import type { RepoSettingsReadView } from '@shared/ipc'
import { REPO_PREFILL_LABELS, repoPrefillKey, repoPrefillOf, repoPrefillWarning, restoreRepoPrefill, withDerivedSlug } from '../repoSettingsPrefill'
import { useRestartBlocker } from '../useRestartBlocker'
import { USE_DEFAULT } from '@shared/modelProfiles'
import { buildProjectConfig, defaultProfileOptionText, errMsg, formChecks, formCheckSwitches, missingReason, nextFormState, preflightBlockReason, profileChoiceOf, SLUG_RE, slugify, type BranchConfirm, type NewProjectFormValues } from '../newProjectLogic'
import { BaseBranchConfirm } from './BaseBranchConfirm'
import { RepoBranchPanel } from './RepoBranchPanel'
import { useRepoBranches } from '../useRepoBranches'
import { mainBranchBlock, subReposOfForm, withRemoteCheck } from '../subReposLogic'
import { MAIN_REPO } from '@shared/repoBranch'
import { normalizeSubRepos } from '@shared/subRepos'
import { PathHint } from './PathHint'
import { usePathInput } from '../usePathInput'
import { WorkerCountsField } from './WorkerCountsField'
import { DEFAULT_WORKER_COUNTS, workerCountsInputOf } from '@shared/workerCounts'

export { buildProjectConfig, type NewProjectFormValues } from '../newProjectLogic'

interface Props {
  /** 从建项目助手切过来时带上的仓库路径 */
  initialRepoPath?: string
  /** 切回建项目助手（TK-472）；缺省时不显示入口 */
  onUseAssistant?: (repoPath: string) => void
}

export function NewProjectForm({ initialRepoPath = '', onUseAssistant }: Props = {}): React.JSX.Element {
  const closeNewProject = useStore((s) => s.closeNewProject)
  const hasProject = useStore((s) => s.currentSlug !== null)

  const [form, setForm] = useState<NewProjectFormValues>({
    name: '',
    slug: '',
    repoPath: initialRepoPath,
    mainBranch: 'main',
    releaseBranch: '',
    goal: '',
    worktreeRoot: '',
    worktreeSetup: '',
    mergeChecks: EMPTY_MERGE_CHECKS_FORM,
    modelProfile: '',
    workers: workerCountsInputOf(DEFAULT_WORKER_COUNTS)
  })
  const [defaults, setDefaults] = useState<SessionConfig[]>([])
  const staticProfileNames = Object.keys(useStore((s) => s.settings?.settings.modelProfiles) ?? {})
  // 智能 Profile（TK-333）也可选，下拉里带「智能」标识；默认选中仍优先静态 Profile
  const smartProfileNames = Object.keys(useStore((s) => s.settings?.settings.smartProfiles) ?? {})
  const modelProfileNames = [...staticProfileNames, ...smartProfileNames]
  const defaultProfile = useStore((s) => s.settings?.settings.defaultModelProfile)
  const defaultProfileOk = defaultProfile !== undefined && modelProfileNames.includes(defaultProfile)
  // 模型 Profile 必选（TK-298）：没选过取默认 Profile（TK-332，已设置时），否则 Claude Official / 第一个；一个都没有时禁用创建
  const profile = profileChoiceOf(form.modelProfile ?? '', modelProfileNames, defaultProfile)
  // 输入框里是原文；其他地方一律用解析后的路径（TK-595）
  const repo = usePathInput(form.repoPath)
  const root = usePathInput(form.worktreeRoot)
  const formValues: NewProjectFormValues = { ...form, modelProfile: profile, repoPath: repo.path, worktreeRoot: root.path }
  const [slugTouched, setSlugTouched] = useState(false)
  // 标识默认只读（由名称生成），点「修改」才能编辑（新人引导 T4）
  const [slugEditing, setSlugEditing] = useState(false)
  const [rootTouched, setRootTouched] = useState(false)
  const [preview, setPreview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmBranch, setConfirmBranch] = useState<BranchConfirm | null>(null)
  const [preflightOf, setPreflight] = useState<{ repo: string; items: PreflightItem[] | null }>({ repo: '', items: null })
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const rootSeq = useRef(0)
  // 仓库设置文件预填（D-6 / TK-23）：仓库路径或主工作分支变化后，读仓库里该分支的 .flagship/settings-<分支>.json
  const [prefill, setPrefill] = useState<{ path: string; savedAt: string; fields: string[]; skipped: string[] } | null>(null)
  const [prefillWarn, setPrefillWarn] = useState<string | null>(null)
  /** 最新的表单与 slugTouched（异步读完文件时要读当前值；ref 只在 effect 里更新） */
  const latest = useRef({ form, slugTouched })
  useEffect(() => {
    latest.current = { form, slugTouched }
  })
  /** 预填前的表单：清除预填、或换了仓库 / 分支后没有文件时，用它把预填的字段恢复原值 */
  const prefillBase = useRef<NewProjectFormValues | null>(null)
  /** 用户点过「清除预填」的「仓库 + 分支」：两者没再变之前不重新预填 */
  const dismissedKey = useRef<string | null>(null)
  const prefillSeq = useRef(0)
  const repoTarget = repoPrefillKey(formValues)

  const dropPrefill = (): void => {
    const base = prefillBase.current
    prefillBase.current = null
    setPrefill(null)
    if (base) setForm((f) => withDerivedSlug(restoreRepoPrefill(f, base), latest.current.slugTouched))
  }

  const clearPrefill = (): void => {
    dismissedKey.current = repoTarget.key
    prefillSeq.current++
    dropPrefill()
    setPrefillWarn(null)
  }

  // 输入停顿 300ms 后读一次（分支名是一个字一个字敲的）；过期结果丢弃
  useEffect(() => {
    if (dismissedKey.current !== repoTarget.key) dismissedKey.current = null
    if (dismissedKey.current !== null) return
    const my = ++prefillSeq.current
    const judge = async (): Promise<void> => {
      let view: RepoSettingsReadView
      try {
        view = repoTarget.key === '' ? { status: 'missing', path: '' } : await window.flagship.readRepoProjectSettings(repoTarget.repoPath, repoTarget.mainBranch)
      } catch (e) {
        view = { status: 'unreadable', path: '', error: errMsg(e) }
      }
      if (my !== prefillSeq.current || dismissedKey.current === repoTarget.key) return
      if (view.status === 'found') {
        const plan = repoPrefillOf(view.file.settings, view)
        if (!prefillBase.current) prefillBase.current = latest.current.form
        setForm((f) => withDerivedSlug({ ...f, ...plan.values }, latest.current.slugTouched))
        setPrefill({ path: view.path, savedAt: view.file.savedAt, fields: plan.fields.map((k) => REPO_PREFILL_LABELS[k]), skipped: plan.skipped })
        setPrefillWarn(null)
        return
      }
      // 没有文件：行为与没有这个功能时完全一致；文件坏了 / 读不了：不预填，给一行警告
      dropPrefill()
      setPrefillWarn(repoPrefillWarning(view))
    }
    const t = setTimeout(() => void judge(), 300)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoTarget.key])
  // 填了内容还没创建，或正在创建：新版本安装后的自动重启会等待。
  const dirty = submitting || [form.name, form.slug, form.repoPath, form.goal].some((v) => v.trim() !== '')
  const blockingProps = useRestartBlocker('new-project', dirty)

  useEffect(() => {
    window.flagship
      .defaultSessions()
      .then(setDefaults)
      .catch((e: unknown) => setError(`加载默认会话配置失败：${errMsg(e)}`))
  }, [])

  const patch = (p: Partial<NewProjectFormValues>): void => {
    setConfirmBranch(null)
    setForm((f) => ({ ...f, ...p }))
  }

  const setName = (name: string): void => patch({ name, ...(slugTouched ? {} : { slug: slugify(name) }) })

  const setRepoPath = (repoPath: string): void => patch({ repoPath })

  // 默认 worktree 根目录按项目标识（slug）计算：~/.flagship/worktrees/<slug>；用户手动改过则不再跟随
  const slugForRoot = form.slug
  useEffect(() => {
    if (rootTouched) return
    const seq = ++rootSeq.current
    // 标识不合法（如输入中途）时默认值清空
    const pending = SLUG_RE.test(slugForRoot) ? window.flagship.defaultWorktreeRoot(slugForRoot) : Promise.resolve('')
    pending
      .then((root) => {
        if (seq === rootSeq.current) setForm((f) => ({ ...f, worktreeRoot: root }))
      })
      .catch((e: unknown) => setError(`计算默认 worktree 目录失败：${errMsg(e)}`))
  }, [slugForRoot, rootTouched])

  const pick = async (): Promise<void> => {
    try {
      const dir = await window.flagship.pickDirectory()
      if (dir) setRepoPath(dir)
    } catch (e) {
      setError(`选择目录失败：${errMsg(e)}`)
    }
  }

  // 刚换仓库路径时，上一个仓库的预检结果不算数
  const preflight = preflightOf.repo === repo.path ? preflightOf.items : null
  // 是有提交的仓库才查远端；本地分支有增减（刚补全过）时主仓库重查
  const mainItem = preflight?.find((i) => i.id === 'mainBranch')
  const branches = useRepoBranches({ repoPath: repo.path, worktreeRoot: root.path, branch: form.mainBranch, enabled: repo.path !== '' && mainItem !== undefined, localKey: mainItem?.title ?? '' })
  const adjust = (items: PreflightItem[]): PreflightItem[] => withRemoteCheck(items, branches.main)
  const subReposProblem = ((): string | null => {
    try {
      normalizeSubRepos(subReposOfForm(branches.subs), form.mainBranch)
      return null
    } catch (e) {
      return errMsg(e)
    }
  })()

  const slugInvalid = form.slug !== '' && !SLUG_RE.test(form.slug)
  const slugEmpty = form.name.trim() !== '' && form.slug === ''
  const pathReason = repo.error ? `仓库路径：${repo.error}` : root.error ? `Worktree 根目录：${root.error}` : repo.pending || root.pending ? '正在解析路径…' : null
  const reason = defaults.length === 0 ? '正在加载默认会话配置…' : (pathReason ?? missingReason(formValues) ?? mainBranchBlock(branches.main) ?? subReposProblem ?? preflightBlockReason(preflight && adjust(preflight)))
  const ready = reason === null
  // 高级区有字段错误时自动展开，免得「创建」不可用的原因藏在折叠里。
  // worktree 根目录只在用户手动清空后才算错误：初始为空是异步计算默认值的过渡态，不应展开。
  const mergeChecksInvalid = form.mergeChecks ? !mergeChecksOfForm(form.mergeChecks).ok : false
  const advancedHasError = slugInvalid || slugEmpty || (rootTouched && form.worktreeRoot.trim() === '') || root.error !== null || profile === '' || mergeChecksInvalid

  const run = async (base?: string): Promise<void> => {
    if (!ready || submitting) return
    setSubmitting(true)
    setError(null)
    setConfirmBranch(null)
    try {
      // 成功后由 onProjectChanged 推送切换到新项目并关闭表单。
      const result = await window.flagship.createProject(
        buildProjectConfig(formValues, defaults),
        {
          ...(base ? { createMainBranchFrom: base } : {}),
          ...(branches.mainRemote ? { remote: branches.mainRemote } : {}),
          ...(branches.lastFetch.length > 0 ? { lastFetch: branches.lastFetch } : {}),
          ...(branches.subs.length > 0 ? { subRepos: subReposOfForm(branches.subs) } : {}),
          checkSwitches: formCheckSwitches(formValues)
        }
      )
      const next = nextFormState(result)
      if (next.kind === 'confirmBranch') setConfirmBranch({ branch: next.branch, branches: next.branches, ...(next.suggested !== undefined ? { suggested: next.suggested } : {}) })
      else if (next.kind === 'askRemote') {
        setError(next.ask.message)
        // 重试和改选远端在「远端的工作分支」里
        branches.retry(MAIN_REPO)
      } else if (next.kind === 'error') setError(next.message)
    } catch (err) {
      setError(errMsg(err))
    } finally {
      setSubmitting(false)
    }
  }

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    await run()
  }

  return (
    <form className="new-project" {...blockingProps} onSubmit={(e) => void submit(e)}>
      <h2>新项目</h2>
      {prefill && (
        <div className="repo-prefill-note" role="status" data-testid="repo-prefill">
          <span>
            {repoSettingsNotice(prefill.path, prefill.savedAt)}
            {prefill.fields.length > 0 && `；已填：${prefill.fields.join('、')}`}
            {prefill.skipped.length > 0 && `。${prefill.skipped.join('；')}`}
          </span>
          <button type="button" className="btn small" onClick={clearPrefill} disabled={submitting} data-testid="repo-prefill-clear">
            清除预填，恢复默认
          </button>
        </div>
      )}
      {prefillWarn && (
        <div className="repo-prefill-note warn" role="status" data-testid="repo-prefill-warn">
          <span>{prefillWarn}</span>
        </div>
      )}
      <label>
        <span>名称</span>
        <input autoFocus value={form.name} onChange={(e) => setName(e.target.value)} disabled={submitting} placeholder="例如 Flagship" />
      </label>
      <label>
        <span>仓库路径</span>
        <div className="row">
          <input value={form.repoPath} onChange={(e) => setRepoPath(e.target.value)} disabled={submitting} placeholder="~/projects/demo" data-testid="new-project-repo" />
          <button type="button" className="btn" onClick={() => void pick()} disabled={submitting}>
            选择…
          </button>
        </div>
        <PathHint input={form.repoPath} resolved={repo} testId="new-project-repo-resolved" />
      </label>
      <label>
        <span>主工作分支</span>
        <input value={form.mainBranch} onChange={(e) => patch({ mainBranch: e.target.value })} disabled={submitting} />
        <em className="hint">团队的改动都合并到这个分支；同一仓库的多个项目可以各用一个。</em>
      </label>
      <WorkerCountsField value={form.workers ?? workerCountsInputOf(DEFAULT_WORKER_COUNTS)} onChange={(workers) => patch({ workers })} disabled={submitting} />
      {/* 用 formValues：带默认选中的模型 Profile（没手动选过时 form.modelProfile 是空串，预检会按未引用 Profile 回退到 claude-official） */}
      <PreflightPanel form={formValues} disabled={submitting} onItems={(items) => setPreflight({ repo: repo.path, items })} adjust={adjust} remote={{ ...(branches.mainRemote ? { remote: branches.mainRemote } : {}), ...(branches.lastFetch.includes(MAIN_REPO) ? { lastFetch: true } : {}) }} onPickMainBranch={(mainBranch) => patch({ mainBranch })} />
      {mainItem && repo.path !== '' ? <RepoBranchPanel state={branches} branch={form.mainBranch.trim()} repoPath={repo.path} worktreeRoot={root.path} disabled={submitting} /> : null}
      <div className="field">
        <span className="field-head">
          项目目标（选填，Markdown）
          <button type="button" className="btn small" onClick={() => setPreview((p) => !p)}>
            {preview ? '编辑' : '预览'}
          </button>
        </span>
        {preview ? (
          <div className="goal-preview">{form.goal.trim() ? <Markdown>{form.goal}</Markdown> : <p className="empty-hint">（空）</p>}</div>
        ) : (
          <textarea rows={6} value={form.goal} onChange={(e) => patch({ goal: e.target.value })} disabled={submitting} data-testid="new-project-goal" />
        )}
      </div>
      <div className="field">
        <span className="field-head">检查</span>
        <CheckSwitches cfg={formChecks(form)} value={form.checkSwitches ?? DEFAULT_CHECK_SWITCHES} onChange={(checkSwitches) => patch({ checkSwitches })} disabled={submitting} />
      </div>
      <details
        className="field advanced-step"
        data-testid="new-project-advanced"
        open={advancedOpen || advancedHasError}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
      >
        <summary className="field-head">高级选项（选填，默认值即可）</summary>
        <label>
          <span>标识（slug）</span>
          <div className="row">
            <input
              value={form.slug}
              readOnly={!slugEditing}
              onChange={(e) => {
                setSlugTouched(true)
                patch({ slug: e.target.value })
              }}
              disabled={submitting}
              aria-invalid={slugInvalid}
            />
            <button type="button" className="btn" onClick={() => setSlugEditing(true)} disabled={submitting || slugEditing}>
              修改
            </button>
          </div>
          <em className="hint">由名称自动生成，一般不需要改。</em>
          {slugEmpty && (
            <em className="field-error">名称无法自动生成标识，请点「修改」手动填写 slug（小写字母开头，仅含 a-z 0-9 -）</em>
          )}
          {slugInvalid && <em className="field-error">需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31</em>}
        </label>
        <label>
          <span>发布分支（选填）</span>
          <ReleaseBranchSelect repoPath={repo.path} value={form.releaseBranch ?? ''} onChange={(releaseBranch) => patch({ releaseBranch })} disabled={submitting} />
          <em className="hint">自动更新与发布脚本以它为准；Git 状态段显示主工作分支与它的差异。留空表示与主工作分支相同。</em>
        </label>
        <label>
          <span>模型 Profile</span>
          <select value={profile} onChange={(e) => patch({ modelProfile: e.target.value })} disabled={submitting || modelProfileNames.length === 0} data-testid="new-project-model-profile">
            <option value={USE_DEFAULT} disabled={!defaultProfileOk}>
              {defaultProfileOptionText(defaultProfile)}
            </option>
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
          </select>
          {modelProfileNames.length === 0 ? (
            <em className="hint" data-testid="new-project-no-profile">还没有模型 Profile：请先在设置页的「模型」页创建，才能新建项目。</em>
          ) : (
            <em
              className="hint"
              title="所有会话自动绑定该 Profile 的对应槽位：architect → plan，triage / task-manager → triage，reviewer → reviewer，worker 按 H / M / L 档。建好后想单独改某个会话的模型，到会话设置里改。"
            >
              决定每个角色用哪个模型，保持默认即可。
            </em>
          )}
        </label>
        <div className="field">
          <span className="field-head">项目图标（选填）</span>
          <IconPicker slug={form.slug} name={form.name} repoPath={repo.path} value={form.icon} onChange={(icon) => patch({ icon })} disabled={submitting} />
          <em className="hint">不选则用名称首字母和按标识生成的底色自动生成，不同项目默认就能区分。</em>
        </div>
        <label>
          <span>Worktree 根目录</span>
          <input
            value={form.worktreeRoot}
            onChange={(e) => {
              setRootTouched(true)
              rootSeq.current++
              patch({ worktreeRoot: e.target.value })
            }}
            disabled={submitting}
            data-testid="new-project-worktree-root"
          />
          <PathHint input={form.worktreeRoot} resolved={root} testId="new-project-root-resolved" />
        </label>
        <label>
          <span>worktree 初始化命令（选填）</span>
          <input
            value={form.worktreeSetup ?? ''}
            onChange={(e) => patch({ worktreeSetup: e.target.value })}
            disabled={submitting}
            placeholder="例如 ./scripts/bootstrap.sh"
          />
          <em className="hint">每个新建的 worktree 创建后，用 bash -lc 在该目录执行一次（相对仓库根目录或绝对路径）；失败不阻止会话启动，可在会话详情中重跑。</em>
        </label>
        <details className="field merge-checks-step" data-testid="new-project-merge-checks">
          <summary className="field-head">自己填写检查命令（选填）</summary>
          <em className="hint">填了就直接用，不再由 Architect 配置。建好后可在项目设置里修改。</em>
          <MergeChecksEditor value={form.mergeChecks ?? EMPTY_MERGE_CHECKS_FORM} onChange={(mergeChecks) => patch({ mergeChecks })} disabled={submitting} />
        </details>
      </details>
      {confirmBranch && <BaseBranchConfirm confirm={confirmBranch} submitting={submitting} onConfirm={(base) => void run(base)} onCancel={() => setConfirmBranch(null)} />}
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <div className="row actions">
        <button type="submit" className="btn primary" disabled={!ready || submitting}>
          {submitting ? '创建中…（校验仓库并启动会话）' : '创建项目'}
        </button>
        <button type="button" className="btn" onClick={closeNewProject} disabled={submitting}>
          {hasProject ? '取消' : '返回'}
        </button>
        {onUseAssistant && (
          <button type="button" className="btn link" onClick={() => onUseAssistant(form.repoPath.trim())} disabled={submitting} data-testid="new-project-use-assistant">
            改用建项目助手
          </button>
        )}
        {reason && !submitting && <span className="field-error">{reason}</span>}
      </div>
    </form>
  )
}
