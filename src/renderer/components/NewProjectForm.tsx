import { useEffect, useRef, useState } from 'react'
import type { SessionConfig } from '@shared/types'
import { useStore } from '../store'
import { Markdown } from './Markdown'
import { buildProjectConfig, SLUG_RE, slugify, type NewProjectFormValues } from '../newProjectLogic'

export { buildProjectConfig, type NewProjectFormValues } from '../newProjectLogic'

const MODELS = ['haiku', 'sonnet', 'opus']
/** 去掉 Electron 给 invoke 错误加的 "Error invoking remote method '…': XxxError: " 前缀，只留后端原文。 */
const errMsg = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')

export function NewProjectForm(): React.JSX.Element {
  const closeNewProject = useStore((s) => s.closeNewProject)
  const hasProject = useStore((s) => s.currentSlug !== null)

  const [form, setForm] = useState<NewProjectFormValues>({
    name: '',
    slug: '',
    repoPath: '',
    mainBranch: 'main',
    goal: '',
    worktreeRoot: '',
    models: {}
  })
  const [defaults, setDefaults] = useState<SessionConfig[]>([])
  const [slugTouched, setSlugTouched] = useState(false)
  const [rootTouched, setRootTouched] = useState(false)
  const [preview, setPreview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootSeq = useRef(0)

  useEffect(() => {
    window.flagship
      .defaultSessions()
      .then(setDefaults)
      .catch((e: unknown) => setError(`加载默认会话配置失败：${errMsg(e)}`))
  }, [])

  const patch = (p: Partial<NewProjectFormValues>): void => setForm((f) => ({ ...f, ...p }))

  const setName = (name: string): void => patch({ name, ...(slugTouched ? {} : { slug: slugify(name) }) })

  const setRepoPath = (repoPath: string): void => {
    patch({ repoPath })
    if (rootTouched) return
    const seq = ++rootSeq.current
    if (repoPath.trim() === '') {
      patch({ worktreeRoot: '' })
      return
    }
    window.flagship
      .defaultWorktreeRoot(repoPath.trim())
      .then((root) => {
        if (seq === rootSeq.current) patch({ worktreeRoot: root })
      })
      .catch((e: unknown) => setError(`计算默认 worktree 目录失败：${errMsg(e)}`))
  }

  const pick = async (): Promise<void> => {
    try {
      const dir = await window.flagship.pickDirectory()
      if (dir) setRepoPath(dir)
    } catch (e) {
      setError(`选择目录失败：${errMsg(e)}`)
    }
  }

  const slugInvalid = form.slug !== '' && !SLUG_RE.test(form.slug)
  const ready =
    defaults.length > 0 &&
    form.name.trim() !== '' &&
    SLUG_RE.test(form.slug) &&
    form.repoPath.trim() !== '' &&
    form.mainBranch.trim() !== '' &&
    form.worktreeRoot.trim() !== ''

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!ready || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      // 成功后由 onProjectChanged 推送切换到新项目并关闭表单。
      await window.flagship.createProject(buildProjectConfig(form, defaults))
    } catch (err) {
      setError(errMsg(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form className="new-project" onSubmit={(e) => void submit(e)}>
      <h2>新项目</h2>
      <label>
        <span>名称</span>
        <input value={form.name} onChange={(e) => setName(e.target.value)} disabled={submitting} placeholder="例如 Flagship" />
      </label>
      <label>
        <span>标识（slug）</span>
        <input
          value={form.slug}
          onChange={(e) => {
            setSlugTouched(true)
            patch({ slug: e.target.value })
          }}
          disabled={submitting}
          aria-invalid={slugInvalid}
        />
        {slugInvalid && <em className="field-error">需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31</em>}
      </label>
      <label>
        <span>仓库路径</span>
        <div className="row">
          <input value={form.repoPath} onChange={(e) => setRepoPath(e.target.value)} disabled={submitting} placeholder="/path/to/repo" />
          <button type="button" className="btn" onClick={() => void pick()} disabled={submitting}>
            选择…
          </button>
        </div>
      </label>
      <label>
        <span>主工作分支</span>
        <input value={form.mainBranch} onChange={(e) => patch({ mainBranch: e.target.value })} disabled={submitting} />
      </label>
      <label>
        <span>Worktree 根目录</span>
        <input
          value={form.worktreeRoot}
          onChange={(e) => {
            setRootTouched(true)
            patch({ worktreeRoot: e.target.value })
          }}
          disabled={submitting}
        />
      </label>
      <div className="field">
        <span className="field-head">
          项目目标（Markdown）
          <button type="button" className="btn small" onClick={() => setPreview((p) => !p)}>
            {preview ? '编辑' : '预览'}
          </button>
        </span>
        {preview ? (
          <div className="goal-preview">{form.goal.trim() ? <Markdown>{form.goal}</Markdown> : <p className="empty-hint">（空）</p>}</div>
        ) : (
          <textarea rows={6} value={form.goal} onChange={(e) => patch({ goal: e.target.value })} disabled={submitting} />
        )}
      </div>
      <fieldset>
        <legend>会话模型</legend>
        {defaults.map((s) => (
          <label key={s.role} className="model-row">
            <span>{s.role}</span>
            <select
              value={form.models[s.role] ?? s.model}
              onChange={(e) => patch({ models: { ...form.models, [s.role]: e.target.value } })}
              disabled={submitting}
            >
              {MODELS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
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
      </div>
    </form>
  )
}
