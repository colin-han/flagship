import { Fragment, useEffect, useMemo, useState } from 'react'
import { sessionLabel, workerRef } from '@shared/workerIdentity'
import { ACTIVITY_ROLE, JEV_EVAL_ROLE, JEV_TRIAGE_ROLE, PROVIDER_LABEL, RESEARCH_ROLE, REVIEW_ROLE, type CostAgentRow, type CostByTask, type CostSeries, type CostSummary, type CostTimeline, type CostTotals } from '@shared/cost'
import {
  CATEGORY_LABEL,
  chartModel,
  customRangeProblem,
  filterSummary,
  formatPercent,
  formatTokens,
  formatCost,
  providerCostText,
  groupByOf,
  mergeByTask,
  mergeTimelines,
  RANGE_LABEL,
  rangeOf,
  shareOf,
  splitAgents,
  summaryCsv,
  taskRows,
  tasksCsv,
  taskStatuses,
  TASK_SORT_LABEL,
  tokensOf,
  type Metric,
  type RangePreset,
  type TaskSort
} from '../costLogic'
import { CostChart, CostLegend } from './CostCharts'
import { CostRealtimeView } from './CostRealtimeView'
import { RunStatusView } from './RunStatusView'
import { ProjectIconView } from '../components/ProjectIconView'
import { TitleBar } from '../components/TitleBar'
import { useAppStatusFeeds } from '../useAppStatusFeeds'
import type { ProjectConfig } from '@shared/types'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
type Tab = 'overview' | 'realtime' | 'agents' | 'tasks'
type SeriesMode = 'module' | 'project' | 'agent'
const SERIES_LABEL: Record<SeriesMode, string> = { module: '按模块', project: '按项目', agent: '按 agent' }

interface Data {
  summary: CostSummary
  timeline: CostTimeline
  byTask: CostByTask
}

/** 一次拉取当前筛选下的全部数据：全部项目不传 project；子集逐个项目查询后在前端合并（时间线 / 按任务接口一次只接受一个项目）。 */
async function fetchCostData(range: { from?: string; to?: string }, groupBy: 'day' | 'hour', series: CostSeries, expandWorkers: boolean, selected: ReadonlySet<string> | null): Promise<Data> {
  const api = window.flagship
  const summary = await api.costSummary({ range })
  const perProject: Array<string | undefined> = selected === null ? [undefined] : [...selected]
  const [timelines, byTasks] = await Promise.all([
    Promise.all(perProject.map((p) => api.costTimeline({ range, groupBy, series, expandWorkers, ...(p ? { project: p } : {}) }))),
    Promise.all(perProject.map((p) => api.costByTask({ range, ...(p ? { project: p } : {}) })))
  ])
  const emptyTimeline: CostTimeline = { buckets: [], series: [] }
  return { summary, timeline: timelines.length > 0 ? mergeTimelines(timelines) : emptyTimeline, byTask: mergeByTask(byTasks) }
}

/** 拉取并实时刷新：刷新时保留旧数据（只有首次加载显示骨架屏），请求乱序 / 筛选变化时丢弃过期结果；订阅 costUpdated 防抖后刷新。 */
function useCostData(range: { from?: string; to?: string }, groupBy: 'day' | 'hour', series: CostSeries, expandWorkers: boolean, selected: ReadonlySet<string> | null): { data: Data | null; error: string | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const slugsKey = selected === null ? '*' : [...selected].sort().join(',')
  const rangeKey = `${range.from ?? ''}|${range.to ?? ''}`

  useEffect(() => {
    // 依赖只放键值（Set / 对象每次渲染都是新引用），请求参数从键值还原。
    const [from, to] = rangeKey.split('|')
    const r = { ...(from ? { from } : {}), ...(to ? { to } : {}) }
    const sel = slugsKey === '*' ? null : new Set(slugsKey === '' ? [] : slugsKey.split(','))
    let alive = true
    fetchCostData(r, groupBy, series, expandWorkers, sel)
      .then((d) => {
        if (!alive) return
        setData(d)
        setError(null)
      })
      .catch((e: unknown) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
  }, [rangeKey, groupBy, series, expandWorkers, slugsKey, tick])

  // 实时：订阅成本更新（后台增量扫描有新增就推送）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    void window.flagship.costSubscribe(true).catch(() => undefined)
    const off = window.flagship.onCostUpdated(() => {
      clearTimeout(timer)
      timer = setTimeout(() => setTick((t) => t + 1), 400)
    })
    return () => {
      clearTimeout(timer)
      off()
      void window.flagship.costSubscribe(false).catch(() => undefined)
    }
  }, [])

  return { data, error, loading: data === null && error === null, reload: () => setTick((t) => t + 1) }
}

