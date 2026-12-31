import { useEffect, useRef, useState } from 'react'
import type { Priority } from '@shared/types'
import type { DraftOp, SetupAssistantStartResult, SetupDraft, SetupSettingsPatch } from '@shared/setupDraft'
import { USE_DEFAULT } from '@shared/modelProfiles'
import { describeAutoHibernate, describeSession, PRIORITIES, repoFileFields } from '@shared/setupDraft'
import { repoSettingsNotice } from '@shared/projectSettingsFile'
import { applyChatEvent, emptyChat, SETUP_EXAMPLES, SETUP_INTRO, type ChatState } from '@shared/setupChat'
import { baseName, setupSlugOf } from '@shared/projectDefaults'
import { useStore } from '../store'
import { useRestartBlocker } from '../useRestartBlocker'
import { defaultProfileOptionText, errMsg, nextFormState, profileChoiceOf, type BranchConfirm, type RemoteAsk } from '../newProjectLogic'
import { BaseBranchConfirm } from './BaseBranchConfirm'
import { RemoteConfirm } from './RemoteConfirm'
import { PathHint } from './PathHint'
import { usePathInput } from '../usePathInput'
import { WorkerCountsField } from './WorkerCountsField'
import { DEFAULT_WORKER_COUNTS, parseWorkerCounts, workerCountsInputOf, type WorkerCountsInput } from '@shared/workerCounts'
import { EMPTY_MERGE_CHECKS_FORM, mergeChecksFormOf, mergeChecksOfForm, sameMergeChecks, type MergeChecksForm } from '../mergeChecksLogic'
import { IconPicker } from './IconPicker'
import { CheckSwitches } from './CheckSetupPanel'
import { DEFAULT_CHECK_SWITCHES } from '@shared/checkSetup'
import { MergeChecksEditor } from './MergeChecksEditor'
import { ReleaseBranchSelect } from './ReleaseBranchSelect'
import { setupCreateBlock } from '../setupAssistantLogic'
import { Markdown } from './Markdown'
import { SetupTrustCard } from './SetupTrustCard'

/** 仓库未信任时「创建项目」禁用的原因（悬停与按钮旁都显示） */
const TRUST_BLOCK = '仓库还没有被 Claude Code 信任：请先点聊天里「去信任」卡片上的按钮确认'

const LEVELS = [1, 2, 3, 4, 5] as const

interface Props {
  /** 从手动表单切过来时带上的仓库路径 */
  initialRepoPath: string
  /** 切到手动表单（带上已选的仓库） */
  onManual: (repoPath: string) => void
}

/**
 * 建项目助手（D-96 场景一，TK-472 / TK-478）：选仓库 → 左边和临时 claude 聊天、右边实时预览（可逐条修改）→ 一次性创建项目
 * （点按钮，或在对话里让助手创建）。随时可切到手动表单；取消 / 切走 / 关闭窗口都会结束助手、丢弃草案。
 */
