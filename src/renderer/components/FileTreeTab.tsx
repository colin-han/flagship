import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fileRefOf, isBindableFile, normalizeFileRef } from '@shared/fileRefs'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { buildFileTree, fileTreeTarget, filterFiles, isActiveFile, isDirExpanded, loadExpandedFor, saveExpandedFor, type FileTreeNode } from '../fileTreeLogic'

const STALE_MS = 30_000

/** 右栏「文件」页（TK-32）：集成目录文件树，点文件在详情面板预览；md / html 已绑定讨论的直接打开该讨论。 */
export function FileTreeTab({ visible }: { visible: boolean }): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug) ?? ''
  return <FileTreeBody key={slug} slug={slug} visible={visible} />
}

function FileTreeBody({ slug, visible }: { slug: string; visible: boolean }): React.JSX.Element {
  const detailRef = useStore((s) => s.detailRef)
  const discussions = useStore((s) => s.discussions)
  const openDetail = useStore((s) => s.openDetail)
  const [files, setFiles] = useState<string[] | undefined>(undefined) // undefined = 还没拉过
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  // 目录展开状态按项目记忆（TK-436 同做法）；一级目录默认展开、其余折叠，覆盖表为空时按默认
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => loadExpandedFor(localStorage, slug))
  const fetchedAt = useRef(0)
  const loadingRef = useRef(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const load = useCallback(async (): Promise<void> => {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    setError(null)
    try {
      const r = await window.flagship.repoTree()
      setFiles(r.files)
      setTruncated(r.truncated)
      fetchedAt.current = Date.now()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      loadingRef.current = false
      setLoading(false)
    }
  }, [])

  // 第一次切到「文件」页才拉取；之后每次切来，距上次超过 30 秒自动刷新一次
  useEffect(() => {
    if (visible && (files === undefined || Date.now() - fetchedAt.current > STALE_MS)) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在页签可见性变化时触发
  }, [visible])

  // 详情面板当前打开的文件变化：自动展开上级目录并滚动到可见（主入口点了文件链接、或从别处打开了绑定讨论时）
  const target = fileTreeTarget(detailRef, discussions)
  const targetPath = target?.path
  const targetDirsKey = target?.dirs.join('/') ?? ''
  useEffect(() => {
    if (!visible || targetPath === undefined) return
    const dirs = targetDirsKey === '' ? [] : targetDirsKey.split('/')
    // 放到下一帧：先展开再滚动，避免在 effect 里同步 setState（级联渲染）
    const raf = requestAnimationFrame(() => {
      if (dirs.some((d) => expanded[d] !== true)) {
        const next = { ...expanded }
        for (const d of dirs) next[d] = true
        setExpanded(next)
        saveExpandedFor(localStorage, slug, next)
      }
      const row = containerRef.current?.querySelector(`[data-path="${CSS.escape(targetPath)}"]`)
      row?.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 目标文件或页签可见性变化时触发
  }, [visible, targetPath, targetDirsKey])

  const toggleDir = (path: string, open: boolean): void => {
    const next = { ...expanded, [path]: open }
    setExpanded(next)
    saveExpandedFor(localStorage, slug, next)
  }

  const tree = useMemo(() => buildFileTree(files ?? []), [files])
  const queryTrimmed = query.trim()
  const matches = useMemo(() => filterFiles(files ?? [], queryTrimmed), [files, queryTrimmed])
  // 绑定了讨论的文件（路径 → 讨论）：行尾显示讨论号标记
  const boundByPath = useMemo(() => {
    const m = new Map<string, { id: string; title: string }>()
    for (const d of discussions) {
      if (d.repoPath === undefined || d.repoPath === '') continue
      const p = normalizeFileRef(d.repoPath)?.path ?? d.repoPath
      m.set(p, { id: d.id, title: d.title })
    }
    return m
  }, [discussions])

  const openFile = (path: string): void => openDetail(fileRefOf(path))

  const renderNodes = (nodes: FileTreeNode[], topLevel: boolean): React.ReactNode[] =>
    nodes.map((n) => {
      if (n.dir) {
        const open = isDirExpanded(n.path, topLevel, expanded)
        return (
          <div key={n.path} role="treeitem" aria-expanded={open}>
            <button type="button" className="file-tree-row dir" data-path={n.path} aria-label={`目录 ${n.path}`} onClick={() => toggleDir(n.path, !open)}>
              <span className="caret">{open ? '▾' : '▸'}</span>
              <span className="file-tree-name">{n.name}</span>
            </button>
            {open ? <div role="group">{renderNodes(n.children, false)}</div> : null}
          </div>
        )
      }
      const bound = boundByPath.get(n.path)
      const active = isActiveFile(detailRef, n.path, discussions)
      return (
        <div key={n.path} role="treeitem" aria-selected={active}>
          <button
            type="button"
            className={`file-tree-row file${active ? ' active' : ''}`}
            data-path={n.path}
            data-testid={active ? 'file-tree-active' : undefined}
            title={n.path}
            onClick={() => openFile(n.path)}
          >
            <span className="caret-gap" />
            <span className="file-tree-name">{n.name}</span>
            {bound !== undefined && isBindableFile(n.path) ? (
              <span className="file-tree-bound" title={`已绑定讨论：${bound.title}`} data-testid="file-tree-bound">
                {bound.id}
              </span>
            ) : null}
          </button>
        </div>
      )
    })

  /** ↑↓←→ 在可见行之间移动 / 收起展开 / 进子项（Enter 由按钮原生点击打开文件）。 */
  const onTreeKeyDown = (e: React.KeyboardEvent): void => {
    const items = Array.from(containerRef.current?.querySelectorAll<HTMLButtonElement>('button.file-tree-row') ?? [])
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (idx < 0) return
    const row = items[idx]
    const path = row.dataset.path ?? ''
    const isDir = row.classList.contains('dir')
    const open = row.getAttribute('aria-expanded') === 'true'
    const focus = (el: Element | undefined | null): void => {
      if (el instanceof HTMLElement) {
        el.focus()
        e.preventDefault()
      }
    }
    switch (e.key) {
      case 'ArrowDown':
        focus(items[idx + 1])
        break
      case 'ArrowUp':
        focus(items[idx - 1])
        break
      case 'ArrowLeft':
        if (isDir && open) toggleDir(path, false)
        else {
          const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
          if (parentPath !== '') focus(items.find((b) => b.dataset.path === parentPath))
        }
        break
      case 'ArrowRight':
        if (isDir && !open) toggleDir(path, true)
        else focus(items[idx + 1])
        break
      default:
        return
    }
  }

  return (
    <div className="file-tree-tab">
      <div className="file-tree-toolbar">
        <input
          type="text"
          className="file-tree-filter"
          placeholder="按路径筛选…"
          value={query}
          aria-label="按路径筛选文件"
          data-testid="file-tree-filter"
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="btn small" disabled={loading} data-testid="file-tree-refresh" onClick={() => void load()}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>
      {error !== null ? (
        <div className="file-tree-error" data-testid="file-tree-error">
          <div className="git-error">{error}</div>
          <button type="button" className="btn small" data-testid="file-tree-retry" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : files === undefined ? (
        <div className="empty-hint" data-testid="file-tree-loading">
          {loading ? '正在读取文件列表…' : '切到这一页时开始读取'}
        </div>
      ) : files.length === 0 ? (
        <div className="empty-hint" data-testid="file-tree-empty">
          这个目录里还没有文件
        </div>
      ) : queryTrimmed !== '' ? (
        <>
          <div className="file-tree-filter-info" data-testid="file-tree-filter-info">
            {matches.length} 个路径包含「{queryTrimmed}」
          </div>
          <div className="file-tree" role="tree" aria-label="按路径筛选结果" ref={containerRef} onKeyDown={onTreeKeyDown}>
            {matches.map((p) => {
              const active = isActiveFile(detailRef, p, discussions)
              const bound = boundByPath.get(p)
              return (
                <button
                  key={p}
                  type="button"
                  className={`file-tree-row file flat mono${active ? ' active' : ''}`}
                  data-path={p}
                  onClick={() => openFile(p)}
                >
                  <span className="file-tree-name">{p}</span>
                  {bound !== undefined && isBindableFile(p) ? (
                    <span className="file-tree-bound" title={`已绑定讨论：${bound.title}`}>
                      {bound.id}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
        </>
      ) : (
        <>
          {truncated ? <div className="file-tree-filter-info">文件太多，只显示前 20000 个</div> : null}
          <div className="file-tree" role="tree" aria-label="集成目录文件树" ref={containerRef} onKeyDown={onTreeKeyDown} data-testid="file-tree">
            {renderNodes(tree, true)}
          </div>
        </>
      )}
    </div>
  )
}
