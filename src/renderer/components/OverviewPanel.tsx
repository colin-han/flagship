import { useCallback, useEffect, useRef, useState } from 'react'
import { formatWait, sortOverview, type OverviewProject, type OverviewSnapshot } from '@shared/overview'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { stalledForMs } from '../attention'
import { TASK_STATUS_LABEL, watcherRef, workerRef } from './labels'
import { ProjectIconView } from './ProjectIconView'
import { KbdHint } from './KbdHint'

const STATE_LABEL: Record<OverviewProject['state'], string> = { running: '运行中', hibernated: '休眠', closed: '已关闭' }
/** 待派单最多列出的条数（其余只计数） */
const PENDING_SHOWN = 5

const since = (iso: string, now: number): string => formatWait(now - Date.parse(iso))

/**
 * 跨项目总览（TK-211）：按项目分块显示等你回答、异常、执行中与待派单，点击条目跳到对应项目的详情。
 * 数据由主进程汇总；状态变化时主进程推送 overviewChanged，这里再取快照（不轮询）。
 */
export function OverviewPanel(): React.JSX.Element {
  const close = useStore((s) => s.closeOverview)
  const jump = useStore((s) => s.overviewJump)
  const projects = useStore((s) => s.projects)
  const currentSlug = useStore((s) => s.currentSlug)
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
    const offs = [window.flagship.onOverviewChanged(load), window.flagship.onProjectsChanged(load)]
    return () => offs.forEach((off) => off())
  }, [load])

  const list = snapshot ? sortOverview(snapshot.projects) : []
  return (
    <div className="overview" data-testid="overview">
      <div className="overview-head">
        <h2>跨项目总览</h2>
        <KbdHint keys={shortcutKeys('overview')} className="kbd-hint-inline" />
        <span className="overview-spacer" />
        <button type="button" className="btn small" onClick={close}>
          关闭
        </button>
      </div>
      {error ? <div className="form-error">加载总览失败：{error}</div> : null}
      {snapshot === null && !error ? <div className="empty-hint">正在汇总各项目…</div> : null}
      {snapshot !== null && list.length === 0 ? <div className="empty-hint">还没有项目</div> : null}
      <div className="overview-grid">
        {list.map((p) => (
          <ProjectBlock key={p.slug} p={p} now={now} current={p.slug === currentSlug} config={projects.find((c) => c.slug === p.slug)} onJump={(ref) => void jump(p.slug, ref)} />
        ))}
      </div>
    </div>
  )
}

function ProjectBlock({ p, now, current, config, onJump }: { p: OverviewProject; now: number; current: boolean; config: Parameters<typeof ProjectIconView>[0]['project'] | undefined; onJump(ref: string): void }): React.JSX.Element {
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
        {current ? <span className="overview-current">当前窗口</span> : null}
        <span className={`overview-state overview-state-${p.state}`}>{STATE_LABEL[p.state]}</span>
      </div>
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
            <Row key={`s:${s.name}`} id={s.role} title={s.problem} meta={s.name} onClick={() => onJump(workerRef(s.name))} />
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
            <Row key={t.id} id={t.id} title={t.title} meta={`${TASK_STATUS_LABEL[t.status]}${t.assignee ? ` · ${t.assignee}` : ''}`} onClick={() => onJump(t.id)} />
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
