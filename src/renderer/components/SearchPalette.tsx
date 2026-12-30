import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { SearchHit, SearchResult, SearchSnippet, SearchTab } from '@shared/search'
import { SEARCH_KIND_LABEL, SEARCH_TABS } from '@shared/search'
import { openSetting, runCommand } from '../runCommand'
import { useStore } from '../store'
import { focusLeaves } from '../focusLeave'
import { actionOf, moveHighlight, rowsOfGroups, rowsOfRecent, selectable, shiftTab, type SearchRow } from './searchRows'

/** 实时搜索的去抖（D-59 要求 ≤50ms） */
const DEBOUNCE_MS = 40

/** 命中片段：高亮命中词。 */
function Snippet({ s }: { s: SearchSnippet }): React.JSX.Element {
  const parts: React.ReactNode[] = []
  let at = 0
  s.ranges.forEach(([a, b], i) => {
    if (a > at) parts.push(s.text.slice(at, a))
    parts.push(<mark key={i}>{s.text.slice(a, b)}</mark>)
    at = b
  })
  if (at < s.text.length) parts.push(s.text.slice(at))
  return <span className="search-snippet">{parts}</span>
}

const titleOf = (h: SearchHit): string => h.doc.title ?? h.doc.name ?? ''
const timeOf = (iso: string | undefined): string => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '')

function Preview({ hit }: { hit: SearchHit | undefined }): React.JSX.Element {
  if (!hit) return <div className="search-preview search-preview-empty">没有选中的结果</div>
  const { doc } = hit
  return (
    <div className="search-preview" data-testid="search-preview">
      <div className="search-preview-kind">
        {SEARCH_KIND_LABEL[doc.kind]}
        {doc.label === SEARCH_KIND_LABEL[doc.kind] ? null : (
          <>
            {' '}
            · <b data-testid="search-preview-id">{doc.label}</b>
          </>
        )}
      </div>
      <div className="search-preview-title">{titleOf(hit)}</div>
      <ul className="search-preview-meta">
        {doc.meta.map((m) => (
          <li key={m}>{m}</li>
        ))}
        {doc.updatedAt ? <li>更新：{timeOf(doc.updatedAt)}</li> : null}
      </ul>
      {hit.snippet ? (
        <div className="search-preview-hit">
          <div className="search-where">{hit.where}</div>
          <Snippet s={hit.snippet} />
        </div>
      ) : null}
      {doc.preview ? <pre className="search-preview-body">{doc.preview}</pre> : null}
    </div>
  )
}

/**
 * ⌘P 全局搜索浮层（TK-320 / D-59）：输入框 + 页签 + 左侧结果 / 右侧预览。
 * 查询走 IPC 到主进程的内存索引；空输入显示最近访问。↑↓ 移动高亮，↩ 执行高亮行，⇧↩ 打开设置，⌘←/⌘→ 切页签，Esc 关闭。
 */
export function SearchPalette(): React.JSX.Element | null {
  const search = useStore((s) => s.search)
  // 每次打开（含已打开时再按 ⌘P）重新挂载：状态从头开始、预选页签
  return search ? <Palette key={search.seq} initialTab={search.tab} /> : null
}

