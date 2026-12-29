import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fileRefOf, isBindableFile, normalizeFileRef, type DirListing, type FileTreeStatus, type SubRepoInfo } from '@shared/fileRefs'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { useIntegrationDir } from '../integrationDir'
import { buildRows, changesByDir, dirChangesTitle, fileTreeTarget, filterFiles, GIT_CHANGE_LABEL, isActiveFile, loadAllDefault, loadCompactEnabled, loadExpandedFor, saveAllDefault, saveCompactEnabled, saveExpandedFor, type AllDefault, type FileTreeRow } from '../fileTreeLogic'
import { dirIconKindOf, fileIconKindOfPath } from '../fileIconLogic'
import { FileTypeIcon } from './FileTypeIcon'

const STALE_MS = 30_000
const subRepoTitle = (r: SubRepoInfo): string => `子仓库 ${r.path}${r.branch !== undefined ? `\n当前分支 ${r.branch}` : r.commit !== undefined ? `\n未检出分支，当前提交 ${r.commit}` : ''}`
const LINK_HINT: Record<NonNullable<FileTreeRow['link']>, string> = {
  file: '符号链接',
  dir: '指向目录的符号链接',
  outside: '符号链接指向项目目录之外：不能预览或展开',
  broken: '符号链接的目标不存在'
}
/** 分批渲染（本机看板 TK-45）：全部展开后行数可能上万（19000 行一次性渲染实测约 5.1s，明显卡顿），先渲染前 500 行，滚动到底再续。 */
const INITIAL_ROWS = 500
const ROW_BATCH = 500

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
  // 目录内容按需逐层读（TK-610）：展开哪个读哪个，读过的缓存着，刷新时一起重读
  const [listings, setListings] = useState<Record<string, DirListing>>({})
  const listingsRef = useRef(listings)
  const requested = useRef(new Set<string>())
  const [status, setStatus] = useState<FileTreeStatus | undefined>(undefined)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  // 目录展开状态按项目记忆（TK-436 同做法）；一级目录默认展开、其余折叠，覆盖表为空时按默认
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => loadExpandedFor(localStorage, slug))
  // 「全部展开 / 全部收起」的整体默认值（本机看板 TK-45）：按项目记忆，覆盖表叠加在它上面
  const [allDefault, setAllDefault] = useState<AllDefault | undefined>(() => loadAllDefault(localStorage, slug))
  // 「合并单目录」开关（本机看板 TK-39）：默认开，整个 app 记住
  const [compact, setCompact] = useState(() => loadCompactEnabled(localStorage))
  const fetchedAt = useRef(0)
  const loadingRef = useRef(false)
  // 每次刷新（无论成败）都递增：作为集成目录信息的 refreshToken，让位置小字不落后于文件列表（TK-52）
  const [loadSeq, setLoadSeq] = useState(0)
  const containerRef = useRef<HTMLDivElement | null>(null)
  // 分批渲染（本机看板 TK-45）：一次性渲染上万行会明显卡顿（19000 行实测约 5.1s），先渲染首批、滚动到底再续；
  // 改变树的动作（load / setAll / toggleCompact）里显式 reset 回首批，自动定位时 extendTo 按需扩容
  const rowLimit = useRowLimit()
  const { rows, wanted } = useMemo(
    () => buildRows({ listings, expanded, all: allDefault, compact, repos: status?.repos ?? [] }),
    [listings, expanded, allDefault, compact, status]
  )
  const visibleRows = rows.slice(0, rowLimit.limit)

  const readDirs = useCallback(async (dirs: string[]): Promise<void> => {
    const read = await window.flagship.fileTreeList(dirs).catch((e: unknown): DirListing[] => dirs.map((dir) => ({ dir, error: errMsg(e) })))
    const next = { ...listingsRef.current }
    for (const l of read) next[l.dir] = l
    listingsRef.current = next
    setListings(next)
  }, [])

  // 筛选用的文件列表（git 不忽略的文件，主仓库与子仓库各查各的）：第一次筛选时才读
  const filterData = useFilterData()

  const load = useCallback(async (): Promise<void> => {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    setError(null)
    filterData.reset()
    // 状态单独取：慢或失败都不耽误看目录
    void window.flagship.fileTreeStatus().then(
      (s) => {
        setStatus(s)
        setStatusError(null)
      },
      (e: unknown) => setStatusError(errMsg(e))
    )
    try {
      const dirs = ['', ...Object.keys(listingsRef.current).filter((d) => d !== '')]
      const read = await window.flagship.fileTreeList(dirs)
      const root = read.find((l) => l.dir === '')
      if (root?.error !== undefined) throw new Error(root.error)
      // 已经不在的目录读不到了：丢掉缓存
      const next = Object.fromEntries(read.filter((l) => l.error === undefined).map((l) => [l.dir, l]))
      requested.current = new Set(Object.keys(next))
      listingsRef.current = next
      setListings(next)
      rowLimit.reset() // 内容刷新：分批渲染回到首批（TK-45）
      fetchedAt.current = Date.now()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      loadingRef.current = false
      setLoading(false)
      setLoadSeq((n) => n + 1)
    }
  }, [rowLimit, filterData])

  const loaded = listings[''] !== undefined

  // 第一次切到「文件」页才读取；之后每次切来，距上次超过 30 秒自动刷新一次
  useEffect(() => {
    if (visible && (!loaded || Date.now() - fetchedAt.current > STALE_MS)) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在页签可见性变化时触发
  }, [visible])

  // 展开了但还没读的目录，一批读回来
  useEffect(() => {
    if (!loaded) return
    const todo = wanted.filter((d) => !requested.current.has(d))
    if (todo.length === 0) return
    for (const d of todo) requested.current.add(d)
    void readDirs(todo)
  }, [wanted, loaded, readDirs])

  const retryDir = (dir: string): void => {
    void readDirs([dir])
  }

  // 分批渲染的滚动续载（本机看板 TK-45）：实际滚动容器是 .right-panel（树自身 overflow:auto 时是 .file-tree），
  // 用捕获阶段的 scroll 监听统一覆盖；接近底部时续一批
  useEffect(() => {
    const onScrollCapture = (e: Event): void => {
      const target = e.target
      const tree = containerRef.current
      if (!(target instanceof Element) || tree === null || !target.contains(tree)) return
      // 树自身有溢出（overflow:auto 生效）时由它自己滚；否则滚动发生在祖先容器（.right-panel）
      if (tree.scrollHeight > tree.clientHeight + 1) {
        if (tree.scrollTop + tree.clientHeight >= tree.scrollHeight - 80) rowLimit.extendBy(ROW_BATCH, rows.length)
        return
      }
      const panel = tree.closest('.right-panel')
      const scroller = panel instanceof HTMLElement ? panel : tree
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 80) rowLimit.extendBy(ROW_BATCH, rows.length)
    }
    document.addEventListener('scroll', onScrollCapture, true)
    return () => document.removeEventListener('scroll', onScrollCapture, true)
  }, [rowLimit, rows.length])

  // 详情面板当前打开的文件变化：自动展开上级目录并滚动到可见（主入口点了文件链接、或从别处打开了绑定讨论时）。
  // 上级目录直接从目标路径推导；没读过的目录展开后逐层读进来，目标行出现时再滚。
  const target = fileTreeTarget(detailRef, discussions)
  const targetPath = target?.path
  const pendingScroll = useRef<string | null>(null)
  const [scrollTick, setScrollTick] = useState(0)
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
      pendingScroll.current = targetPath
      setScrollTick((n) => n + 1)
    })
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 目标文件或页签可见性变化时触发
  }, [visible, targetPath])

  useEffect(() => {
    const path = pendingScroll.current
    if (path === null) return
    const idx = rows.findIndex((r) => r.path === path)
    if (idx < 0) return
    pendingScroll.current = null
    const scrollToTarget = (): void => {
      const row = containerRef.current?.querySelector(`[data-path="${CSS.escape(path)}"]`)
      row?.scrollIntoView({ block: 'center' })
    }
    requestAnimationFrame(() => {
      // 目标行可能落在分批渲染未渲染的部分（TK-45）：扩容把它和上下文放出来，下一帧再滚动
      if (idx >= INITIAL_ROWS) {
        rowLimit.extendTo(idx + 200)
        requestAnimationFrame(scrollToTarget)
        return
      }
      scrollToTarget()
    })
  }, [rows, scrollTick, rowLimit])

  const toggleDir = (path: string, open: boolean): void => {
    pendingScroll.current = null // 用户自己在操作树了，不再自动滚
    const next = { ...expanded, [path]: open }
    setExpanded(next)
    saveExpandedFor(localStorage, slug, next)
  }

  // 全部展开 / 全部收起（本机看板 TK-45）：只写整体默认值并清空覆盖表（不把几千个目录路径逐个写进存储），
  // 之后单点某个目录产生的新覆盖叠加在整体默认值上，互不影响。收起后列表滚回顶部。
  const setAll = (v: AllDefault): void => {
    pendingScroll.current = null
    setAllDefault(v)
    saveAllDefault(localStorage, slug, v)
    setExpanded({})
    saveExpandedFor(localStorage, slug, {})
    rowLimit.reset() // 分批渲染回到首批
    if (v === 'closed') {
      const panel = containerRef.current?.closest('.right-panel')
      const scroller = panel instanceof HTMLElement ? panel : containerRef.current
      scroller?.scrollTo({ top: 0 })
    }
  }

  const toggleCompact = (): void => {
    const next = !compact
    setCompact(next)
    saveCompactEnabled(localStorage, next)
    rowLimit.reset() // 树结构变化（合并链 ↔ 逐级）：分批渲染回到首批（TK-45）
  }

  const queryTrimmed = query.trim()
  const filtering = queryTrimmed !== ''
  const needFilterData = filtering && !filterData.started
  useEffect(() => {
    if (needFilterData) filterData.start()
  }, [needFilterData, filterData])
  const matches = useMemo(() => filterFiles(filterData.files, queryTrimmed), [filterData.files, queryTrimmed])

  // git 状态：文件按路径查，目录按汇总查
  const changeOf = useMemo(() => new Map((status?.changes ?? []).map((c) => [c.path, c.kind])), [status])
  const dirChanges = useMemo(() => changesByDir(status?.changes ?? []), [status])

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

  const empty = loaded && (listings['']?.entries?.length ?? 0) === 0
  // 「全部展开 / 收起」按钮可用性：加载中 / 出错 / 空目录 / 筛选平铺时都不可用（筛选下列表不是树，操作无意义）
  const allButtonsDisabled = loading || error !== null || !loaded || empty || filtering

  const changeMark = (path: string): React.JSX.Element | null => {
    const kind = changeOf.get(path)
    if (kind === undefined) return null
    return (
      <span className={`file-tree-git git-${kind}`} title={GIT_CHANGE_LABEL[kind]} data-testid="file-tree-git">
        {kind}
      </span>
    )
  }

  const boundMark = (path: string): React.JSX.Element | null => {
    const bound = boundByPath.get(path)
    return bound !== undefined && isBindableFile(path) ? (
      <span className="file-tree-bound" title={`已绑定讨论：${bound.title}`} data-testid="file-tree-bound">
        {bound.id}
      </span>
    ) : null
  }

  const renderRow = (r: FileTreeRow): React.JSX.Element => {
    const indent = { '--d': r.depth } as React.CSSProperties
    const dimmed = r.dimmed ? ' dimmed' : ''
    const hints = [r.repo ? subRepoTitle(r.repo) : r.path, r.link ? LINK_HINT[r.link] : '', r.dimmed ? '被 git 忽略' : ''].filter((h) => h !== '').join('\n')
    const linkMark = r.link ? (
      <span className="file-tree-link" data-testid="file-tree-link" aria-label={LINK_HINT[r.link]}>
        ↗
      </span>
    ) : null
    if (r.dir) {
      const changes = dirChanges.get(r.head)
      const listing = listings[r.path]
      const note = !r.open ? null : listing === undefined ? '正在读取…' : (listing.error ?? (listing.entries?.length === 0 ? '空目录' : null))
      return (
        <Fragment key={r.head}>
          <button
            type="button"
            role="treeitem"
            title={hints}
            aria-level={r.depth + 1}
            aria-expanded={r.open}
            className={`file-tree-row dir${dimmed}`}
            style={indent}
            data-path={r.path}
            data-chain-root={r.chain ? r.head : undefined}
            aria-label={`目录 ${r.label}`}
            data-testid={r.chain ? 'file-tree-chain' : undefined}
            onClick={() => toggleDir(r.head, !r.open)}
          >
            <span className="file-tree-guides" aria-hidden />
            <span className="caret">{r.open ? '▾' : '▸'}</span>
            <FileTypeIcon kind={dirIconKindOf(r.open)} />
            <span className="file-tree-name">{r.label}</span>
            {linkMark}
            {r.repo ? (
              <span className="file-tree-subrepo" data-testid="file-tree-subrepo">
                子仓库
              </span>
            ) : null}
            {changes ? <span className={`file-tree-git dir${changes.conflict ? ' git-C' : ' git-M'}`} title={dirChangesTitle(changes)} data-testid="file-tree-git-dir">●</span> : null}
          </button>
          {note === null ? null : (
            <div className="file-tree-note" style={{ '--d': r.depth + 1 } as React.CSSProperties} data-testid="file-tree-note">
              <span>{note}</span>
              {listing?.error !== undefined ? (
                <button type="button" className="btn small" onClick={() => retryDir(r.path)}>
                  重试
                </button>
              ) : null}
            </div>
          )}
        </Fragment>
      )
    }
    const active = isActiveFile(detailRef, r.path, discussions)
    const blocked = r.link === 'outside' || r.link === 'broken'
    return (
      <button
        key={r.path}
        type="button"
        role="treeitem"
        aria-level={r.depth + 1}
        aria-selected={active}
        aria-disabled={blocked || undefined}
        className={`file-tree-row file${active ? ' active' : ''}${dimmed}${blocked ? ' blocked' : ''}`}
        style={indent}
        data-path={r.path}
        data-testid={active ? 'file-tree-active' : undefined}
        title={hints}
        onClick={() => {
          if (!blocked) openFile(r.path)
        }}
      >
        <span className="file-tree-guides" aria-hidden />
        <span className="caret-gap" />
        <FileTypeIcon kind={fileIconKindOfPath(r.path)} />
        <span className="file-tree-name">{r.label}</span>
        {linkMark}
        {boundMark(r.path)}
        {changeMark(r.path)}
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
    // 合并行（src › main › controller）的 path 是链末：展开状态与往上一级都看链首
    const head = row.dataset.chainRoot ?? path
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
        if (isDir && open) toggleDir(head, false)
        else {
          const parentPath = parentOf(head)
          if (parentPath !== '') focus(items.find((b) => b.dataset.path === parentPath))
        }
        break
      case 'ArrowRight':
        if (isDir && !open) toggleDir(head, true)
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
          className="btn small icon"
          disabled={allButtonsDisabled}
          title="展开所有文件夹（跳过被忽略的目录和符号链接）"
          aria-label="展开所有文件夹"
          data-testid="file-tree-expand-all"
          onClick={() => setAll('open')}
        >
          <ExpandAllIcon />
        </button>
        <button
          type="button"
          className="btn small icon"
          disabled={allButtonsDisabled}
          title="收起所有文件夹"
          aria-label="收起所有文件夹"
          data-testid="file-tree-collapse-all"
          onClick={() => setAll('closed')}
        >
          <CollapseAllIcon />
        </button>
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
      <FileTreeLocation refreshToken={loadSeq} />
      {statusError !== null ? <div className="file-tree-filter-info" data-testid="file-tree-status-error">{`git 状态读取失败：${statusError}`}</div> : null}
      {(status?.errors ?? []).map((s) => (
        <div key={s.repo} className="file-tree-filter-info" title={s.error} data-testid="file-tree-status-error">
          {`${s.repo === '' ? '主仓库' : `子仓库 ${s.repo}`} 的 git 状态读取失败`}
        </div>
      ))}
      {error !== null ? (
        <div className="file-tree-error" data-testid="file-tree-error">
          <div className="git-error">{error}</div>
          <button type="button" className="btn small" data-testid="file-tree-retry" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : !loaded ? (
        <div className="empty-hint" data-testid="file-tree-loading">
          {loading ? '正在读取文件列表…' : '切到这一页时开始读取'}
        </div>
      ) : filtering ? (
        <>
          <div className="file-tree-filter-info" data-testid="file-tree-filter-info">
            {matches.length} 个路径包含「{queryTrimmed}」（范围：主仓库和子仓库里没被忽略的文件）
            {filterData.pending > 0 ? <span data-testid="file-tree-subrepo-progress">{`，正在读取文件列表（还有 ${filterData.pending} 个仓库）…`}</span> : null}
          </div>
          {filterData.notes.map((n) => (
            <div key={n.repo} className="file-tree-note" data-testid="file-tree-subrepo-note">
              <span>{`${n.repo === '' ? '主仓库' : `子仓库 ${n.repo}`}：${n.text}`}</span>
              {n.failed ? (
                <button type="button" className="btn small" data-testid="file-tree-subrepo-retry" onClick={() => filterData.retry(n.repo)}>
                  重试
                </button>
              ) : null}
            </div>
          ))}
          <div className="file-tree" role="tree" aria-label="按路径筛选结果" ref={containerRef} onKeyDown={onTreeKeyDown}>
            {matches.slice(0, rowLimit.limit).map((p) => {
              const active = isActiveFile(detailRef, p, discussions)
              return (
                <button
                  key={p}
                  type="button"
                  className={`file-tree-row file flat mono${active ? ' active' : ''}`}
                  data-path={p}
                  onClick={() => openFile(p)}
                >
                  <FileTypeIcon kind={fileIconKindOfPath(p)} />
                  <span className="file-tree-name">{p}</span>
                  {boundMark(p)}
                  {changeMark(p)}
                </button>
              )
            })}
            {matches.length > rowLimit.limit ? (
              <button type="button" className="btn small" onClick={() => rowLimit.extendBy(ROW_BATCH, matches.length)}>
                再显示
              </button>
            ) : null}
          </div>
        </>
      ) : empty ? (
        <div className="empty-hint" data-testid="file-tree-empty">
          这个目录里还没有文件
        </div>
      ) : (
        <div className="file-tree" role="tree" aria-label="集成目录文件树" ref={containerRef} onKeyDown={onTreeKeyDown} data-testid="file-tree">
          {visibleRows.map(renderRow)}
          {rows.length > visibleRows.length ? (
            <div className="file-tree-filter-info" data-testid="file-tree-more">
              还有 {rows.length - visibleRows.length} 项未显示，滚动到底部继续加载
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

/** 一个仓库的筛选列表。 */
interface RepoFiles {
  files?: string[]
  truncated?: boolean
  error?: string
}

/**
 * 筛选用的文件列表（TK-610）：git 不忽略的文件。主仓库一次、每个子仓库各一次，各有自己的上限和超时；
 * `reset` 之后晚到的旧结果丢弃。
 */
function useFilterData(): {
  started: boolean
  files: string[]
  /** 还没读回来的仓库数 */
  pending: number
  notes: { repo: string; text: string; failed: boolean }[]
  start(): void
  retry(repo: string): void
  reset(): void
} {
  const [data, setData] = useState<Record<string, RepoFiles | null>>({})
  const generation = useRef(0)
  const actions = useMemo(() => {
    const put = (gen: number, repo: string, value: RepoFiles | null): void => {
      if (gen === generation.current) setData((cur) => ({ ...cur, [repo]: value }))
    }
    const readSub = async (repo: string): Promise<void> => {
      const gen = generation.current
      put(gen, repo, null)
      try {
        const r = await window.flagship.repoSubTree(repo)
        put(gen, repo, { files: r.files, truncated: r.truncated })
      } catch (e) {
        put(gen, repo, { error: errMsg(e) })
      }
    }
    const readMain = async (): Promise<void> => {
      const gen = generation.current
      put(gen, '', null)
      try {
        const r = await window.flagship.repoTree()
        put(gen, '', { files: r.files, truncated: r.truncated })
        if (gen === generation.current) for (const s of r.repos ?? []) void readSub(s.path)
      } catch (e) {
        put(gen, '', { error: errMsg(e) })
      }
    }
    return {
      start: (): void => void readMain(),
      retry: (repo: string): void => void (repo === '' ? readMain() : readSub(repo)),
      reset: (): void => {
        generation.current++
        setData({})
      }
    }
  }, [])
  return useMemo(() => {
    const entries = Object.entries(data)
    return {
      ...actions,
      started: entries.length > 0,
      files: entries.flatMap(([, v]) => v?.files ?? []),
      pending: entries.filter(([, v]) => v === null).length,
      notes: entries.flatMap(([repo, v]): { repo: string; text: string; failed: boolean }[] => (v?.error !== undefined ? [{ repo, text: v.error, failed: true }] : v?.truncated ? [{ repo, text: '文件太多，只搜索前 20000 个', failed: false }] : []))
    }
  }, [data, actions])
}

/**
 * 分批渲染的行数上限（本机看板 TK-45）：一次性渲染上万行会明显卡顿（19000 行实测约 5.1s），
 * 先渲染前 INITIAL_ROWS 行、滚动到底再续 ROW_BATCH 行。树内容变化不会自动重置——由改变树的动作
 * 显式调 reset（setAll / load / toggleCompact），避免在 effect 里同步 setState 造成级联渲染。
 */
function useRowLimit(): { limit: number; reset(): void; extendTo(index: number): void; extendBy(batch: number, total: number): void } {
  const [limit, setLimit] = useState(INITIAL_ROWS)
  return useMemo(
    () => ({
      limit,
      reset: (): void => setLimit(INITIAL_ROWS),
      extendTo: (index: number): void => setLimit((cur) => Math.max(cur, index)),
      extendBy: (batch: number, total: number): void => setLimit((cur) => Math.min(cur + batch, total))
    }),
    [limit]
  )
}

/** 「展开所有文件夹」图标（上下 chevron 向外，本机看板 TK-45）。 */
const ExpandAllIcon = (): React.JSX.Element => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.5 5.5 8 3l2.5 2.5" />
    <path d="M5.5 10.5 8 13l2.5-2.5" />
  </svg>
)

/** 「收起所有文件夹」图标（上下 chevron 向内，本机看板 TK-45）。 */
const CollapseAllIcon = (): React.JSX.Element => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.5 3 8 5.5l2.5-2.5" />
    <path d="M5.5 13 8 10.5l2.5 2.5" />
  </svg>
)
