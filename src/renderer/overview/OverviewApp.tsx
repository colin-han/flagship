import { useCallback, useEffect, useRef, useState } from 'react'
import { backgroundSummary, formatWait, phaseFill, roadmapSummary, splitOverview, type OverviewArchivedProject, type OverviewProject, type OverviewSnapshot } from '@shared/overview'
import { PHASE_STATUS_LABEL } from '@flagship/board-core'
import type { MonitorView } from '@shared/monitor'
import { QUOTA_HOW_TO, quotaFallbackText, quotaWindowText, type QuotaUsage, type QuotaWindow } from '@shared/quotaUsage'
import type { ProjectConfig } from '@shared/types'
import { useNow } from '../useNow'
import { stalledForMs } from '../attention'
import { TASK_STATUS_LABEL, monitorRef, workerRef } from '../components/labels'
import { ProjectIconView } from '../components/ProjectIconView'
import { NetworkConfirmDialog } from '../components/NetworkConfirmDialog'
import { ArchiveDialog } from '../components/ArchiveDialog'
import { ArchiveButton } from '../components/ArchiveRequestBadge'
import { useArchiveRequests } from '../archiveRequests'
import { useStore } from '../store'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { COORDINATOR_NAME } from '@shared/coordinator'
import { CoordinatorChat } from '../components/CoordinatorChat'
import { useCoordinator, useCoordinatorShortcut } from '../coordinatorStore'
import { TitleBar } from '../components/TitleBar'
import { useAppStatusFeeds } from '../useAppStatusFeeds'
import { archivedRowMeta } from '../archiveLogic'
import { assignMasonryColumns, masonryColumnCount } from './masonryLogic'

const STATE_LABEL: Record<OverviewProject['state'], string> = { running: '运行中', background: '后台运行', hibernated: '休眠', closed: '已关闭' }
/** 待派单最多列出的条数（其余只计数） */
const PENDING_SHOWN = 5

const since = (iso: string, now: number): string => formatWait(now - Date.parse(iso))

/** 「已归档」分组的展开状态（TK-523）：默认折叠，记住用户的选择。 */
const ARCHIVED_GROUP_KEY = 'flagship.overview.archivedExpanded'
function loadArchivedExpanded(): boolean {
  try {
    return localStorage.getItem(ARCHIVED_GROUP_KEY) === '1'
  } catch {
    return false
  }
}
function saveArchivedExpanded(expanded: boolean): void {
  try {
    localStorage.setItem(ARCHIVED_GROUP_KEY, expanded ? '1' : '0')
  } catch {
    // 存储不可用时仅本次运行有效
  }
}

/** 协调者面板是否展开：默认展开，记住用户的选择。 */
const COORDINATOR_OPEN_KEY = 'flagship.overview.coordinatorOpen'
function loadCoordinatorOpen(): boolean {
  try {
    return localStorage.getItem(COORDINATOR_OPEN_KEY) !== '0'
  } catch {
    return true
  }
}
function saveCoordinatorOpen(open: boolean): void {
  try {
    localStorage.setItem(COORDINATOR_OPEN_KEY, open ? '1' : '0')
  } catch {
    // 存储不可用时仅本次运行有效
  }
}

/** 「已关闭」分组的展开状态（TK-437）：默认折叠，记住用户的选择；存储不可用时仅本次运行有效。 */
const CLOSED_GROUP_KEY = 'flagship.overview.closedExpanded'
function loadClosedExpanded(): boolean {
  try {
    return localStorage.getItem(CLOSED_GROUP_KEY) === '1'
  } catch {
    return false
  }
}
function saveClosedExpanded(expanded: boolean): void {
  try {
    localStorage.setItem(CLOSED_GROUP_KEY, expanded ? '1' : '0')
  } catch {
    // 存储不可用时仅本次运行有效
  }
}