function Palette({ initialTab }: { initialTab: SearchTab }): React.JSX.Element {
  const close = useStore((s) => s.closeSearch)
  const select = useStore((s) => s.select)
  const openDetail = useStore((s) => s.openDetail)
  const boardRev = useStore((s) => s.boardRev)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<SearchTab>(initialTab)
  const [result, setResult] = useState<SearchResult | null>(null)
  const [recent, setRecent] = useState<SearchHit[]>([])
  /** 高亮行的 key；null = 第一行（输入 / 切页签时回到第一行） */
  const [highlightKey, setHighlightKey] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const reqSeq = useRef(0)

  // 打开时聚焦输入框，拉取最近访问
  useEffect(() => {
    inputRef.current?.focus()
    window.flagship
      .searchRecent()
      .then(setRecent)
      .catch((e: unknown) => console.warn('[搜索] 读取最近访问失败：', e))
  }, [])

  // 实时搜索（去抖）；只采用最后一次请求的结果
  useEffect(() => {
    if (query.trim() === '') return
    const seq = ++reqSeq.current
    const timer = setTimeout(() => {
      window.flagship
        .search(query, tab)
        .then((r) => {
          if (seq === reqSeq.current) setResult(r)
        })
        .catch((e: unknown) => console.warn('[搜索] 查询失败：', e))
    }, DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, tab, boardRev])

  const showRecent = query.trim() === ''
  const shown = showRecent ? null : result
  const effectiveTab: SearchTab = shown?.tab ?? tab
  const rows = useMemo<SearchRow[]>(() => (shown === null ? rowsOfRecent(recent, tab) : rowsOfGroups(shown.groups, effectiveTab === 'all')), [shown, recent, tab, effectiveTab])
  const keyed = rows.findIndex((r) => r.key === highlightKey)
  const highlight = keyed >= 0 ? keyed : (selectable(rows)[0] ?? -1)

  // 高亮行滚动到可见
  useEffect(() => {
    listRef.current?.querySelector('.search-row.active')?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  const changeTab = (t: SearchTab): void => {
    setTab(t)
    setHighlightKey(null)
  }
  const setHighlight = (i: number): void => setHighlightKey(rows[i]?.key ?? null)


  const run = (row: SearchRow | undefined, shift: boolean): void => {
    const a = actionOf(row, shift)
    if (!a) return
    if ('more' in a) {
      changeTab(a.more)
      inputRef.current?.focus()
      return
    }
    close()
    if (a.action.type === 'terminal') {
      focusLeaves()
      select(a.action.target)
    }
    else if (a.action.type === 'detail') openDetail(a.action.target)
    else if (a.action.type === 'setting') openSetting(a.action.target)
    else runCommand(a.action.target)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight(moveHighlight(rows, highlight, e.key === 'ArrowDown' ? 1 : -1))
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.metaKey) {
      e.preventDefault()
      changeTab(shiftTab(effectiveTab, e.key === 'ArrowRight' ? 1 : -1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(rows[highlight], e.shiftKey)
    }
  }

  const current = rows[highlight]
  const previewHit = current?.type === 'hit' ? current.hit : undefined

  return (
    <div className="modal-backdrop search-backdrop" onMouseDown={close} data-testid="search-backdrop">
      <div className="search-palette" role="dialog" aria-label="全局搜索" data-testid="search-palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="search-input"
          data-testid="search-input"
          placeholder="搜索任务 / 讨论 / agent / Monitor / scheduler / 阶段 / 设置 / 操作；输入 t3、w1 按编号，t: d: w: m: s: p: 限定类型"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setHighlightKey(null)
          }}
          onKeyDown={onKeyDown}
          spellCheck={false}
        />
        <div className="search-tabs" role="tablist">
          {SEARCH_TABS.map((t) => (
            <button key={t} type="button" role="tab" aria-selected={effectiveTab === t} className={`search-tab${effectiveTab === t ? ' active' : ''}`} data-testid={`search-tab-${t}`} onMouseDown={(e) => e.preventDefault()} onClick={() => changeTab(t)}>
              {SEARCH_KIND_LABEL[t]}
            </button>
          ))}
        </div>
        <div className="search-body">
          <div className="search-list" ref={listRef} data-testid="search-list">
            {showRecent ? <div className="search-group-head">最近访问</div> : null}
            {rows.length === 0 ? <div className="search-empty">{showRecent ? '还没有访问记录' : '没有匹配的结果'}</div> : null}
            {rows.map((row, i) => (
              <Fragment key={row.key}>
                {row.type === 'header' ? (
                  <div className="search-group-head">{row.label}</div>
                ) : row.type === 'more' ? (
                  <div className={`search-row search-more${i === highlight ? ' active' : ''}`} data-testid={`search-more-${row.kind}`} onMouseMove={() => setHighlight(i)} onClick={() => run(row, false)}>
                    更多（{row.count}）
                  </div>
                ) : (
                  <div
                    className={`search-row${i === highlight ? ' active' : ''}${row.sub > 0 ? ' search-sub' : ''}${row.hit.under ? ' search-under' : ''}${row.hit.doc.done ? ' done' : ''}`}
                    data-testid="search-row"
                    data-key={`${row.hit.doc.label}:${row.action.type === 'terminal' ? 'terminal' : 'detail'}`}
                    onMouseMove={() => setHighlight(i)}
                    onClick={() => run(row, false)}
                  >
                    {row.sub === 0 ? (
                      <>
                        <span className="search-id">{row.hit.under ? `└ ${row.hit.doc.label}` : row.hit.doc.label}</span>
                        <span className="search-title">{titleOf(row.hit)}</span>
                      </>
                    ) : (
                      <span className="search-title" />
                    )}
                    {row.hit.doc.actions.length > 1 ? <span className="search-action">{row.action.label}</span> : null}
                    {row.sub === 0 && (row.hit.where ?? row.hit.doc.location) ? <span className="search-where">{row.hit.where ?? row.hit.doc.location}</span> : null}
                    {row.sub === 0 && row.hit.snippet ? (
                      <span className="search-row-snippet">
                        <Snippet s={row.hit.snippet} />
                      </span>
                    ) : null}
                  </div>
                )}
              </Fragment>
            ))}
          </div>
          <Preview hit={previewHit} />
        </div>
        <div className="search-hints">
          <span>
            <kbd>↑↓</kbd> 选择
          </span>
          <span>
            <kbd>↩</kbd> 打开
          </span>
          <span>
            <kbd>⇧↩</kbd> 打开设置
          </span>
          <span>
            <kbd>⌘←/⌘→</kbd> 切换分类
          </span>
          <span>
            <kbd>Esc</kbd> 关闭
          </span>
        </div>
      </div>
    </div>
  )
}