function Skeleton(): React.JSX.Element {
  return (
    <div className="skeleton-list" data-testid="cost-skeleton" aria-label="加载中">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div className="skeleton-row" key={i} style={{ width: `${95 - i * 8}%` }} />
      ))}
    </div>
  )
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Tokens({ t }: { t: CostTotals }): React.JSX.Element {
  return (
    <span className="mono" title={`输入 ${t.tokens.input.toLocaleString()} · 输出 ${t.tokens.output.toLocaleString()} · 缓存读 ${t.tokens.cacheRead.toLocaleString()} · 缓存写 ${t.tokens.cacheWrite.toLocaleString()}`}>
      {formatTokens(tokensOf(t))}
    </span>
  )
}

function Money({ t }: { t: CostTotals }): React.JSX.Element {
  return (
    <span className="mono">
      {formatCost(t)}
      {t.unpricedMessages > 0 ? (
        <span className="cost-unpriced" title={`${t.unpricedMessages} 条消息的模型没有价格，只统计了 tokens，金额不含这部分`}>
          {' '}
          未定价 {t.unpricedMessages}
        </span>
      ) : null}
    </span>
  )
}

function Overview({ data, series, setSeries, expandWorkers, setExpandWorkers }: { data: Data; series: SeriesMode; setSeries: (s: SeriesMode) => void; expandWorkers: boolean; setExpandWorkers: (v: boolean) => void }): React.JSX.Element {
  const [metric, setMetric] = useState<Metric>('cost')
  const [kind, setKind] = useState<'line' | 'bar'>('line')
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const t = data.summary.totals
  const costModel = useMemo(() => chartModel(data.timeline, 'cost', hidden), [data.timeline, hidden])
  const cnyModel = useMemo(() => chartModel(data.timeline, 'costCny', hidden), [data.timeline, hidden])
  const hasCny = t.costCny > 0
  const tokenModel = useMemo(() => chartModel(data.timeline, 'tokens', hidden), [data.timeline, hidden])
  const model = metric === 'cost' ? costModel : metric === 'costCny' ? cnyModel : tokenModel
  const toggle = (key: string): void =>
    setHidden((h) => {
      const next = new Set(h)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const parts: Array<[string, number]> = [
    ['输入', t.tokens.input],
    ['输出', t.tokens.output],
    ['缓存读', t.tokens.cacheRead],
    ['缓存写', t.tokens.cacheWrite]
  ]
  const total = tokensOf(t)
  return (
    <>
      <div className="cost-cards">
        <div className="cost-card">
          <div className="cost-card-label">总金额（估算）</div>
          <div className="cost-card-value mono" data-testid="cost-total">
            {formatCost(t)}
          </div>
          {Object.keys(t.providers).length > 1 || t.providers.glm ? (
            <div className="cost-token-parts" data-testid="cost-providers">
              {(['claude', 'glm', 'jev', 'other'] as const).map((p) => {
                const text = providerCostText(t, p)
                return text ? (
                  <span key={p}>
                    {PROVIDER_LABEL[p]} <b className="mono">{text}</b>
                  </span>
                ) : null
              })}
            </div>
          ) : null}
          {t.unpricedMessages > 0 ? <div className="cost-unpriced">另有 {t.unpricedMessages} 条消息未定价</div> : null}
        </div>
        <div className="cost-card">
          <div className="cost-card-label">总 tokens</div>
          <div className="cost-card-value mono">{formatTokens(total)}</div>
          <div className="cost-token-parts">
            {parts.map(([label, v]) => (
              <span key={label} title={v.toLocaleString()}>
                {label} <b className="mono">{formatTokens(v)}</b> <em>{formatPercent(shareOf(v, total))}</em>
              </span>
            ))}
          </div>
        </div>
        <div className="cost-card">
          <div className="cost-card-label">消息数</div>
          <div className="cost-card-value mono">{t.messages.toLocaleString()}</div>
        </div>
      </div>
      <div className="cost-toolbar">
        <div className="cost-seg" role="group" aria-label="图表类型">
          <button type="button" className={kind === 'line' ? 'on' : ''} onClick={() => setKind('line')}>
            折线图
          </button>
          <button type="button" className={kind === 'bar' ? 'on' : ''} onClick={() => setKind('bar')}>
            堆叠柱状图
          </button>
        </div>
        <div className="cost-seg" role="group" aria-label="指标">
          <button type="button" className={metric === 'cost' ? 'on' : ''} onClick={() => setMetric('cost')}>
            {hasCny ? '金额（$）' : '金额'}
          </button>
          {hasCny ? (
            <button type="button" className={metric === 'costCny' ? 'on' : ''} onClick={() => setMetric('costCny')} title="GLM 国内站按人民币计价，与美元分开显示">
              金额（¥）
            </button>
          ) : null}
          <button type="button" className={metric === 'tokens' ? 'on' : ''} onClick={() => setMetric('tokens')}>
            tokens
          </button>
        </div>
        <div className="cost-seg" role="group" aria-label="分组">
          {(Object.keys(SERIES_LABEL) as SeriesMode[]).map((s) => (
            <button type="button" key={s} className={series === s ? 'on' : ''} onClick={() => { setHidden(new Set()); setSeries(s) }}>
              {SERIES_LABEL[s]}
            </button>
          ))}
        </div>
        {series === 'module' ? (
          <label className="cost-check">
            <input type="checkbox" checked={expandWorkers} onChange={(e) => setExpandWorkers(e.target.checked)} /> 展开各 worker
          </label>
        ) : null}
      </div>
      <CostChart model={model} costModel={costModel} cnyModel={cnyModel} tokenModel={tokenModel} metric={metric} hidden={hidden} kind={kind} />
      <CostLegend model={model} metric={metric} hidden={hidden} onToggle={toggle} />
    </>
  )
}

/** agent 行名称：带编号的会话显示 `W-n（显示名）`，其余保持会话名。 */
function agentLabel(cfg: ProjectConfig | undefined, a: CostAgentRow): string {
  const sc = cfg?.sessions.find((x) => x.role === a.role)
  if (a.role === JEV_TRIAGE_ROLE || a.role === JEV_EVAL_ROLE || a.role === ACTIVITY_ROLE || a.role === REVIEW_ROLE || a.role === RESEARCH_ROLE) return a.role // 没有会话名，直接显示角色（TK-485 / TK-540 / TK-556）
  return sc && sc.workerId !== undefined ? sessionLabel(sc) : a.session
}

/** agent 筛选下拉的文案：带编号的会话显示 `显示名 (W-n)`（取第一个有该角色的项目），其余保持角色名（TK-294）。 */
function agentOption(role: string, cfgs: readonly (ProjectConfig | undefined)[]): string {
  for (const cfg of cfgs) {
    const sc = cfg?.sessions.find((x) => x.role === role)
    if (sc && sc.workerId !== undefined) return sc.displayName ? `${sc.displayName} (${workerRef(sc.workerId)})` : workerRef(sc.workerId)
  }
  return role
}

function AgentTable({ summary, configs, onPickAgent }: { summary: CostSummary; configs: ReadonlyMap<string, ProjectConfig>; onPickAgent: (role: string) => void }): React.JSX.Element {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const total = summary.totals.costUsd
  if (summary.projects.length === 0) return <div className="empty-hint">没有项目数据</div>
  const row = (a: CostAgentRow, projectTotal: number, slug: string): React.JSX.Element => (
    <tr key={a.session} className="cost-agent-row" onClick={() => onPickAgent(a.role)} title="点击查看该 agent 参与的任务">
      <td className="cost-indent" title={a.session}>{agentLabel(configs.get(slug), a)}</td>
      <td className="mono">{a.group === 'infra' ? 'infra' : 'worker'}</td>
      <td className="num">
        <Money t={a.totals} />
      </td>
      <td className="num">
        <Tokens t={a.totals} />
      </td>
      <td>
        <div className="cost-bar" aria-hidden>
          <i style={{ width: `${shareOf(a.totals.costUsd, projectTotal) * 100}%` }} />
        </div>
      </td>
      <td className="num mono">{formatPercent(shareOf(a.totals.costUsd, projectTotal))}</td>
    </tr>
  )
  return (
    <table className="cost-table">
      <thead>
        <tr>
          <th>项目 / 会话</th>
          <th>分组</th>
          <th className="num">金额</th>
          <th className="num">tokens</th>
          <th>占比</th>
          <th className="num">%</th>
        </tr>
      </thead>
      <tbody>
        {summary.projects.map((p) => {
          const expanded = open.has(p.slug)
          const g = splitAgents(p.agents)
          return (
            <Fragment key={p.slug}>
              <tr className="cost-project-row" onClick={() => setOpen((o) => { const n = new Set(o); if (n.has(p.slug)) n.delete(p.slug); else n.add(p.slug); return n })} aria-expanded={expanded}>
                <td>
                  <span className="caret">{expanded ? '▾' : '▸'}</span> <span className="cost-project-name">{configs.get(p.slug) ? <ProjectIconView project={configs.get(p.slug) as ProjectConfig} size={18} /> : null}{p.name}</span>
                </td>
                <td />
                <td className="num">
                  <Money t={p.totals} />
                </td>
                <td className="num">
                  <Tokens t={p.totals} />
                </td>
                <td>
                  <div className="cost-bar" aria-hidden>
                    <i style={{ width: `${shareOf(p.totals.costUsd, total) * 100}%` }} />
                  </div>
                </td>
                <td className="num mono">{formatPercent(shareOf(p.totals.costUsd, total))}</td>
              </tr>
              {expanded ? [...g.worker, ...g.infra].map((a) => row(a, p.totals.costUsd, p.slug)) : null}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

function TaskTable({ data, configs, projectNames, agent, setAgent, openTask }: { data: CostByTask; configs: ReadonlyMap<string, ProjectConfig>; projectNames: Map<string, string>; agent: string | null; setAgent: (a: string | null) => void; openTask: (project: string, id: string) => void }): React.JSX.Element {
  const [status, setStatus] = useState<string | null>(null)
  const [sort, setSort] = useState<TaskSort>('cost')
  const views = useMemo(() => taskRows(data.tasks, { status, agent }, sort), [data.tasks, status, agent, sort])
  const roles = useMemo(() => [...new Set(data.tasks.flatMap((t) => t.byAgent.map((a) => a.role)))].sort(), [data.tasks])
  const roleOption = (role: string): string => agentOption(role, data.tasks.map((t) => configs.get(t.project)))
  return (
    <>
      <div className="cost-toolbar">
        <label className="cost-field">
          排序
          <select value={sort} onChange={(e) => setSort(e.target.value as TaskSort)}>
            {(Object.keys(TASK_SORT_LABEL) as TaskSort[]).map((s) => (
              <option key={s} value={s}>
                {TASK_SORT_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        <label className="cost-field">
          状态
          <select value={status ?? ''} onChange={(e) => setStatus(e.target.value === '' ? null : e.target.value)}>
            <option value="">全部</option>
            {taskStatuses(data.tasks).map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="cost-field">
          agent
          <select value={agent ?? ''} onChange={(e) => setAgent(e.target.value === '' ? null : e.target.value)}>
            <option value="">全部</option>
            {roles.map((r) => (
              <option key={r} value={r}>
                {roleOption(r)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <table className="cost-table">
        <thead>
          <tr>
            <th>任务</th>
            <th>标题</th>
            <th>项目</th>
            <th>状态</th>
            <th className="num">{agent ? `${roleOption(agent)} 金额` : '金额'}</th>
            <th>agent 拆分</th>
          </tr>
        </thead>
        <tbody>
          {views.map((v) => {
            const r = v.row
            return (
              <tr key={`${r.project}/${r.id}`}>
                <td>
                  <button type="button" className="link-button mono" onClick={() => openTask(r.project, r.id)} title="在项目窗口中打开任务详情">
                    {r.id}
                  </button>
                </td>
                <td className="cost-title" title={r.title}>
                  {r.title}
                </td>
                <td>{projectNames.get(r.project) ?? r.project}</td>
                <td>{r.status}</td>
                <td className="num mono">{formatCost({ costUsd: v.shownCostUsd, costCny: v.shownCostCny })}</td>
                <td>
                  <div className="cost-stack" title={r.byAgent.map((a) => `${a.role} ${formatCost(a.totals)}`).join('\n')}>
                    {r.byAgent.map((a, i) => (
                      <i key={a.role} style={{ width: `${shareOf(a.totals.costUsd, r.totals.costUsd) * 100}%`, background: `var(--cost-c${i % 6})` }} />
                    ))}
                  </div>
                </td>
              </tr>
            )
          })}
          {views.length === 0 ? (
            <tr>
              <td colSpan={6} className="empty-hint">
                没有符合条件的任务
              </td>
            </tr>
          ) : null}
        </tbody>
        <tfoot>
          {(Object.keys(CATEGORY_LABEL) as Array<keyof typeof CATEGORY_LABEL>).map((c) => (
            <tr key={c} className="cost-category-row">
              <td colSpan={4}>{CATEGORY_LABEL[c]}（非任务成本）</td>
              <td className="num">
                <Money t={data.categories[c]} />
              </td>
              <td>
                <Tokens t={data.categories[c]} />
              </td>
            </tr>
          ))}
        </tfoot>
      </table>
    </>
  )
}

/** 状态窗口（独立窗口）：「成本」页（筛选、总览曲线、按项目 → agent、按任务）与「运行状态」页。 */
export function CostApp(): React.JSX.Element {
  useAppStatusFeeds()
  const [preset, setPreset] = useState<RangePreset>('7d')
  const [custom, setCustom] = useState<{ from?: string; to?: string }>({})
  const [selected, setSelected] = useState<ReadonlySet<string> | null>(null)
  const [tab, setTab] = useState<Tab>('overview')
  const [page, setPage] = useState<'cost' | 'run'>('cost')
  const [series, setSeries] = useState<SeriesMode>('module')
  const [expandWorkers, setExpandWorkers] = useState(false)
  const [agentFilter, setAgentFilter] = useState<string | null>(null)
  const [projectMenu, setProjectMenu] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const customProblem = preset === 'custom' ? customRangeProblem(custom) : null
  const range = useMemo(() => rangeOf(preset, new Date(), custom), [preset, custom])
  const effectiveSeries: CostSeries = series
  const { data, error, loading, reload } = useCostData(customProblem ? {} : range, groupByOf(preset), effectiveSeries, expandWorkers, selected)

  const everything = data?.summary
  const projects = useMemo(() => everything?.projects ?? [], [everything])
  const visible = useMemo(() => (everything ? filterSummary(everything, selected) : null), [everything, selected])
  const [configs, setConfigs] = useState<ReadonlyMap<string, ProjectConfig>>(new Map())
  useEffect(() => {
    let alive = true
    window.flagship
      .listProjects()
      .then((list) => alive && setConfigs(new Map(list.map((c) => [c.slug, c]))))
      .catch(() => undefined) // 图标取不到时只是不显示
    return () => {
      alive = false
    }
  }, [])
  const names = useMemo(() => new Map(projects.map((p) => [p.slug, p.name])), [projects])
  const toggleProject = (slug: string): void => {
    const current = selected ?? new Set(projects.map((p) => p.slug))
    const next = new Set(current)
    if (next.has(slug)) next.delete(slug)
    else next.add(slug)
    setSelected(next.size === projects.length ? null : next)
  }
  const openTask = (project: string, id: string): void => {
    setActionError(null)
    window.flagship.openTaskInProject(project, id).catch((e: unknown) => setActionError(`打开任务失败：${errMsg(e)}`))
  }
  const exportCsv = (): void => {
    if (!data || !visible) return
    if (tab === 'tasks') download('flagship-cost-tasks.csv', tasksCsv(taskRows(data.byTask.tasks, { status: null, agent: agentFilter }, 'cost'), data.byTask.categories))
    else download('flagship-cost-projects.csv', summaryCsv(visible))
  }

  const pageNav = (
    <nav className="cost-seg run-pages" role="tablist" aria-label="页面">
      {([['cost', '成本'], ['run', '运行状态']] as const).map(([k, label]) => (
        <button type="button" role="tab" key={k} aria-selected={page === k} className={page === k ? 'on' : ''} onClick={() => setPage(k)}>
          {label}
        </button>
      ))}
    </nav>
  )

  if (page === 'run')
    return (
      <div className="cost-app" data-testid="cost-app">
        <TitleBar title="状态" />
        <header className="cost-header">
          <div className="cost-title-row">
            <h1>状态窗口</h1>
            {pageNav}
          </div>
        </header>
        <RunStatusView />
      </div>
    )

  return (
    <div className="cost-app" data-testid="cost-app">
      <TitleBar title="状态" />
      <header className="cost-header">
        <div className="cost-title-row">
          <h1>状态窗口</h1>
          {pageNav}
          <span className="cost-disclaimer">按 API 价格估算，订阅用户的实际支出可能不同</span>
        </div>
        <div className="cost-filters">
          {tab !== 'realtime' ? (
            <div className="cost-seg" role="group" aria-label="时间范围">
              {(Object.keys(RANGE_LABEL) as RangePreset[]).map((p) => (
                <button type="button" key={p} className={preset === p ? 'on' : ''} onClick={() => setPreset(p)}>
                  {RANGE_LABEL[p]}
                </button>
              ))}
            </div>
          ) : null}
          {preset === 'custom' && tab !== 'realtime' ? (
            <span className="cost-custom">
              <input type="date" value={custom.from ?? ''} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} aria-label="开始日期" />
              <span>至</span>
              <input type="date" value={custom.to ?? ''} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} aria-label="结束日期" />
              {customProblem ? <em className="field-error">{customProblem}</em> : null}
            </span>
          ) : null}
          <div className="cost-projects">
            <button type="button" className="btn small" aria-expanded={projectMenu} onClick={() => setProjectMenu((v) => !v)}>
              项目：{selected === null ? '全部' : `${selected.size}/${projects.length}`} ▾
            </button>
            {projectMenu ? (
              <div className="cost-project-menu" role="menu">
                {projects.map((p) => (
                  <label key={p.slug}>
                    <input type="checkbox" checked={selected === null || selected.has(p.slug)} onChange={() => toggleProject(p.slug)} /> {configs.get(p.slug) ? <ProjectIconView project={configs.get(p.slug) as ProjectConfig} size={16} /> : null} {p.name}
                  </label>
                ))}
                <button type="button" className="link-button" onClick={() => setSelected(null)}>
                  全选
                </button>
              </div>
            ) : null}
          </div>
          <button type="button" className="btn small" onClick={exportCsv} disabled={!data || tab === 'overview' || tab === 'realtime'} title={tab === 'overview' ? '切到"按项目 / agent"或"按任务"后可导出当前视图' : '导出当前视图为 CSV'}>
            导出 CSV
          </button>
        </div>
        <nav className="cost-tabs" role="tablist">
          {([['overview', '总览'], ['realtime', '实时'], ['agents', '按项目 / agent'], ['tasks', '按任务']] as Array<[Tab, string]>).map(([k, label]) => (
            <button type="button" role="tab" key={k} aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </nav>
      </header>
      <main className="cost-body">
        {error !== null ? (
          <div className="git-error" role="alert">
            加载成本数据失败：{error}{' '}
            <button type="button" className="link-button" onClick={reload}>
              重试
            </button>
          </div>
        ) : null}
        {actionError !== null ? <div className="git-error">{actionError}</div> : null}
        {tab === 'realtime' ? (
          <CostRealtimeView projects={selected === null ? null : [...selected]} />
        ) : loading && !data ? (
          <Skeleton />
        ) : data && visible ? (
          tab === 'overview' ? (
            <Overview data={{ ...data, summary: visible }} series={series} setSeries={setSeries} expandWorkers={expandWorkers} setExpandWorkers={setExpandWorkers} />
          ) : tab === 'agents' ? (
            <AgentTable summary={visible} configs={configs} onPickAgent={(role) => { setAgentFilter(role); setTab('tasks') }} />
          ) : (
            <TaskTable data={data.byTask} configs={configs} projectNames={names} agent={agentFilter} setAgent={setAgentFilter} openTask={openTask} />
          )
        ) : null}
      </main>
    </div>
  )
}
