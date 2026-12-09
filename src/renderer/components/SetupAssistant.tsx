import { useEffect, useRef, useState } from 'react'
import type { Priority } from '@shared/types'
import type { DraftOp, SetupAssistantStartResult, SetupDraft } from '@shared/setupDraft'
import { PRIORITIES } from '@shared/setupDraft'
import { applyChatEvent, emptyChat, SETUP_EXAMPLES, SETUP_INTRO, type ChatState } from '@shared/setupChat'
import { baseName, setupSlugOf } from '@shared/projectDefaults'
import { useStore } from '../store'
import { useRestartBlocker } from '../useRestartBlocker'
import { errMsg, nextFormState } from '../newProjectLogic'
import { setupCreateBlock } from '../setupAssistantLogic'
import { Markdown } from './Markdown'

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
  const [repo, setRepo] = useState<string | null>(null)
  const [session, setSession] = useState<SetupAssistantStartResult | null>(null)
  const [draft, setDraft] = useState<SetupDraft | null>(null)
  const [chat, setChat] = useState<ChatState>(emptyChat)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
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
      if (sid === id) setDraft((cur) => (cur && cur.rev > d.rev ? cur : d))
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
      if (id) void api.setupAssistantStop(id).catch(() => undefined)
    }
  }, [repo])

  const cancel = (): void => {
    closeNewProject()
  }

  const toManual = (): void => {
    onManual(repo ?? repoInput.trim())
  }

  if (repo === null) {
    return (
      <div className="new-project setup-assistant setup-pick" data-testid="setup-assistant" {...blockingProps}>
        <h2>新项目 · 建项目助手</h2>
        <p className="hint">选一个 git 仓库，助手会先读一读仓库，再和你确认项目名称、主工作分支和目标，并在右侧预览里拟好需求初稿（D-1）和首批讨论 / 任务。确认无误后在对话里说「创建项目」或点按钮即可。</p>
        <label>
          <span>仓库路径</span>
          <div className="row">
            <input autoFocus value={repoInput} onChange={(e) => setRepoInput(e.target.value)} placeholder="/path/to/repo" data-testid="setup-repo-input" disabled={busy} />
            <button type="button" className="btn" onClick={() => void pick()} disabled={busy}>
              选择…
            </button>
            <button type="button" className="btn" onClick={() => void createEmptyRepo()} disabled={busy} title="选一个空目录，初始化为 git 仓库">
              新建空仓库…
            </button>
          </div>
        </label>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="row actions">
          <button type="button" className="btn primary" disabled={repoInput.trim() === '' || busy} onClick={() => setRepo(repoInput.trim())} data-testid="setup-start">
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
        <code className="setup-repo" title={repo}>
          {repo}
        </code>
        <span className="spacer" />
        <button type="button" className="btn link" onClick={toManual} data-testid="setup-manual">
          改用手动表单
        </button>
      </div>
      <div className="setup-body">
        <SetupChat chat={chat} ready={session !== null} onSend={(text) => session && window.flagship.setupAssistantSend(session.id, text).catch((e: unknown) => setError(`发送失败：${errMsg(e)}`))} />
        <SetupPreview repoPath={repo} session={session} draft={draft} setDraft={setDraft} error={error} setError={setError} onCancel={cancel} cancelLabel={hasProject ? '取消' : '返回'} />
      </div>
    </div>
  )
}

/** 聊天框：开场介绍（固定文字 + 可点击示例）、消息气泡（助手回复按 Markdown 渲染、流式追加）、状态行、多行输入框 */
function SetupChat({ chat, ready, onSend }: { chat: ChatState; ready: boolean; onSend: (text: string) => unknown }): React.JSX.Element {
  const [input, setInput] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const lastText = chat.messages.at(-1)?.text ?? ''

  // 新消息 / 流式追加时跟到底部（用户往上翻看时不打扰）
  useEffect(() => {
    const el = listRef.current
    if (el && atBottom.current) el.scrollTop = el.scrollHeight
  }, [chat.messages.length, lastText, chat.status])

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
          <div key={m.id} className={`setup-msg ${m.role}`} data-testid={m.role === 'user' ? 'setup-msg-user' : 'setup-msg-assistant'}>
            {m.role === 'assistant' ? <Markdown>{m.text}</Markdown> : <p>{m.text}</p>}
          </div>
        ))}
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
  session: SetupAssistantStartResult | null
  draft: SetupDraft | null
  setDraft: (d: SetupDraft) => void
  error: string | null
  setError: (m: string | null) => void
  onCancel: () => void
  cancelLabel: string
}