/**
 * 跨项目总览（TK-211）独立窗口（TK-252，hash #overview）：按项目分块显示等你回答、异常、执行中与待派单，
 * 点击条目在对应项目的主窗口打开详情（项目没有窗口就新开一个），总览窗口保持打开。
 * 数据由主进程汇总；状态变化时主进程推送 overviewChanged，这里再取快照（不轮询）。
 */
export function OverviewApp(): React.JSX.Element {
  useAppStatusFeeds()
  const [projects, setProjects] = useState<readonly ProjectConfig[]>([])
  const [jumpError, setJumpError] = useState<string | null>(null)
  const jump = useCallback((slug: string, ref: string): void => {
    window.flagship
      .overviewJump(slug, ref)
      .then(() => setJumpError(null))
      .catch((e: unknown) => setJumpError(e instanceof Error ? e.message : String(e)))
  }, [])
  const now = useNow(30_000)
  const [snapshot, setSnapshot] = useState<OverviewSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)

  const load = useCallback(() => {
    const my = ++seq.current
    window.flagship
      .getOverview()
      .then((s) => {
        if (my !== seq.current) return
        setSnapshot(s)
        setError(null)
      })
      .catch((e: unknown) => my === seq.current && setError(e instanceof Error ? e.message : String(e)))
  }, [])

  // 归档前沟通（§11）：进行中的归档请求（卡片上「继续归档」）与「确认框可以弹出」推送
  const initArchiveRequests = useArchiveRequests((s) => s.init)
  useEffect(() => initArchiveRequests(), [initArchiveRequests])

  useEffect(() => {
    load()
    const loadProjects = (): void => {
      window.flagship
        .listProjects()
        .then(setProjects)
        .catch(() => undefined) // 图标取不到时只是不显示
    }
    loadProjects()
    const offs = [window.flagship.onOverviewChanged(load), window.flagship.onProjectsChanged(() => (load(), loadProjects()))]
    return () => offs.forEach((off) => off())
  }, [load])

  const [busySlug, setBusySlug] = useState<string | null>(null)
  const reopen = useCallback((slug: string): void => {
    window.flagship
      .reopenProject(slug)
      .then(() => setJumpError(null))
      .catch((e: unknown) => setJumpError(e instanceof Error ? e.message : String(e)))
  }, [])
  /** 彻底关闭后台项目（D-57）：有忙碌 agent 时主进程弹窗确认；停止全部 agent、kill Monitor 脚本、停用项目 */
  const stop = useCallback((slug: string): void => {
    setBusySlug(slug)
    window.flagship
      .stopProjectAndClose(slug)
      .then((r) => setJumpError(r.ok && r.failed.length > 0 ? `项目已停止，但以下会话未能停止，请用 claude agents 检查：${r.failed.join('、')}` : null))
      .catch((e: unknown) => setJumpError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusySlug(null))
  }, [])

  /** 归档（TK-521）：复用主窗口的归档确认弹窗（预检 → 确认 → 归档），不打开 / 切换项目主窗口 */
  const archive = useCallback((slug: string): void => {
    void useStore.getState().refreshProjects() // 弹窗标题要用项目名
    useStore.getState().openArchiveDialog(slug, 'archive')
  }, [])

  const { open: list, closed } = snapshot ? splitOverview(snapshot.projects) : { open: [], closed: [] }
  const [closedExpanded, setClosedExpanded] = useState(loadClosedExpanded)
  const toggleClosed = useCallback((): void => {
    setClosedExpanded((v) => {
      saveClosedExpanded(!v)
      return !v
    })
  }, [])
  const archivedList = snapshot?.archived ?? []
  const [archivedExpanded, setArchivedExpanded] = useState(loadArchivedExpanded)
  const toggleArchived = useCallback((): void => {
    setArchivedExpanded((v) => {
      saveArchivedExpanded(!v)
      return !v
    })
  }, [])
  /** 恢复（TK-523）：打开恢复确认弹窗；确认后先恢复再自动打开项目 */
  const restore = useCallback((slug: string): void => {
    void useStore.getState().refreshProjects()
    useStore.getState().openArchiveDialog(slug, 'restore')
  }, [])
  const restoring = useStore((s) => s.archiveDialog?.slug ?? null)
  const cards = new Map(
    list.map((p) => [
      p.slug,
      <ProjectBlock key={p.slug} p={p} now={now} config={projects.find((c) => c.slug === p.slug)} onJump={(ref) => jump(p.slug, ref)} onOpenProject={() => reopen(p.slug)} busy={busySlug === p.slug} onStop={() => stop(p.slug)} onArchive={() => archive(p.slug)} />
    ])
  )
  const background = list.filter((p) => p.state === 'background')
  const initCoordinator = useCoordinator((s) => s.init)
  useEffect(() => initCoordinator(), [initCoordinator])
  const coordinatorOn = useCoordinator((s) => s.enabled)
  const [coordinatorOpen, setCoordinatorOpen] = useState(loadCoordinatorOpen)
  const showCoordinator = useCallback((open: boolean): void => {
    saveCoordinatorOpen(open)
    setCoordinatorOpen(open)
  }, [])
  useCoordinatorShortcut(useCallback(() => showCoordinator(true), [showCoordinator]))
  const main = (
    <div className="overview" data-testid="overview">
      {/* 项目都在后台运行时，智能 Profile 的网络确认框在总览窗口弹出（TK-333） */}
      <NetworkConfirmDialog />
      <ArchiveDialog />
      <div className="overview-head">
        <h2>跨项目总览</h2>
        {coordinatorOn && !coordinatorOpen ? (
          <button type="button" className="btn small" title={`打开协调者（${shortcutKeys('coordinator')}）`} onClick={() => showCoordinator(true)} data-testid="overview-open-coordinator">
            {COORDINATOR_NAME}
          </button>
        ) : null}
      </div>
      {snapshot ? <QuotaBar quota={snapshot.quota} now={now} /> : null}
      {error ? <div className="form-error">加载总览失败：{error}</div> : null}
      {jumpError ? <div className="form-error">操作失败：{jumpError}</div> : null}
      {background.length > 0 ? <BackgroundBanner projects={background} busySlug={busySlug} onOpen={reopen} onStop={stop} /> : null}
      {snapshot === null && !error ? <div className="empty-hint">正在汇总各项目…</div> : null}
      {snapshot !== null && list.length === 0 ? <div className="empty-hint">还没有项目</div> : null}
      <MasonryGrid keys={list.map((p) => p.slug)} render={(slug) => cards.get(slug)} />
      {archivedList.length > 0 ? <ArchivedGroup projects={archivedList} configs={projects} expanded={archivedExpanded} busySlug={restoring} onToggle={toggleArchived} onRestore={restore} /> : null}
      {closed.length > 0 ? <ClosedGroup projects={closed} configs={projects} expanded={closedExpanded} onToggle={toggleClosed} onOpen={reopen} onArchive={archive} /> : null}
    </div>
  )
  return (
    <div className="overview-shell">
      <TitleBar title="总览" />
      {coordinatorOn && coordinatorOpen ? (
        <div className="overview-with-coordinator">
          {main}
          <aside className="overview-coordinator">
            <CoordinatorChat onClose={() => showCoordinator(false)} />
          </aside>
        </div>
      ) : (
        main
      )}
    </div>
  )
}

