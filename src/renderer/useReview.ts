import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discussion } from '@shared/types'
import type { ReviewAnchor, ReviewDraft, ReviewMode, ReviewView } from '@shared/review/types'
import { errMsg } from './newProjectLogic'
import { mergeDrafts, submittableDrafts, type PlacedDraft } from './reviewLogic'
import { useStore } from './store'

/** 停止输入多久后保存草稿。 */
const SAVE_DELAY_MS = 400

export interface ReviewState {
  view: ReviewView | undefined
  error: string | null
  drafts: PlacedDraft[]
  /** 点「提交意见」会发出去的按行意见条数 */
  pending: number
  /** 正在编辑的草稿 */
  editing: string | null
  setEditing(id: string | null): void
  /** 用户选的版本与对比方式（内容读回来之前就先反映在控件上） */
  target: { version: number | undefined; mode: ReviewMode }
  /** 看哪一版；undefined = 跟随最新版 */
  show(version: number | undefined, mode: ReviewMode): void
  addDraft(d: { anchor?: Omit<ReviewAnchor, 'code' | 'version'>; threadId?: string }): void
  editDraft(id: string, body: string): void
  finishDraft(id: string): void
  removeDraft(id: string): void
  /** 等所有草稿写入完成（提交前调用） */
  flush(): Promise<void>
  /** 提交成功后清掉本地草稿 */
  reset(): void
}

/** 审查讨论的内容与意见草稿：草稿边写边存到主进程，关窗口、重启 app 后都在。不是审查讨论时什么都不做。 */
export function useReview(d: Discussion): ReviewState {
  const enabled = d.review === true
  const boardRev = useStore((s) => s.boardRev)
  const [target, setTarget] = useState<{ version: number | undefined; mode: ReviewMode }>({ version: undefined, mode: 'base' })
  const [view, setView] = useState<ReviewView | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [local, setLocal] = useState<Record<string, ReviewDraft>>({})
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const [editing, setEditing] = useState<string | null>(null)

  const timers = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; draft: ReviewDraft }>())
  const chain = useRef<Promise<void>>(Promise.resolve())

  /** 按发起顺序写：同一条草稿的先后两次保存不会颠倒。 */
  const run = useCallback((fn: () => Promise<void>): void => {
    chain.current = chain.current.then(fn).catch((e: unknown) => setError(`保存意见草稿失败：${errMsg(e)}`))
  }, [])
  const saveNow = useCallback(
    (draft: ReviewDraft): void => {
      const t = timers.current.get(draft.id)
      if (t) clearTimeout(t.timer)
      timers.current.delete(draft.id)
      run(() => {
        const { id, body, threadId, anchor } = draft
        return window.flagship.reviewSaveDraft(d.id, { id, body, ...(threadId !== undefined ? { threadId } : {}), ...(anchor ? { anchor: { version: anchor.version, path: anchor.path, side: anchor.side, start: anchor.start, end: anchor.end } } : {}) })
      })
    },
    [d.id, run]
  )
  const flush = useCallback(async (): Promise<void> => {
    for (const t of [...timers.current.values()]) saveNow(t.draft)
    await chain.current
  }, [saveNow])
  useEffect(() => () => void flush(), [flush])

  useEffect(() => {
    if (!enabled) return
    let alive = true
    void flush()
      .then(() => window.flagship.reviewView(d.id, target.version, target.mode))
      .then((v) => {
        if (!alive) return
        setView(v)
        setError(null)
      })
      .catch((e: unknown) => alive && setError(`读取改动失败：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [enabled, d.id, boardRev, target, flush])

  const drafts = useMemo(() => (view ? mergeDrafts(view, local, removed) : []), [view, local, removed])

  const editDraft = (id: string, body: string): void => {
    const cur = drafts.find((x) => x.id === id)
    if (!cur) return
    const draft: ReviewDraft = { id, body, ...(cur.anchor ? { anchor: cur.anchor } : {}), ...(cur.threadId !== undefined ? { threadId: cur.threadId } : {}) }
    setLocal((l) => ({ ...l, [id]: draft }))
    const old = timers.current.get(id)
    if (old) clearTimeout(old.timer)
    timers.current.set(id, { draft, timer: setTimeout(() => saveNow(draft), SAVE_DELAY_MS) })
  }
  const removeDraft = (id: string): void => {
    const t = timers.current.get(id)
    if (t) clearTimeout(t.timer)
    timers.current.delete(id)
    setRemoved((r) => new Set(r).add(id))
    setEditing((e) => (e === id ? null : e))
    run(() => window.flagship.reviewDeleteDraft(d.id, id))
  }

  return {
    view,
    error,
    drafts,
    pending: view ? submittableDrafts(drafts, view.threads).length : 0,
    editing,
    setEditing,
    target,
    show: (version, mode) => setTarget({ version, mode }),
    addDraft: ({ anchor, threadId }) => {
      if (!view) return
      // 同一条意见只留一条没提交的回复
      const existing = threadId === undefined ? undefined : drafts.find((x) => x.threadId === threadId)
      if (existing) return setEditing(existing.id)
      // 正在写的那条还是空的（点错了行）：换地方写时不留下空草稿
      const cur = drafts.find((x) => x.id === editing)
      if (cur && submittableDrafts([cur], view.threads).length === 0) removeDraft(cur.id)
      const id = crypto.randomUUID()
      const draft: ReviewDraft = { id, body: '', ...(anchor ? { anchor: { ...anchor, version: view.version, code: [] } } : {}), ...(threadId !== undefined ? { threadId } : {}) }
      setLocal((l) => ({ ...l, [id]: draft }))
      setEditing(id)
      // 重新打开已解决的意见可以不写字，点了就先存下来
      if (threadId !== undefined) saveNow(draft)
    },
    editDraft,
    finishDraft: (id) => {
      const cur = drafts.find((x) => x.id === id)
      if (!cur) return
      if (view && submittableDrafts([cur], view.threads).length === 0) return removeDraft(id)
      const t = timers.current.get(id)
      if (t) saveNow(t.draft)
      setEditing(null)
    },
    removeDraft,
    flush,
    reset: () => {
      setLocal({})
      setEditing(null)
    }
  }
}