function SetupPreview({ repoPath, session, draft, setDraft, error, setError, onCancel, cancelLabel }: PreviewProps): React.JSX.Element {
  const [submitting, setSubmitting] = useState(false)
  const [confirmBranch, setConfirmBranch] = useState<string | null>(null)
  const slug = setupSlugOf(draft?.settings.name ?? '', repoPath, draft?.settings.slug)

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

  const block = submitting ? null : setupCreateBlock(draft, slug)

  const create = async (createBranch: boolean): Promise<void> => {
    if (!draft || !session || block || submitting) return
    setSubmitting(true)
    setError(null)
    setConfirmBranch(null)
    try {
      // 主进程按草案拼配置并创建（与助手的 setup_create 同一条路径）；成功后由 onProjectChanged 推送切换到新项目
      const result = await window.flagship.setupAssistantCreate(session.id, createBranch ? { createMainBranchFrom: 'main' } : {})
      const next = nextFormState(result)
      if (next.kind === 'confirmBranch') setConfirmBranch(next.branch)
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
      {!draft ? (
        <p className="empty-hint">助手启动中…</p>
      ) : (
        <div className="setup-preview-scroll">
          <div className="setup-settings">
            <DraftField label="项目名称" value={draft.settings.name} disabled={disabled} testId="setup-name" onCommit={(name) => apply({ op: 'settings', patch: { name } })} />
            <DraftField label="标识（slug）" value={slug} disabled={disabled} testId="setup-slug" onCommit={(v) => apply({ op: 'settings', patch: { slug: v } })} />
            <DraftField
              label="主工作分支（必须确认）"
              value={draft.settings.mainBranch}
              placeholder="还没确认，例如 develop"
              disabled={disabled}
              testId="setup-main-branch"
              onCommit={(mainBranch) => apply({ op: 'settings', patch: { mainBranch } })}
            />
            <DraftField label="项目目标" value={draft.settings.goal} multiline rows={2} disabled={disabled} testId="setup-goal" onCommit={(goal) => apply({ op: 'settings', patch: { goal } })} />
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
      {confirmBranch && (
        <div className="form-error" role="alertdialog">
          <p>
            主工作分支 <code>{confirmBranch}</code> 不存在。是否从 <code>main</code> 创建该分支？
          </p>
          <div className="row actions">
            <button type="button" className="btn primary" onClick={() => void create(true)} disabled={submitting}>
              创建分支并继续
            </button>
            <button type="button" className="btn" onClick={() => setConfirmBranch(null)} disabled={submitting}>
              取消
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <div className="row actions">
        <button type="button" className="btn primary" disabled={block !== null || submitting} onClick={() => void create(false)} data-testid="setup-create">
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
function DraftField(props: { label: string; value: string; onCommit: (v: string) => Promise<boolean>; multiline?: boolean; rows?: number; placeholder?: string; disabled: boolean; testId: string }): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const shown = text ?? props.value
  const commit = async (): Promise<void> => {
    if (text !== null && text !== props.value) await props.onCommit(text)
    setText(null)
  }
  const common = {
    value: shown,
    placeholder: props.placeholder,
    disabled: props.disabled,
    'data-testid': props.testId,
    onFocus: () => setText(props.value),
    onBlur: () => void commit()
  }
  return (
    <label>
      <span>{props.label}</span>
      {props.multiline ? <textarea rows={props.rows ?? 3} {...common} onChange={(e) => setText(e.target.value)} /> : <input {...common} onChange={(e) => setText(e.target.value)} />}
    </label>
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
