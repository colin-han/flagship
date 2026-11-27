import { useCallback, useEffect, useRef, useState } from 'react'
import { formatWait, phaseFill, roadmapSummary, sortOverview, type OverviewBackgroundRun, type OverviewProject, type OverviewSnapshot } from '@shared/overview'
import { PHASE_STATUS_LABEL } from '@shared/phases'
import { quotaFallbackText, quotaWindowText, type QuotaUsage, type QuotaWindow } from '@shared/quotaUsage'
import type { ProjectConfig } from '@shared/types'
import { useNow } from '../useNow'
import { stalledForMs } from '../attention'
import { TASK_STATUS_LABEL, monitorRef, workerRef } from '../components/labels'
import { ProjectIconView } from '../components/ProjectIconView'
import { NetworkConfirmDialog } from '../components/NetworkConfirmDialog'

const STATE_LABEL: Record<OverviewProject['state'], string> = { running: '运行中', background: '后台运行', hibernated: '休眠', closed: '已关闭' }
/** 待派单最多列出的条数（其余只计数） */
const PENDING_SHOWN = 5

const since = (iso: string, now: number): string => formatWait(now - Date.parse(iso))

/**
 * 跨项目总览（TK-211）独立窗口（TK-252，hash #overview）：按项目分块显示等你回答、异常、执行中与待派单，
 * 点击条目在对应项目的主窗口打开详情（项目没有窗口就新开一个），总览窗口保持打开。
 * 数据由主进程汇总；状态变化时主进程推送 overviewChanged，这里再取快照（不轮询）。
 */
export function OverviewApp(): React.JSX.Element {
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

  const list = snapshot ? sortOverview(snapshot.projects) : []
  const background = list.filter((p) => p.state === 'background')
  return (
    <div className="overview" data-testid="overview">
      {/* 项目都在后台运行时，智能 Profile 的网络确认框在总览窗口弹出（TK-333） */}
      <NetworkConfirmDialog />
      <div className="overview-head">
        <h2>跨项目总览</h2>
      </div>
      {snapshot ? <QuotaBar quota={snapshot.quota} now={now} /> : null}
      {error ? <div className="form-error">加载总览失败：{error}</div> : null}
      {jumpError ? <div className="form-error">操作失败：{jumpError}</div> : null}
      {background.length > 0 ? <BackgroundBanner projects={background} now={now} busySlug={busySlug} onOpen={reopen} onStop={stop} /> : null}
      {snapshot === null && !error ? <div className="empty-hint">正在汇总各项目…</div> : null}
      {snapshot !== null && list.length === 0 ? <div className="empty-hint">还没有项目</div> : null}
      <div className="overview-grid">
        {list.map((p) => (
          <ProjectBlock key={p.slug} p={p} now={now} config={projects.find((c) => c.slug === p.slug)} onJump={(ref) => jump(p.slug, ref)} onOpenProject={() => reopen(p.slug)} />
        ))}
      </div>
    </div>
  )
}

/**
 * 后台运行中的项目（D-57）：窗口已关闭、仍在运行的项目醒目列在顶部，列出后台还在跑的会话 / Monitor / scheduler 与执行中任务数，
 * 每个项目可「打开」（新窗口直接挂回，会话不重启）或「彻底关闭」（停止全部 agent、kill Monitor 脚本、停用项目）。
 */
function BackgroundBanner({ projects, now, busySlug, onOpen, onStop }: { projects: readonly OverviewProject[]; now: number; busySlug: string | null; onOpen(slug: string): void; onStop(slug: string): void }): React.JSX.Element {
  return (
    <div className="overview-background" data-testid="overview-background">
      <div className="overview-background-title">
        后台运行中的项目 <span className="count">{projects.length}</span>
        <span className="overview-background-hint">窗口已关闭，agent、派单、Monitor、scheduler 仍在运行</span>
      </div>
      {projects.map((p) => (
        <div key={p.slug} className="overview-background-item" data-testid={`overview-background-${p.slug}`}>
          <div className="overview-background-head">
            <ProjectTitleButton name={p.name} onOpen={() => onOpen(p.slug)} />
            <button type="button" className="btn small" onClick={() => onOpen(p.slug)} data-testid={`overview-open-${p.slug}`}>
              打开
            </button>
            <button type="button" className="btn small danger" disabled={busySlug === p.slug} onClick={() => onStop(p.slug)} data-testid={`overview-stop-${p.slug}`} title="停止该项目的全部 agent、kill Monitor 脚本并停用项目（有忙碌 agent 时先确认）">
              {busySlug === p.slug ? '正在关闭…' : '彻底关闭'}
            </button>
          </div>
          {p.backgroundRun ? <BackgroundDetail run={p.backgroundRun} now={now} /> : null}
        </div>
      ))}
    </div>
  )
}

