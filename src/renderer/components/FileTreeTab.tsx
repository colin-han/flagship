import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fileRefOf, isBindableFile, normalizeFileRef } from '@shared/fileRefs'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { useIntegrationDir } from '../integrationDir'
import { buildFileTree, compactSingleDirs, fileTreeTarget, filterFiles, flattenTree, isActiveFile, isDirExpanded, loadCompactEnabled, loadExpandedFor, saveCompactEnabled, saveExpandedFor, type CompactNode } from '../fileTreeLogic'

const STALE_MS = 30_000

/**
 * 文件页顶部的一行小字：正在浏览的是哪个目录、哪个分支（本机看板 TK-47）。
 * 文件树看的是集成目录（检出主工作分支的目录），不一定是项目的仓库目录 repoPath——两者不一致时一眼能看出来。
 */
export function FileTreeLocation({ refreshToken }: { refreshToken?: unknown }): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug) ?? ''
  const info = useIntegrationDir(slug, refreshToken)
  if (info === undefined) return <div className="file-tree-location file-tree-location-pending" data-testid="file-tree-location" />
  const label = info.exists ? `主工作分支 ${info.branch}` : `主工作分支 ${info.branch} · 集成目录尚未创建`
  const differs = info.dir !== info.repoPath
  return (
    <div className="file-tree-location" data-testid="file-tree-location" title={`${label}\n${info.dir}${differs ? `\n（项目的仓库目录是 ${info.repoPath}，文件页不浏览它）` : ''}`}>
      <span className="file-tree-location-branch" data-testid="file-tree-location-branch">
        {label}
      </span>
      <span className="file-tree-location-dir">{info.dir}</span>
    </div>
  )
}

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
  // 「合并单目录」开关（本机看板 TK-39）：默认开，整个 app 记住
  const [compact, setCompact] = useState(() => loadCompactEnabled(localStorage))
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

  // 详情面板当前打开的文件变化：自动展开上级目录并滚动到可见（主入口点了文件链接、或从别处打开了绑定讨论时）。
  // 合并单目录后上级目录可能是某条链的中间一级：链上没有文件，目标文件的直接父目录一定是某行的 path（普通目录或链末），
  // 把全部上级目录置为展开即可展开包含它的那条链。
  // 上级目录直接从目标路径推导（TK-39 修：原先经 dirs.join('/') / split('/') 往返，多级目录会被拆碎，
  // 真正要展开的键写不进覆盖表，两层以上的文件自动定位一直失效）。
  const target = fileTreeTarget(detailRef, discussions)
  const targetPath = target?.path
  useEffect(() => {
    if (!visible || targetPath === undefined) return
    const seg = targetPath.split('/')
    const dirs = seg.slice(0, -1).map((_, i) => seg.slice(0, i + 1).join('/'))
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
  }, [visible, targetPath])

  const toggleDir = (path: string, open: boolean): void => {
    const next = { ...expanded, [path]: open }
    setExpanded(next)
    saveExpandedFor(localStorage, slug, next)
  }

  const toggleCompact = (): void => {
    const next = !compact
    setCompact(next)
    saveCompactEnabled(localStorage, next)
  }

  const tree = useMemo(() => compactSingleDirs(buildFileTree(files ?? []), compact), [files, compact])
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

  // 展开后的可见行：缩进 / 参考线按 depth 画（不靠 DOM 嵌套），行顺序与展开状态一致
  const rows = useMemo(() => flattenTree(tree, true, expanded), [tree, expanded])

  const renderRow = ({ node: n, depth, topLevel }: { node: CompactNode; depth: number; topLevel: boolean }): React.JSX.Element => {
    const indent = { '--d': depth } as React.CSSProperties
    if (n.dir) {
      const open = isDirExpanded(n.path, topLevel, expanded)
      return (
        <button
          key={n.path}
          type="button"
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={open}
          className="file-tree-row dir"
          style={indent}
          data-path={n.path}
          data-chain-root={n.chain?.[0]}
          aria-label={`目录 ${n.label}`}
          data-testid={n.chain !== undefined ? 'file-tree-chain' : undefined}
          onClick={() => toggleDir(n.path, !open)}
        >
          <span className="file-tree-guides" aria-hidden />
          <span className="caret">{open ? '▾' : '▸'}</span>
          <span className="file-tree-name">{n.label}</span>
        </button>
      )
    }
    const bound = boundByPath.get(n.path)
    const active = isActiveFile(detailRef, n.path, discussions)
    return (
      <button
        key={n.path}
        type="button"
        role="treeitem"
        aria-level={depth + 1}
        aria-selected={active}
        className={`file-tree-row file${active ? ' active' : ''}`}
        style={indent}
        data-path={n.path}
        data-testid={active ? 'file-tree-active' : undefined}
        title={n.path}
        onClick={() => openFile(n.path)}
      >
        <span className="file-tree-guides" aria-hidden />
        <span className="caret-gap" />
        <span className="file-tree-name">{n.label}</span>
        {bound !== undefined && isBindableFile(n.path) ? (
          <span className="file-tree-bound" title={`已绑定讨论：${bound.title}`} data-testid="file-tree-bound">
            {bound.id}
          </span>
        ) : null}
      </button>
    )
  }

  /** ↑↓←→ 在可见行之间移动 / 收起展开 / 进子项（Enter 由按钮原生点击打开文件）。 */
  const onTreeKeyDown = (e: React.KeyboardEvent): void => {
    const items = Array.from(containerRef.current?.querySelectorAll<HTMLButtonElement>('button.file-tree-row') ?? [])
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (idx < 0) return
    const row = items[idx]
    const path = row.dataset.path ?? ''
    // 合并行（src › main › controller）的 path 是链末：往上一级要看链首的父目录，链中间没有独立的行
    const chainRoot = row.dataset.chainRoot
    const parentOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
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
          const parentPath = parentOf(chainRoot ?? path)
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
        <button
          type="button"
          className="btn small"
          aria-pressed={compact}
          title="把只有一层子目录的目录链合成一行（src › main › controller）"
          data-testid="file-tree-compact-toggle"
          onClick={toggleCompact}
        >
          合并单目录
        </button>
        <button type="button" className="btn small" disabled={loading} data-testid="file-tree-refresh" onClick={() => void load()}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>
      <FileTreeLocation refreshToken={files} />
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
            {rows.map(renderRow)}
          </div>
        </>
      )}
    </div>
  )
}