/**
 * 已归档的项目（TK-523）：列表末尾的折叠分组（默认折叠，样式同「已关闭」），每行：图标、名称、归档时间与压缩包大小、「恢复」按钮。
 * 点「恢复」打开恢复确认弹窗，确认后恢复并自动打开项目；弹窗打开 / 恢复进行期间按钮忙碌、不可重复点。
 */
function ArchivedGroup({ projects, configs, expanded, busySlug, onToggle, onRestore }: { projects: readonly OverviewArchivedProject[]; configs: readonly ProjectConfig[]; expanded: boolean; busySlug: string | null; onToggle(): void; onRestore(slug: string): void }): React.JSX.Element {
  return (
    <section className="overview-closed overview-archived" data-testid="overview-archived">
      <button type="button" className="overview-closed-title" aria-expanded={expanded} onClick={onToggle} data-testid="overview-archived-toggle">
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span> 已归档 <span className="count">{projects.length}</span>
      </button>
      {expanded ? (
        <div className="overview-closed-list">
          {projects.map((p) => {
            const config = configs.find((c) => c.slug === p.slug)
            const busy = busySlug === p.slug
            return (
              <div key={p.slug} className="overview-closed-item" data-testid={`overview-archived-${p.slug}`}>
                <span className="overview-closed-row overview-archived-row">
                  {config ? <ProjectIconView project={config} size={20} /> : null}
                  <span className="overview-closed-name">{p.name}</span>
                  <span className="overview-archived-meta">{archivedRowMeta(p)}</span>
                </span>
                <button type="button" className="btn small overview-card-archive" disabled={busySlug !== null} onClick={() => onRestore(p.slug)} data-testid={`overview-archived-restore-${p.slug}`} title="恢复：解包数据、重建 worktree，并自动打开项目继续执行">
                  {busy ? '正在恢复…' : '恢复'}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}

/**
 * 已关闭的项目（TK-437）：列表末尾的折叠分组，展开后每个项目只显示图标与项目名一行，点击打开项目；不显示任何详情。
 */
function ClosedGroup({ projects, configs, expanded, onToggle, onOpen, onArchive }: { projects: readonly OverviewProject[]; configs: readonly ProjectConfig[]; expanded: boolean; onToggle(): void; onOpen(slug: string): void; onArchive(slug: string): void }): React.JSX.Element {
  return (
    <section className="overview-closed" data-testid="overview-closed">
      <button type="button" className="overview-closed-title" aria-expanded={expanded} onClick={onToggle} data-testid="overview-closed-toggle">
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span> 已关闭 <span className="count">{projects.length}</span>
      </button>
      {expanded ? (
        <div className="overview-closed-list">
          {projects.map((p) => {
            const config = configs.find((c) => c.slug === p.slug)
            return (
              <div key={p.slug} className="overview-closed-item">
                <button type="button" className="overview-closed-row" onClick={() => onOpen(p.slug)} data-testid={`overview-closed-${p.slug}`} title={`打开 ${p.name}`}>
                  {config ? <ProjectIconView project={config} size={20} /> : null}
                  <span className="overview-closed-name">{p.name}</span>
                </button>
                <ArchiveButton slug={p.slug} className="btn small overview-card-archive" onClick={() => onArchive(p.slug)} testId={`overview-closed-archive-${p.slug}`} title="归档：打包数据并删除各 worktree 以释放磁盘空间，可随时恢复" />
              </div>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}

/**
 * 后台运行中的项目（D-57，TK-395 压缩为一行）：窗口已关闭、仍在运行的项目排成一行，每项显示「项目名: 计数」，
 * 悬停显示全称；点项目名「打开」（新窗口直接挂回，会话不重启），悬停时出现的 × 「彻底关闭」（停止全部 agent、kill Monitor 脚本、停用项目）。
 */
function BackgroundBanner({ projects, busySlug, onOpen, onStop }: { projects: readonly OverviewProject[]; busySlug: string | null; onOpen(slug: string): void; onStop(slug: string): void }): React.JSX.Element {
  return (
    <div className="overview-background" data-testid="overview-background">
      <div className="overview-background-title">
        后台运行中 <span className="count">{projects.length}</span>
        <span className="overview-background-hint">窗口已关闭，agent、派单、Monitor、scheduler 仍在运行</span>
      </div>
      <div className="overview-background-row">
        {projects.map((p) => {
          const sum = backgroundSummary(p)
          return (
            <span key={p.slug} className="overview-background-item" data-testid={`overview-background-${p.slug}`} title={sum.full || p.name}>
              <button type="button" className="overview-background-open" onClick={() => onOpen(p.slug)} data-testid={`overview-open-${p.slug}`} title={`打开 ${p.name}${sum.full ? `（${sum.full}）` : ''}`}>
                {p.name}
              </button>
              {sum.counts.length > 0 ? (
                <span className="overview-background-counts">
                  :{' '}
                  {sum.counts.map((c, i) => (
                    <span key={c.abbr} className="overview-background-count" title={c.full}>
                      {i > 0 ? ', ' : ''}
                      {c.count} {c.abbr}
                    </span>
                  ))}
                </span>
              ) : null}
              <button
                type="button"
                className="overview-background-stop"
                disabled={busySlug === p.slug}
                onClick={() => onStop(p.slug)}
                data-testid={`overview-stop-${p.slug}`}
                aria-label={`彻底关闭 ${p.name}`}
                title="彻底关闭：停止全部 agent、kill Monitor 脚本并停用项目（有忙碌 agent 时先确认）"
              >
                {busySlug === p.slug ? '…' : '×'}
              </button>
            </span>
          )
        })}
      </div>
    </div>
  )
}

/**
 * 项目标题按钮（TK-311）：点击打开 / 切换到该项目窗口（已有窗口聚焦、后台挂回、已关闭新开），原生按钮自带 Enter / Space 键盘操作。
 * 图标与名字都在按钮里；悬停显示下划线与手型光标。
 */
function ProjectTitleButton({ name, icon, onOpen }: { name: string; icon?: React.JSX.Element; onOpen(): void }): React.JSX.Element {
  return (
    <button type="button" className="overview-project-title" onClick={onOpen} title="打开 / 切换到项目窗口" data-testid="overview-project-title">
      {icon}
      <span className="overview-project-name">{name}</span>
    </button>
  )
}

/** 每列最小宽度与列间距（与样式一致）：卡片宽度不足 360px 就减少列数。 */
const MASONRY_MIN_COLUMN = 360
const MASONRY_GAP = 12

/**
 * 总览卡片瀑布流（TK-395）：卡片按原顺序放进当前最矮的一列；列数随宽度变化，卡片高度由 ResizeObserver 量取，
 * 窗口缩放或卡片内容变化时重新分配。不用 CSS columns（那会把顺序变成先上下后左右）。
 */
function MasonryGrid({ keys, render }: { keys: readonly string[]; render(key: string): React.ReactNode }): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({})
  const observed = useRef(new Map<string, HTMLElement>())
  const cardObserver = useRef<ResizeObserver | null>(null)
  /** 卡片高度观察器（惰性创建：卡片的 ref 回调早于 effect 执行） */
  const getCardObserver = (): ResizeObserver => {
    cardObserver.current ??= new ResizeObserver((entries) => {
      setHeights((prev) => {
        let next: Record<string, number> | null = null
        for (const e of entries) {
          const key = (e.target as HTMLElement).dataset.masonryKey
          if (key === undefined) continue
          const h = e.target.getBoundingClientRect().height
          if (prev[key] !== h) next = { ...(next ?? prev), [key]: h }
        }
        return next ?? prev
      })
    })
    return cardObserver.current
  }

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const widthObserver = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    widthObserver.observe(box)
    const observedNow = observed.current
    return () => {
      widthObserver.disconnect()
      cardObserver.current?.disconnect()
      cardObserver.current = null
      observedNow.clear()
    }
  }, [])

  const attach = (key: string) => (el: HTMLElement | null) => {
    const prev = observed.current.get(key)
    if (prev === el) return
    if (prev) cardObserver.current?.unobserve(prev)
    observed.current.delete(key)
    if (el) {
      getCardObserver().observe(el)
      observed.current.set(key, el)
    }
  }

  const cols = masonryColumnCount(width, MASONRY_MIN_COLUMN, MASONRY_GAP)
  const assign = assignMasonryColumns(
    keys.map((k) => heights[k] ?? 0),
    cols,
    MASONRY_GAP
  )
  const columns: string[][] = Array.from({ length: cols }, () => [])
  keys.forEach((k, i) => columns[assign[i] ?? 0]?.push(k))
  return (
    <div className="overview-masonry" ref={boxRef} data-testid="overview-grid">
      {columns.map((ks, ci) => (
        <div key={ci} className="overview-masonry-col">
          {ks.map((k) => (
            <div key={k} data-masonry-key={k} ref={attach(k)}>
              {render(k)}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

/** Monitor 运行状态的中文（卡片「Monitor 与计划任务」分组）。 */
const MONITOR_STATE_TEXT: Record<MonitorView['status']['state'], string> = { starting: '启动中', running: '运行中', backoff: '重试中', failed: '出错', stopped: '已停止' }

/** scheduler 下次触发的相对时间：「下次 xx 后」，已到点显示「即将触发」。 */
const nextRunText = (iso: string, now: number): string => {
  const ms = Date.parse(iso) - now
  return ms <= 0 ? '即将触发' : `${formatWait(ms)}后`
}

function ProjectBlock({ p, now, config, onJump, onOpenProject, busy, onStop, onArchive }: { p: OverviewProject; now: number; config: Parameters<typeof ProjectIconView>[0]['project'] | undefined; onJump(ref: string): void; onOpenProject(): void; busy: boolean; onStop(): void; onArchive(): void }): React.JSX.Element {
  const stalled = p.active.flatMap((t) => {
    const ms = stalledForMs(t, now)
    return ms === undefined ? [] : [{ t, ms }]
  })
  const oldest = p.pending[0]
  const jobs = p.jobs ?? { monitors: [], schedulers: [] }
  const jobCount = jobs.monitors.length + jobs.schedulers.length
  const quiet = p.needsUser.length === 0 && p.sessions.length === 0 && p.monitors.length === 0 && stalled.length === 0 && p.active.length === 0 && p.pending.length === 0 && jobCount === 0
  return (
    <section className={`overview-project state-${p.state}`} data-testid={`overview-project-${p.slug}`}>
      <div className="overview-project-head">
        <ProjectTitleButton name={p.name} icon={config ? <ProjectIconView project={config} size={24} /> : undefined} onOpen={onOpenProject} />
        <span className={`overview-state overview-state-${p.state}`}>{STATE_LABEL[p.state]}</span>
        {/* 只有后台运行的项目显示「彻底关闭」（TK-397）：运行中 / 休眠 / 已关闭不显示 */}
        {p.state === 'background' ? (
          <button type="button" className="btn small danger overview-card-stop" disabled={busy} onClick={onStop} data-testid={`overview-card-stop-${p.slug}`} title="彻底关闭：停止全部 agent、kill Monitor 脚本并停用项目（有忙碌 agent 时先确认）">
            {busy ? '正在关闭…' : '彻底关闭'}
          </button>
        ) : null}
        <ArchiveButton
          slug={p.slug}
          className={`btn small overview-card-archive${p.state === 'background' ? '' : ' push'}`}
          disabled={busy}
          onClick={onArchive}
          testId={`overview-card-archive-${p.slug}`}
          title="归档：关闭项目、打包数据并删除各 worktree 以释放磁盘空间（未提交的改动会打包保存），可随时恢复"
        />
      </div>
      {p.roadmap.length > 0 ? <RoadmapBar roadmap={p.roadmap} onJump={onJump} /> : null}
      {p.needsUser.length > 0 ? (
        <Group title="等你回答" count={p.needsUser.length} tone="attention">
          {p.needsUser.map((d) => (
            <Row key={d.id} id={d.id} title={d.title} meta={`已等 ${since(d.since, now)}`} onClick={() => onJump(d.id)} unread={d.unread} />
          ))}
        </Group>
      ) : null}
      {p.sessions.length + p.monitors.length + stalled.length > 0 ? (
        <Group title="异常" count={p.sessions.length + p.monitors.length + stalled.length} tone="warn">
          {p.sessions.map((s) => (
            <Row key={`s:${s.name}`} id={p.labels?.[s.name] ?? s.role} title={s.problem} meta={s.name} onClick={() => onJump(workerRef(s.name))} />
          ))}
          {stalled.map(({ t, ms }) => (
            <Row key={`st:${t.id}`} id={t.id} title={t.title} meta={`停滞 ${formatWait(ms)}（${TASK_STATUS_LABEL[t.status]}）`} onClick={() => onJump(t.id)} />
          ))}
          {p.monitors.map((w) => (
            <Row key={`w:${w.name}`} id={w.name} title={w.problem} meta="monitor" onClick={() => onJump(monitorRef(w.name))} />
          ))}
        </Group>
      ) : null}
      {p.active.length > 0 ? (
        <Group title="执行中" count={p.active.length}>
          {p.active.map((t) => (
            <Row key={t.id} id={t.id} title={t.title} meta={`${TASK_STATUS_LABEL[t.status]}${t.assignee ? ` · ${p.labels?.[t.assignee] ?? t.assignee}` : ''}`} onClick={() => onJump(t.id)} />
          ))}
        </Group>
      ) : null}
      {jobCount > 0 ? (
        <Group title="Monitor 与计划任务" count={jobCount}>
          {jobs.monitors.map((m) => (
            <Row key={`m:${m.name}`} id={m.label} title={MONITOR_STATE_TEXT[m.state]} meta="monitor" onClick={() => onJump(monitorRef(m.name))} />
          ))}
          {jobs.schedulers.map((x) => (
            <Row key={`s:${x.id}`} id={x.id} title={x.name} meta={x.nextRunAt ? `下次 ${nextRunText(x.nextRunAt, now)}` : '未排定'} onClick={() => onJump(x.id)} />
          ))}
        </Group>
      ) : null}
      {oldest ? (
        <Group title="待派单" count={p.pending.length}>
          <div className="overview-pending-sum">
            最久已等 {since(oldest.since, now)}
            {oldest.reason ? `：${oldest.reason}` : ''}
          </div>
          {p.pending.slice(0, PENDING_SHOWN).map((t) => (
            <Row key={t.id} id={t.id} title={t.title} meta={t.reason ?? `已等 ${since(t.since, now)}`} onClick={() => onJump(t.id)} />
          ))}
          {p.pending.length > PENDING_SHOWN ? <div className="empty-hint">还有 {p.pending.length - PENDING_SHOWN} 个…</div> : null}
        </Group>
      ) : null}
      {quiet ? <div className="empty-hint">没有需要关注的事项</div> : null}
    </section>
  )
}

/**
 * Claude 额度条（TK-266）：5 小时与每周两条，显示已用百分比和重置时间；
 * 取不到数字时显示原因（额度未接入 / 已触顶，预计 hh:mm 重置 / 读取失败原因）。
 */
function QuotaBar({ quota, now }: { quota: QuotaUsage; now: number }): React.JSX.Element {
  const hasNumbers = quota.fiveHour !== undefined || quota.weekly !== undefined
  return (
    <div className="overview-quota" data-testid="overview-quota" data-source={quota.source}>
      <span className="overview-quota-title">Claude 额度</span>
      {hasNumbers ? (
        <>
          <QuotaMeter label="5 小时" w={quota.fiveHour} now={now} testid="quota-5h" />
          <QuotaMeter label="每周" w={quota.weekly} now={now} testid="quota-weekly" />
        </>
      ) : (
        <>
          <span className={`overview-quota-fallback${quota.limited ? ' limited' : ''}`} data-testid="quota-fallback">
            {quotaFallbackText(quota, now)}
          </span>
          {!quota.limited ? (
            <span className="overview-quota-how" data-testid="quota-how" title={QUOTA_HOW_TO}>
              如何接入？{QUOTA_HOW_TO}
            </span>
          ) : null}
        </>
      )}
    </div>
  )
}

function QuotaMeter({ label, w, now, testid }: { label: string; w: QuotaWindow | undefined; now: number; testid: string }): React.JSX.Element {
  const pct = w ? Math.round(w.usedPct) : 0
  const tone = pct >= 90 ? ' hot' : pct >= 70 ? ' warm' : ''
  return (
    <span className="quota-meter" data-testid={testid} title={w ? `${label}额度 ${quotaWindowText(w, now)}` : `${label}额度：没有数据`}>
      <span className="quota-label">{label}</span>
      <span className={`quota-track${tone}`}>
        <span className="quota-fill" style={{ width: `${pct}%` }} />
      </span>
      <span className="quota-text">{w ? quotaWindowText(w, now) : '无数据'}</span>
    </span>
  )
}

/**
 * Roadmap 进度条（TK-258）：每个阶段一段（等宽），段首是节点（圆点），节点下标注「P-n 标题」；
 * done 整段填满，active 按 已收尾/总数 部分填充并在末端标「当前」，planned 留空。点击节点或分段跳到该阶段。
 */
function RoadmapBar({ roadmap, onJump }: { roadmap: OverviewProject['roadmap']; onJump(ref: string): void }): React.JSX.Element {
  return (
    <div className="overview-roadmap" data-testid="overview-roadmap">
      <div className="roadmap-summary" data-testid="roadmap-summary">
        <span className="roadmap-summary-title">Roadmap</span>
        <span className="roadmap-summary-text">{roadmapSummary(roadmap)}</span>
      </div>
      <div className="roadmap-track">
        {roadmap.map((ph) => {
          const fill = phaseFill(ph)
          const full = `${ph.id} ${ph.title} · ${PHASE_STATUS_LABEL[ph.status]} · 已收尾 ${ph.finished} / ${ph.total}`
          return (
            <button key={ph.id} type="button" className={`roadmap-seg roadmap-${ph.status}`} title={full} aria-label={full} data-testid="roadmap-node" data-phase={ph.id} data-fill={fill} onClick={() => onJump(ph.id)}>
              <span className="roadmap-line">
                <span className="roadmap-dot" />
                <span className="roadmap-bar">
                  <span className="roadmap-fill" style={{ width: `${Math.round(fill * 100)}%` }} />
                  {ph.status === 'active' ? (
                    <span className="roadmap-now" style={{ left: `${Math.round(fill * 100)}%` }}>
                      当前
                    </span>
                  ) : null}
                </span>
              </span>
              <span className="roadmap-label">
                {ph.id} {ph.title}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Group({ title, count, tone, children }: { title: string; count: number; tone?: 'attention' | 'warn'; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className={`overview-group${tone ? ` tone-${tone}` : ''}`}>
      <div className="overview-group-title">
        {title} <span className="count">{count}</span>
      </div>
      {children}
    </div>
  )
}

function Row({ id, title, meta, onClick, unread }: { id: string; title: string; meta: string; onClick(): void; unread?: boolean }): React.JSX.Element {
  return (
    <button type="button" className="overview-row" onClick={onClick} title={`${id} ${title}`}>
      {unread ? <span className="unread-dot" role="img" aria-label="未读" title="未读" data-testid="overview-unread" /> : null}
      <span className="overview-row-id mono">{id}</span>
      <span className="overview-row-title">{title}</span>
      <span className="overview-row-meta">{meta}</span>
    </button>
  )
}