const SESSION_STATUS_TEXT: Partial<Record<string, string>> = { busy: '忙碌', idle: '空闲', starting: '启动中', dormant: '休眠', failed: '失败' }

function BackgroundDetail({ run, now }: { run: OverviewBackgroundRun; now: number }): React.JSX.Element {
  const busy = run.sessions.filter((s) => s.status === 'busy')
  const other = run.sessions.filter((s) => s.status !== 'busy')
  const nextIn = (iso: string): string => {
    const ms = Date.parse(iso) - now
    return ms <= 0 ? '即将触发' : `${formatWait(ms)}后`
  }
  return (
    <ul className="overview-background-detail">
      <li>
        <span className="k">会话</span>
        {run.sessions.length === 0 ? (
          <span className="v dim">会话均已休眠</span>
        ) : (
          <span className="v">
            {[...busy, ...other].map((s) => (
              <span key={s.name} className={`chip${s.status === 'busy' ? ' chip-busy' : ''}`} title={s.name}>
                {s.label} · {SESSION_STATUS_TEXT[s.status] ?? s.status}
              </span>
            ))}
          </span>
        )}
      </li>
      {run.monitors.length > 0 ? (
        <li>
          <span className="k">Monitor</span>
          <span className="v">
            {run.monitors.map((m) => (
              <span key={m.name} className="chip">
                {m.label}
              </span>
            ))}
          </span>
        </li>
      ) : null}
      {run.schedulers.length > 0 ? (
        <li>
          <span className="k">Scheduler</span>
          <span className="v">
            {run.schedulers.map((x) => (
              <span key={x.id} className="chip" title={x.title}>
                {x.id}（{x.name}）{x.nextRunAt ? ` · ${nextIn(x.nextRunAt)}` : ''}
              </span>
            ))}
          </span>
        </li>
      ) : null}
      {run.activeTasks > 0 ? (
        <li>
          <span className="k">执行中任务</span>
          <span className="v">{run.activeTasks}</span>
        </li>
      ) : null}
    </ul>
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

function ProjectBlock({ p, now, config, onJump, onOpenProject }: { p: OverviewProject; now: number; config: Parameters<typeof ProjectIconView>[0]['project'] | undefined; onJump(ref: string): void; onOpenProject(): void }): React.JSX.Element {
  const stalled = p.active.flatMap((t) => {
    const ms = stalledForMs(t, now)
    return ms === undefined ? [] : [{ t, ms }]
  })
  const oldest = p.pending[0]
  const quiet = p.needsUser.length === 0 && p.sessions.length === 0 && p.monitors.length === 0 && stalled.length === 0 && p.active.length === 0 && p.pending.length === 0
  return (
    <section className={`overview-project state-${p.state}`} data-testid={`overview-project-${p.slug}`}>
      <div className="overview-project-head">
        <ProjectTitleButton name={p.name} icon={config ? <ProjectIconView project={config} size={24} /> : undefined} onOpen={onOpenProject} />
        <span className={`overview-state overview-state-${p.state}`}>{STATE_LABEL[p.state]}</span>
      </div>
      {p.roadmap.length > 0 ? <RoadmapBar roadmap={p.roadmap} onJump={onJump} /> : null}
      {p.needsUser.length > 0 ? (
        <Group title="等你回答" count={p.needsUser.length} tone="attention">
          {p.needsUser.map((d) => (
            <Row key={d.id} id={d.id} title={d.title} meta={`已等 ${since(d.since, now)}`} onClick={() => onJump(d.id)} />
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
        <span className={`overview-quota-fallback${quota.limited ? ' limited' : ''}`} data-testid="quota-fallback">
          {quotaFallbackText(quota, now)}
        </span>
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

function Row({ id, title, meta, onClick }: { id: string; title: string; meta: string; onClick(): void }): React.JSX.Element {
  return (
    <button type="button" className="overview-row" onClick={onClick} title={`${id} ${title}`}>
      <span className="overview-row-id mono">{id}</span>
      <span className="overview-row-title">{title}</span>
      <span className="overview-row-meta">{meta}</span>
    </button>
  )
}
