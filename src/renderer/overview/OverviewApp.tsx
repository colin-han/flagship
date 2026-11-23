import { useCallback, useEffect, useRef, useState } from 'react'
import { formatWait, phaseFill, roadmapSummary, sortOverview, type OverviewProject, type OverviewSnapshot } from '@shared/overview'
import { PHASE_STATUS_LABEL } from '@shared/phases'
import { quotaFallbackText, quotaWindowText, type QuotaUsage, type QuotaWindow } from '@shared/quotaUsage'
import type { ProjectConfig } from '@shared/types'
import { useNow } from '../useNow'
import { stalledForMs } from '../attention'
import { TASK_STATUS_LABEL, watcherRef, workerRef } from '../components/labels'
import { ProjectIconView } from '../components/ProjectIconView'

const STATE_LABEL: Record<OverviewProject['state'], string> = { running: '运行中', hibernated: '休眠', closed: '已关闭' }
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

  const list = snapshot ? sortOverview(snapshot.projects) : []
  return (
    <div className="overview" data-testid="overview">
      <div className="overview-head">
        <h2>跨项目总览</h2>
      </div>
      {snapshot ? <QuotaBar quota={snapshot.quota} now={now} /> : null}
      {error ? <div className="form-error">加载总览失败：{error}</div> : null}
      {jumpError ? <div className="form-error">打开详情失败：{jumpError}</div> : null}
      {snapshot === null && !error ? <div className="empty-hint">正在汇总各项目…</div> : null}
      {snapshot !== null && list.length === 0 ? <div className="empty-hint">还没有项目</div> : null}
      <div className="overview-grid">
        {list.map((p) => (
          <ProjectBlock key={p.slug} p={p} now={now} config={projects.find((c) => c.slug === p.slug)} onJump={(ref) => jump(p.slug, ref)} />
        ))}
      </div>
    </div>
  )
}

function ProjectBlock({ p, now, config, onJump }: { p: OverviewProject; now: number; config: Parameters<typeof ProjectIconView>[0]['project'] | undefined; onJump(ref: string): void }): React.JSX.Element {
  const stalled = p.active.flatMap((t) => {
    const ms = stalledForMs(t, now)
    return ms === undefined ? [] : [{ t, ms }]
  })
  const oldest = p.pending[0]
  const quiet = p.needsUser.length === 0 && p.sessions.length === 0 && p.watchers.length === 0 && stalled.length === 0 && p.active.length === 0 && p.pending.length === 0
  return (
    <section className={`overview-project state-${p.state}`} data-testid={`overview-project-${p.slug}`}>
      <div className="overview-project-head">
        {config ? <ProjectIconView project={config} size={24} /> : null}
        <span className="overview-project-name">{p.name}</span>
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
      {p.sessions.length + p.watchers.length + stalled.length > 0 ? (
        <Group title="异常" count={p.sessions.length + p.watchers.length + stalled.length} tone="warn">
          {p.sessions.map((s) => (
            <Row key={`s:${s.name}`} id={p.labels?.[s.name] ?? s.role} title={s.problem} meta={s.name} onClick={() => onJump(workerRef(s.name))} />
          ))}
          {stalled.map(({ t, ms }) => (
            <Row key={`st:${t.id}`} id={t.id} title={t.title} meta={`停滞 ${formatWait(ms)}（${TASK_STATUS_LABEL[t.status]}）`} onClick={() => onJump(t.id)} />
          ))}
          {p.watchers.map((w) => (
            <Row key={`w:${w.name}`} id={w.name} title={w.problem} meta="watcher" onClick={() => onJump(watcherRef(w.name))} />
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