export function SetupAssistant({ initialRepoPath, onManual }: Props): React.JSX.Element {
  const closeNewProject = useStore((s) => s.closeNewProject)
  const hasProject = useStore((s) => s.currentSlug !== null)
  const [repoInput, setRepoInput] = useState(initialRepoPath)
  const inputPath = usePathInput(repoInput)
  const [repo, setRepo] = useState<string | null>(null)
  const [session, setSession] = useState<SetupAssistantStartResult | null>(null)
  const [draft, setDraft] = useState<SetupDraft | null>(null)
  const [chat, setChat] = useState<ChatState>(emptyChat)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 仓库信任状态（TK-490）：unknown = 还没检查；seenUntrusted = 出现过未信任（之后通过时卡片收起成「已信任 ✓」）
  const [trust, setTrust] = useState<'unknown' | 'needed' | 'ok'>('unknown')
  const [seenUntrusted, setSeenUntrusted] = useState(false)
  const blockingProps = useRestartBlocker('setup-assistant', repo !== null || busy)

  const pick = async (): Promise<void> => {
    try {
      const dir = await window.flagship.pickDirectory()
      if (dir) setRepoInput(dir)
    } catch (e) {
      setError(`选择目录失败：${errMsg(e)}`)
    }
  }

  /** 新建空仓库：选一个目录，初始化 git 并做空的初始提交（与预检的「初始化仓库」修复相同） */
  const createEmptyRepo = async (): Promise<void> => {
    setError(null)
    try {
      const dir = await window.flagship.pickDirectory()
      if (!dir) return
      setBusy(true)
      const worktreeRoot = await window.flagship.defaultWorktreeRoot(setupSlugOf('', dir))
      await window.flagship.projectApplyFixes({ repoPath: dir, mainBranch: 'main', worktreeRoot, name: baseName(dir), fixes: ['initRepo'] })
      setRepoInput(dir)
    } catch (e) {
      setError(`新建空仓库失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  // 选好仓库：启动助手；离开（取消 / 切到手动表单 / 新建页被关掉）时结束它，已创建完成的再停一次也无妨
  useEffect(() => {
    if (repo === null) return
    const api = window.flagship
    let id: string | undefined
    let disposed = false
    // start 返回前推送的事件已包含在返回的聊天记录里：拿到编号前的推送一律忽略
    const unChat = api.onSetupAssistantChat((sid, ev) => {
      if (sid === id) setChat((c) => applyChatEvent(c, ev))
    })
    const unDraft = api.onSetupAssistantDraft((sid, d) => {
      // 按 rev 取较新的（用户刚改过的不会被旧推送覆盖）
      if (sid !== id) return
      setDraft((cur) => (cur && cur.rev > d.rev ? cur : d))
      setError(null) // 助手改了草案：之前预览区操作留下的错误提示已过时
    })
    const unTrust = api.onSetupAssistantTrust((sid, st) => {
      if (sid !== id) return
      setTrust(st.trusted ? 'ok' : 'needed')
      if (!st.trusted) setSeenUntrusted(true)
    })
    api
      .setupAssistantStart(repo)
      .then((r) => {
        id = r.id
        if (disposed) {
          void api.setupAssistantStop(r.id).catch(() => undefined)
          return
        }
        setSession(r)
        setDraft(r.draft)
        setChat(r.chat)
      })
      .catch((e: unknown) => {
        if (!disposed) setError(`启动建项目助手失败：${errMsg(e)}`)
      })
    return () => {
      disposed = true
      unChat()
      unDraft()
      unTrust()
      if (id) void api.setupAssistantStop(id).catch(() => undefined)
    }
  }, [repo])

  const cancel = (): void => {
    closeNewProject()
  }

  const toManual = (): void => {
    // 还没开始时带原文过去；开始之后带当前（可能换过的）仓库目录
    onManual(repo === null ? repoInput.trim() : repoNow)
  }

  // 对话里 / 预览区换过仓库目录（TK-481）：以草案里的为准（repo 只是启动时选的，改它会重启助手）
  const repoNow = draft?.settings.repoPath ?? repo ?? ''

  const sessionId = session?.id
  const recheckTrust = async (): Promise<boolean> => {
    if (!sessionId) return false
    const st = await window.flagship.setupAssistantCheckTrust(sessionId)
    setTrust(st.trusted ? 'ok' : 'needed')
    if (!st.trusted) setSeenUntrusted(true)
    return st.trusted
  }
  // 进入助手时、对话里 / 预览区换仓库目录后各检查一次（创建被拦下时主进程会推送，见上面的 onSetupAssistantTrust）
  useEffect(() => {
    if (!sessionId) return
    window.flagship.setupAssistantCheckTrust(sessionId).then((st) => {
      setTrust(st.trusted ? 'ok' : 'needed')
      if (!st.trusted) setSeenUntrusted(true)
    }).catch(() => undefined)
  }, [sessionId, repoNow])
  const trustCard = trust === 'needed' || (trust === 'ok' && seenUntrusted) ? <SetupTrustCard key={repoNow} repoPath={repoNow} state={trust === 'needed' ? 'needed' : 'ok'} onRecheck={recheckTrust} /> : null

  if (repo === null) {
    return (
      <div className="new-project setup-assistant setup-pick" data-testid="setup-assistant" {...blockingProps}>
        <h2>新项目 · 建项目助手</h2>
        <p className="hint">选一个 git 仓库，助手会先读一读仓库，再和你确认项目名称、主工作分支和目标，并在右侧预览里拟好需求初稿（D-1）和首批讨论 / 任务。确认无误后在对话里说「创建项目」或点按钮即可。</p>
        <label>
          <span>仓库路径</span>
          <div className="row">
            <input autoFocus value={repoInput} onChange={(e) => setRepoInput(e.target.value)} placeholder="~/projects/demo" data-testid="setup-repo-input" disabled={busy} />
            <button type="button" className="btn" onClick={() => void pick()} disabled={busy}>
              选择…
            </button>
            <button type="button" className="btn" onClick={() => void createEmptyRepo()} disabled={busy} title="选一个空目录，初始化为 git 仓库">
              新建空仓库…
            </button>
          </div>
          <PathHint input={repoInput} resolved={inputPath} testId="setup-repo-resolved" />
        </label>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={!inputPath.path || busy} onClick={() => setRepo(inputPath.path)} data-testid="setup-start">
            开始
          </button>
          <button type="button" className="btn" onClick={closeNewProject} disabled={busy}>
            {hasProject ? '取消' : '返回'}
          </button>
          <button type="button" className="btn link" onClick={toManual} data-testid="setup-manual">
            改用手动表单
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="setup-assistant setup-main" data-testid="setup-assistant" data-setup-id={session?.id ?? ''} {...blockingProps}>
      <div className="setup-head row">
        <h2>新项目 · 建项目助手</h2>
        <code className="setup-repo" title={repoNow} data-testid="setup-repo">
          {repoNow}
        </code>
        <span className="spacer" />
        <button type="button" className="btn link" onClick={toManual} data-testid="setup-manual">
          改用手动表单
        </button>
      </div>
      <div className="setup-body">
        <SetupChat chat={chat} trustCard={trustCard} ready={session !== null} onSend={(text) => session && window.flagship.setupAssistantSend(session.id, text).catch((e: unknown) => setError(`发送失败：${errMsg(e)}`))} />
        <SetupPreview repoPath={repoNow} trustBlock={trust === 'needed' ? TRUST_BLOCK : null} session={session} draft={draft} setDraft={setDraft} error={error} setError={setError} onCancel={cancel} cancelLabel={hasProject ? '取消' : '返回'} />
      </div>
    </div>
  )
}

/** 聊天框：开场介绍（固定文字 + 可点击示例）、消息气泡（助手回复按 Markdown 渲染、流式追加）、状态行、多行输入框 */
function SetupChat({ chat, trustCard, ready, onSend }: { chat: ChatState; trustCard: React.ReactNode; ready: boolean; onSend: (text: string) => unknown }): React.JSX.Element {
  const [input, setInput] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const lastText = chat.messages.at(-1)?.text ?? ''
  const hasTrustCard = trustCard !== null

  // 新消息 / 流式追加时跟到底部（用户往上翻看时不打扰）
  useEffect(() => {
    const el = listRef.current
    if (el && atBottom.current) el.scrollTop = el.scrollHeight
  }, [chat.messages.length, lastText, chat.status, hasTrustCard])

  const send = (text: string): void => {
    const t = text.trim()
    if (!ready || t === '') return
    onSend(t)
    setInput('')
    atBottom.current = true
  }

  return (
    <section className="setup-chat" data-testid="setup-chat">
      <div
        className="setup-chat-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        <div className="setup-msg assistant intro" data-testid="setup-intro">
          <Markdown>{SETUP_INTRO}</Markdown>
          <div className="setup-examples">
            {SETUP_EXAMPLES.map((ex) => (
              <button key={ex} type="button" className="btn small setup-example" disabled={!ready} onClick={() => send(ex)} data-testid="setup-example">
                {ex}
              </button>
            ))}
          </div>
        </div>
        {chat.messages.map((m) => (
          <div key={m.id} className={`setup-msg ${m.role}`} data-testid={`setup-msg-${m.role}`}>
            {m.role === 'assistant' ? <Markdown>{m.text}</Markdown> : <p>{m.text}</p>}
          </div>
        ))}
        {trustCard}
        {(chat.busy || !ready) && (
          <p className="setup-status" data-testid="setup-status">
            <span className="setup-dots" aria-hidden="true" />
            {ready ? (chat.status ?? '正在思考…') : '助手启动中…'}
          </p>
        )}
        {chat.error && (
          <p className="field-error setup-chat-error" data-testid="setup-chat-error">
            {chat.error}
          </p>
        )}
      </div>
      <div className="setup-input">
        <textarea
          rows={3}
          value={input}
          placeholder={ready ? '和助手说点什么…（Enter 发送，Shift+Enter 换行）' : '助手启动中…'}
          disabled={!ready}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              send(input)
            }
          }}
          data-testid="setup-input"
        />
        <button type="button" className="btn primary" disabled={!ready || input.trim() === ''} onClick={() => send(input)} data-testid="setup-send">
          发送
        </button>
      </div>
    </section>
  )
}

interface PreviewProps {
  repoPath: string
  /** 仓库未被 Claude Code 信任时「创建项目」禁用的原因（TK-490）；null = 不拦 */
  trustBlock: string | null
  session: SetupAssistantStartResult | null
  draft: SetupDraft | null
  setDraft: (d: SetupDraft) => void
  error: string | null
  setError: (m: string | null) => void
  onCancel: () => void
  cancelLabel: string
}

function SetupPreview({ repoPath, trustBlock, session, draft, setDraft, error, setError, onCancel, cancelLabel }: PreviewProps): React.JSX.Element {
  const [submitting, setSubmitting] = useState(false)
  const [confirmBranch, setConfirmBranch] = useState<BranchConfirm | null>(null)
  const [askRemote, setAskRemote] = useState<RemoteAsk | null>(null)
  /** 这次创建里已经选过的（远端、按上次拉取的结果继续、基线分支） */
  const picked = useRef<Parameters<typeof window.flagship.setupAssistantCreate>[1]>({})
  const [switching, setSwitching] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [defaultRoot, setDefaultRoot] = useState('')
  // 目录输入框里正在改的原文：下方显示解析结果（TK-595）
  const [repoText, setRepoText] = useState<string | null>(null)
  const [rootText, setRootText] = useState<string | null>(null)
  const repoTyped = usePathInput(repoText ?? '')
  const rootTyped = usePathInput(rootText ?? '')
  const slug = setupSlugOf(draft?.settings.name ?? '', repoPath, draft?.settings.slug)
  const staticProfiles = Object.keys(useStore((st) => st.settings?.settings.modelProfiles) ?? {})
  const smartProfiles = Object.keys(useStore((st) => st.settings?.settings.smartProfiles) ?? {})
  const profileNames = [...staticProfiles, ...smartProfiles]
  const defaultProfile = useStore((st) => st.settings?.settings.defaultModelProfile)
  const defaultProfileOk = defaultProfile !== undefined && profileNames.includes(defaultProfile)
  const profile = profileChoiceOf(draft?.settings.modelProfile ?? '', profileNames, defaultProfile)
  const st = draft?.settings
  const hasAdvanced = !!st && (st.slug !== undefined || st.releaseBranch !== undefined || st.modelProfile !== undefined || st.icon !== undefined || st.worktreeRoot !== undefined || st.worktreeSetup !== undefined || st.mergeChecks !== undefined || hasExtraSettings(st))
  // 仓库项目设置文件（TK-23）：仍与文件一致的字段标「仓库文件」，改过的不再标
  const fromRepo = new Set<string>(repoFileFields(draft))
  const tag = (k: string): React.JSX.Element | null =>
    fromRepo.has(k) ? (
      <span className="repo-tag" title={`来自仓库的项目设置文件 ${draft?.repoFile?.path ?? ''}`} data-testid="setup-from-repo">
        仓库文件
      </span>
    ) : null

  // 默认 worktree 根目录按标识计算，显示在输入框里作为占位
  useEffect(() => {
    let live = true
    window.flagship
      .defaultWorktreeRoot(slug)
      .then((r) => live && setDefaultRoot(r))
      .catch(() => live && setDefaultRoot(''))
    return () => {
      live = false
    }
  }, [slug])

  const apply = async (op: DraftOp): Promise<boolean> => {
    if (!session) return false
    try {
      setDraft(await window.flagship.setupAssistantApply(session.id, op))
      setError(null)
      return true
    } catch (e) {
      setError(errMsg(e))
      return false
    }
  }

  const patchSettings = (patch: SetupSettingsPatch): Promise<boolean> => apply({ op: 'settings', patch })

  /** 换仓库目录（预览区与对话里走同一条服务端路径：先预检，通过才重启助手） */
  const applyRepo = async (path: string): Promise<boolean> => {
    setSwitching(true)
    try {
      return await patchSettings({ repoPath: path })
    } finally {
      setSwitching(false)
    }
  }

  /** 预览区手填的目录同样支持 ~、环境变量和转义（TK-595） */
  const commitPath = async (input: string, apply: (path: string) => Promise<boolean>): Promise<boolean | 'keep'> => {
    if (input.trim() === '') return apply('')
    const r = await window.flagship.resolvePathInput(input)
    if (r.ok) return apply(r.path)
    return 'keep'
  }

  const pickRepo = async (): Promise<void> => {
    try {
      const dir = await window.flagship.pickDirectory()
      if (dir) await applyRepo(dir)
    } catch (e) {
      setError(`选择目录失败：${errMsg(e)}`)
    }
  }

  // 各档 worker 数量（TK-619）：输入中的原文；合法才写进草案，不合法时不能创建
  const [workersText, setWorkersText] = useState<WorkerCountsInput | null>(null)
  const workers = workersText ?? workerCountsInputOf(draft?.settings.workers ?? DEFAULT_WORKER_COUNTS)
  const parsedWorkers = parseWorkerCounts(workers)
  const changeWorkers = (v: WorkerCountsInput): void => {
    setWorkersText(v)
    const r = parseWorkerCounts(v)
    if (r.ok) void patchSettings({ workers: r.value })
  }

  const block = submitting ? null : (trustBlock ?? (parsedWorkers.ok ? setupCreateBlock(draft, slug) : parsedWorkers.error))

  const create = async (pick?: { createMainBranchFrom?: string; remote?: string; lastFetch?: string[] }): Promise<void> => {
    if (!draft || !session || block || submitting) return
    setSubmitting(true)
    setError(null)
    setConfirmBranch(null)
    setAskRemote(null)
    picked.current = pick ? { ...picked.current, ...pick } : {}
    try {
      // 主进程按草案拼配置并创建（与助手的 setup_create 同一条路径）；成功后由 onProjectChanged 推送切换到新项目
      const result = await window.flagship.setupAssistantCreate(session.id, picked.current)
      const next = nextFormState(result)
      if (next.kind === 'confirmBranch') setConfirmBranch({ branch: next.branch, branches: next.branches, ...(next.suggested !== undefined ? { suggested: next.suggested } : {}) })
      else if (next.kind === 'askRemote') setAskRemote(next.ask)
      else if (next.kind === 'error') setError(next.message)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setSubmitting(false)
    }
  }

  const disabled = !draft || submitting
  return (
    <section className="setup-preview" data-testid="setup-preview">
      <h3>预览</h3>
      {draft?.repoFile && (
        <p className="repo-prefill-note" role="status" data-testid="setup-repo-prefill">
          <span>
            {repoSettingsNotice(draft.repoFile.path, draft.repoFile.savedAt)}
            {draft.repoFile.skipped.length > 0 && `。${draft.repoFile.skipped.join('；')}`}
          </span>
        </p>
      )}
      {!draft ? (
        <p className="empty-hint">助手启动中…</p>
      ) : (
        <div className="setup-preview-scroll">
          <div className="setup-settings">
            <label>
              <span>仓库目录（改它会在新目录重启助手，需通过预检：git 主仓库、有提交）</span>
              <div className="row">
                <DraftField bare value={draft.settings.repoPath ?? repoPath} disabled={disabled || switching} testId="setup-repo-path" onText={setRepoText} onCommit={(v) => commitPath(v, applyRepo)} />
                <button type="button" className="btn" disabled={disabled || switching} onClick={() => void pickRepo()} data-testid="setup-repo-pick">
                  选择目录…
                </button>
              </div>
              <PathHint input={repoText ?? ''} resolved={repoTyped} testId="setup-repo-path-resolved" />
              {switching && <em className="hint">正在校验并切换仓库…</em>}
            </label>
            <DraftField label="项目名称" tag={tag('name')} value={draft.settings.name} disabled={disabled} testId="setup-name" onCommit={(name) => patchSettings({ name })} />
            <DraftField
              label="主工作分支（必须确认）"
              value={draft.settings.mainBranch}
              placeholder="还没确认，例如 develop"
              disabled={disabled}
              testId="setup-main-branch"
              onCommit={(mainBranch) => patchSettings({ mainBranch })}
            />
            {draft.settings.sessions === undefined && <WorkerCountsField value={workers} onChange={changeWorkers} disabled={disabled} />}
            <DraftField label="项目目标" tag={tag('goal')} value={draft.settings.goal} multiline rows={2} disabled={disabled} testId="setup-goal" onCommit={(goal) => patchSettings({ goal })} />
            <details className="advanced-step" data-testid="setup-advanced" open={advancedOpen || hasAdvanced} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
              <summary>高级选项（默认值即可，也可以让助手改）</summary>
              <div className="setup-settings">
                <DraftField label="标识（slug，空 = 按名称自动生成）" value={draft.settings.slug ?? ''} placeholder={slug} disabled={disabled} testId="setup-slug" onCommit={(v) => patchSettings({ slug: v })} />
                <label>
                  <span>发布分支（留空 = 与主工作分支相同）{tag('releaseBranch')}</span>
                  <ReleaseBranchSelect repoPath={repoPath} value={draft.settings.releaseBranch ?? ''} onChange={(releaseBranch) => void patchSettings({ releaseBranch })} disabled={disabled} />
                </label>
                <label>
                  <span>模型 Profile{tag('modelProfile')}</span>
                  <select value={profile} onChange={(e) => void patchSettings({ modelProfile: e.target.value })} disabled={disabled || profileNames.length === 0} data-testid="setup-model-profile">
                    <option value={USE_DEFAULT} disabled={!defaultProfileOk}>
                      {defaultProfileOptionText(defaultProfile)}
                    </option>
                    {staticProfiles.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                    {smartProfiles.map((n) => (
                      <option key={n} value={n}>
                        {n}（智能）
                      </option>
                    ))}
                  </select>
                </label>
                <div className="field">
                  <span className="field-head">
                    项目图标（选填，不选则自动生成）
                    {tag('icon')}
                  </span>
                  <IconPicker slug={slug} name={draft.settings.name} repoPath={repoPath} value={draft.settings.icon} onChange={(icon) => void patchSettings({ icon: icon ?? null })} disabled={disabled} />
                </div>
                <DraftField label="worktree 根目录（留空 = 默认）" value={draft.settings.worktreeRoot ?? ''} placeholder={defaultRoot} disabled={disabled} testId="setup-worktree-root" onText={setRootText} onCommit={(v) => commitPath(v, (worktreeRoot) => patchSettings({ worktreeRoot }))} />
                <PathHint input={rootText ?? ''} resolved={rootTyped} testId="setup-worktree-root-resolved" />
                <DraftField
                  label="worktree 初始化命令（选填）"
                  value={draft.settings.worktreeSetup ?? ''}
                  placeholder="例如 ./scripts/bootstrap.sh"
                  tag={tag('worktreeSetup')}
                  disabled={disabled}
                  testId="setup-worktree-setup"
                  onCommit={(v) => patchSettings({ worktreeSetup: v })}
                />
                <div className="field">
                  <span className="field-head">检查</span>
                  {draft.settings.mergeChecksSummary !== undefined && (
                    <p className="agent-summary" data-testid="setup-checks-summary">
                      {draft.settings.mergeChecksSummary}
                    </p>
                  )}
                  <CheckSwitches cfg={draft.settings.mergeChecks ? { mergeChecks: draft.settings.mergeChecks } : {}} value={draft.settings.checkSwitches ?? DEFAULT_CHECK_SWITCHES} onChange={(checkSwitches) => void patchSettings({ checkSwitches })} disabled={disabled} />
                </div>
                <DraftMergeChecks key={JSON.stringify(draft.settings.mergeChecks ?? null)} value={draft.settings.mergeChecks} disabled={disabled} onCommit={(mergeChecks) => patchSettings({ mergeChecks })} tag={tag('mergeChecks')} />
                {hasExtraSettings(draft.settings) && <ExtraSettings settings={draft.settings} tag={tag} />}
              </div>
            </details>
          </div>
          <DraftField label="D-1 需求初稿（Markdown）" value={draft.requirement} multiline rows={6} placeholder="（空：D-1 用项目目标）" disabled={disabled} testId="setup-requirement" onCommit={(text) => apply({ op: 'requirement', text })} />
          <h4>首批讨论（{draft.discussions.length}）</h4>
          {draft.discussions.length === 0 && <p className="empty-hint">（无）</p>}
          {draft.discussions.map((d) => (
            <DraftItem key={d.key} kind="discussion" item={d} disabled={disabled} onSave={(v) => apply({ op: 'discussion', key: d.key, title: v.title, body: v.body })} onRemove={() => apply({ op: 'remove', key: d.key })} />
          ))}
          <h4>首批任务（{draft.tasks.length}）</h4>
          {draft.tasks.length === 0 && <p className="empty-hint">（无）</p>}
          {draft.tasks.map((t) => (
            <DraftItem
              key={t.key}
              kind="task"
              item={t}
              disabled={disabled}
              onSave={(v) => apply({ op: 'task', key: t.key, title: v.title, body: v.body, priority: v.priority, level: v.level })}
              onRemove={() => apply({ op: 'remove', key: t.key })}
            />
          ))}
        </div>
      )}
      {confirmBranch && <BaseBranchConfirm confirm={confirmBranch} submitting={submitting} onConfirm={(base) => void create({ createMainBranchFrom: base })} onCancel={() => setConfirmBranch(null)} />}
      {askRemote && <RemoteConfirm ask={askRemote} submitting={submitting} onPick={(o) => void create(o)} onCancel={() => setAskRemote(null)} />}
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <div className="row actions">
        <button type="button" className="btn primary" disabled={block !== null || submitting} title={block ?? undefined} onClick={() => void create()} data-testid="setup-create">
          {submitting ? '创建中…（校验仓库并启动会话）' : '创建项目'}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={submitting} data-testid="setup-cancel">
          {cancelLabel}
        </button>
        {block && <span className="field-error">{block}</span>}
      </div>
    </section>
  )
}

/** 预览里的单个字段：编辑中保留本地内容，失焦时提交；不在编辑时跟随草案（助手可能改了它） */
function DraftField(props: { label?: string; bare?: boolean; value: string; onCommit: (v: string) => Promise<boolean | 'keep'>; onText?: (text: string | null) => void; multiline?: boolean; rows?: number; placeholder?: string; disabled: boolean; testId: string; tag?: React.JSX.Element | null }): React.JSX.Element {
  const [text, setDraftText] = useState<string | null>(null)
  const setText = (v: string | null): void => {
    setDraftText(v)
    props.onText?.(v)
  }
  const shown = text ?? props.value
  const commit = async (): Promise<void> => {
    // 'keep'：原文解析不了，留在输入框里让用户改
    if (text !== null && text !== props.value && (await props.onCommit(text)) === 'keep') return
    setText(null)
  }
  const common = {
    value: shown,
    placeholder: props.placeholder,
    disabled: props.disabled,
    'data-testid': props.testId,
    onFocus: () => setText(text ?? props.value),
    onBlur: () => void commit()
  }
  const control = props.multiline ? <textarea rows={props.rows ?? 3} {...common} onChange={(e) => setText(e.target.value)} /> : <input {...common} onChange={(e) => setText(e.target.value)} />
  if (props.bare) return control
  return (
    <label>
      <span>
        {props.label}
        {props.tag}
      </span>
      {control}
    </label>
  )
}

/** 草案里有没有「其余项目设置」（主题色 / Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表）。 */
function hasExtraSettings(s: SetupDraft['settings'] | undefined): boolean {
  return !!s && (s.themeColor !== undefined || s.artifactDir !== undefined || s.extraPrompts !== undefined || s.autoHibernate !== undefined || s.sessions !== undefined)
}

/**
 * 其余项目设置（TK-23）：只读摘要。这些字段表单式的新建项目里没有，只来自仓库的项目设置文件或助手按用户要求填的；
 * 要改可以告诉助手，或创建后在项目设置里改。
 */
function ExtraSettings({ settings, tag }: { settings: SetupDraft['settings']; tag: (k: string) => React.JSX.Element | null }): React.JSX.Element {
  const row = (label: string, key: string, content: React.ReactNode): React.JSX.Element => (
    <div className="setup-extra-row">
      <span>
        {label}
        {tag(key)}
      </span>
      <div>{content}</div>
    </div>
  )
  return (
    <div className="setup-extra-settings" data-testid="setup-extra-settings">
      <em className="hint">其余项目设置（来自仓库的项目设置文件，或助手按你的要求填的；要改可以告诉助手，或创建后在项目设置里改）</em>
      {settings.themeColor !== undefined && row('主题色', 'themeColor', <><i className="theme-swatch" style={{ background: settings.themeColor }} />{settings.themeColor}</>)}
      {settings.artifactDir !== undefined && row('Artifact 目录', 'artifactDir', <code>{settings.artifactDir}</code>)}
      {settings.extraPrompts !== undefined && row('附加提示词', 'extraPrompts', Object.keys(settings.extraPrompts).join('、'))}
      {settings.autoHibernate !== undefined && row('自动休眠', 'autoHibernate', describeAutoHibernate(settings.autoHibernate))}
      {settings.sessions !== undefined && row(`会话（${settings.sessions.length}）`, 'sessions', <ul>{settings.sessions.map((s) => <li key={s.role}>{describeSession(s)}</li>)}</ul>)}
    </div>
  )
}

/** 合并前检查：本地编辑表单，焦点离开时校验并提交（中途不合法不打扰助手 / 草案）；草案里的值变了（助手改了）时由调用方换 key 重置表单 */
function DraftMergeChecks({ value, disabled, onCommit, tag }: { value: SetupDraft['settings']['mergeChecks']; disabled: boolean; onCommit: (v: NonNullable<SetupDraft['settings']['mergeChecks']> | null) => Promise<boolean>; tag?: React.JSX.Element | null }): React.JSX.Element {
  const [form, setForm] = useState<MergeChecksForm>(() => mergeChecksFormOf(value))
  const [error, setError] = useState<string | null>(null)
  const commit = (): void => {
    const r = mergeChecksOfForm(form)
    if (!r.ok) {
      setError(r.error)
      return
    }
    setError(null)
    if (!sameMergeChecks(r.value, value)) void onCommit(r.value ?? null)
  }
  return (
    <details className="field merge-checks-step" data-testid="setup-merge-checks" onBlur={commit}>
      <summary className="field-head">检查命令（选填）{tag}</summary>
      <em className="hint">填了就直接用，不再由 Architect 配置。离开输入框时保存。</em>
      <MergeChecksEditor value={form ?? EMPTY_MERGE_CHECKS_FORM} onChange={setForm} disabled={disabled} />
      {error && <em className="field-error">{error}</em>}
    </details>
  )
}

interface ItemValue {
  title: string
  body: string
  priority?: Priority
  level?: number
}

/** 一条讨论 / 任务草案：查看 / 编辑 / 删除 */
function DraftItem({ kind, item, disabled, onSave, onRemove }: { kind: 'discussion' | 'task'; item: ItemValue & { key: string }; disabled: boolean; onSave: (v: ItemValue) => Promise<boolean>; onRemove: () => Promise<boolean> }): React.JSX.Element {
  const [edit, setEdit] = useState<ItemValue | null>(null)
  const [open, setOpen] = useState(false)
  const testId = kind === 'task' ? 'setup-task' : 'setup-discussion'
  if (edit) {
    return (
      <div className="setup-item editing" data-testid={testId} data-key={item.key}>
        <input value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} data-testid="setup-item-title" aria-label="标题" />
        <textarea rows={6} value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} data-testid="setup-item-body" aria-label="正文" />
        {kind === 'task' && (
          <div className="row">
            <select value={edit.priority} onChange={(e) => setEdit({ ...edit, priority: e.target.value as Priority })} aria-label="优先级" data-testid="setup-item-priority">
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
            <select value={edit.level} onChange={(e) => setEdit({ ...edit, level: Number(e.target.value) })} aria-label="级别" data-testid="setup-item-level">
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  L{l}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="row actions">
          <button type="button" className="btn primary small" disabled={disabled} onClick={() => void onSave(edit).then((ok) => ok && setEdit(null))}>
            保存
          </button>
          <button type="button" className="btn small" onClick={() => setEdit(null)}>
            取消
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="setup-item" data-testid={testId} data-key={item.key}>
      <div className="row setup-item-head">
        <button type="button" className="btn link setup-item-title" onClick={() => setOpen((o) => !o)} title={open ? '收起正文' : '展开正文'}>
          {item.title}
        </button>
        {kind === 'task' && (
          <span className="setup-item-meta">
            {item.priority} · L{item.level}
          </span>
        )}
        <button type="button" className="btn small" disabled={disabled} onClick={() => setEdit({ title: item.title, body: item.body, priority: item.priority, level: item.level })} data-testid="setup-item-edit">
          编辑
        </button>
        <button type="button" className="btn small" disabled={disabled} onClick={() => void onRemove()} data-testid="setup-item-remove">
          删除
        </button>
      </div>
      {open && <pre className="setup-item-body">{item.body || '（无正文）'}</pre>}
    </div>
  )
}
