import { useEffect, useMemo, useState } from 'react'
import { questionRevisions, type QuestionRevision, type QuestionVersion } from '@flagship/board-core'
import type { TopicSource } from '@shared/discussionRepo'
import { useBaseline } from './useBaseline'

export type TopicFormat = 'md' | 'html' | 'text'

/** 一个讨论主题的版本状态（TK-570）：历史版本、对比基准、正在看的旧版本、并排对比与下拉列表的开合。 */
export interface TopicVersions {
  history: QuestionVersion[]
  loading: boolean
  revisions: QuestionRevision[]
  baseline: number | null
  setBaseline(baseline: number | 'none'): void
  /** 正在查看全文的旧版本；null = 当前版本 */
  viewing: number | null
  setViewing(version: number | null): void
  /** 用户要看并排对比（没有行标记可用时） */
  comparing: boolean
  setComparing(on: boolean): void
  menuOpen: boolean
  setMenuOpen(open: boolean): void
  formatOf(version: number): TopicFormat
}

export function useTopicVersions(id: string, version: number, currentFormat: TopicFormat, current: string, currentSource?: TopicSource): TopicVersions {
  const key = `${id}:${version}`
  const [loaded, setLoaded] = useState<{ key: string; items: QuestionVersion[] } | null>(null)
  useEffect(() => {
    if (version <= 1) return
    let alive = true
    window.flagship
      .discussionQuestionHistory(id)
      .then((items) => alive && setLoaded({ key, items }))
      .catch(() => alive && setLoaded({ key, items: [] }))
    return () => {
      alive = false
    }
  }, [id, version, key])
  const history = useMemo(() => (loaded?.key === key ? loaded.items : []), [loaded, key])
  const [baseline, setBaseline] = useBaseline(id, version)
  // 这几项随讨论 / 版本作废：带上 key，变了就回到初值
  const [view, setView] = useState<{ key: string; viewing: number | null; comparing: boolean; menuOpen: boolean }>({ key, viewing: null, comparing: false, menuOpen: false })
  const state = view.key === key ? view : { key, viewing: null, comparing: false, menuOpen: false }
  const patch = (next: Partial<typeof state>): void => setView((prev) => ({ ...(prev.key === key ? prev : { key, viewing: null, comparing: false, menuOpen: false }), ...next }))
  return {
    history,
    loading: version > 1 && loaded?.key !== key,
    revisions: questionRevisions(history, current, currentSource),
    baseline,
    setBaseline,
    viewing: state.viewing,
    setViewing: (viewing) => patch({ viewing }),
    comparing: state.comparing,
    setComparing: (comparing) => patch({ comparing }),
    menuOpen: state.menuOpen,
    setMenuOpen: (menuOpen) => patch({ menuOpen }),
    formatOf: (v) => (v === version ? currentFormat : (history.find((h) => h.version === v)?.format ?? 'md'))
  }
}
