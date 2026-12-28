import { useCallback, useEffect, useState } from 'react'
import { MESSAGE_SOURCE_LABEL, type DurationSummary, type RunStats, type StatGranularity, type StatItem } from '@shared/runStats'
import { bucketLabel, niceMax } from '../costLogic'
import { DAY_RANGES, DEFAULT_DAYS, formatDuration, formatTime, percent } from '../runStatsLogic'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const REFRESH_MS = 60_000

const W = 860
const H = 220
const PAD = { l: 72, r: 12, t: 18, b: 28 }

interface Bar {
  bucket: string
  /** null = 这一时段没有数据，不画（不是 0） */
  value: number | null
  label?: string
  tip: string
  /** 并排的第二组；undefined = 这张图只有一组 */
  value2?: number | null
}

/** 柱状图：复用成本曲线的样式类与配色。第二组数（value2）与第一组并排对比。 */
function BarChart({ bars, format, max, label }: { bars: Bar[]; format: (v: number) => string; max?: number; label: string }): React.JSX.Element {
  const top = max ?? niceMax(Math.max(0, ...bars.map((b) => Math.max(b.value ?? 0, b.value2 ?? 0))))
  const paired = bars.some((b) => b.value2 !== undefined)
  const innerW = W - PAD.l - PAD.r
  const innerH = H - PAD.t - PAD.b
  const slot = innerW / Math.max(1, bars.length)
  const y = (v: number): number => PAD.t + innerH - (v / top) * innerH
  const every = Math.max(1, Math.ceil(bars.length / 10))
  return (
    <div className="cost-chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="cost-chart" role="img" aria-label={label}>
        {[0, 0.25, 0.5, 0.75, 1].map((r) => (
          <g key={r}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(r * top)} y2={y(r * top)} className="cost-grid" />
            <text x={PAD.l - 6} y={y(r * top) + 4} textAnchor="end" className="cost-axis">
              {format(r * top)}
            </text>
          </g>
        ))}
        {bars.map((b, i) => (
          <g key={b.bucket}>
            {b.value !== null ? (
              <rect x={PAD.l + slot * i + slot * 0.15} y={y(b.value)} width={slot * (paired ? 0.35 : 0.7)} height={Math.max(1, PAD.t + innerH - y(b.value))} fill="var(--cost-c0)" data-testid="run-bar">
                <title>{b.tip}</title>
              </rect>
            ) : null}
            {b.value2 !== undefined && b.value2 !== null ? (
              <rect x={PAD.l + slot * i + slot * 0.5} y={y(b.value2)} width={slot * 0.35} height={Math.max(1, PAD.t + innerH - y(b.value2))} fill="var(--cost-c1)" data-testid="run-bar-result">
                <title>{b.tip}</title>
              </rect>
            ) : null}
            {b.label && b.value !== null && bars.length <= 31 ? (
              <text x={PAD.l + slot * (i + 0.5)} y={y(b.value) - 4} textAnchor="middle" className="cost-axis">
                {b.label}
              </text>
            ) : null}
            {i % every === 0 ? (
              <text x={PAD.l + slot * (i + 0.5)} y={H - 8} textAnchor="middle" className="cost-axis">
                {bucketLabel(b.bucket)}
              </text>
            ) : null}
          </g>
        ))}
      </svg>
    </div>
  )
}

function Card({ label, value, sub, testId }: { label: string; value: string; sub?: string; testId?: string }): React.JSX.Element {
  return (
    <div className="cost-card" data-testid={testId}>
      <div className="cost-card-label">{label}</div>
      <div className="cost-card-value">{value}</div>
      {sub ? <div className="cost-token-parts">{sub}</div> : null}
    </div>
  )
}

const summaryLine = (d: DurationSummary): string => (d.count === 0 ? '无记录' : `中位数 ${formatDuration(d.medianMs)} · 九成在 ${formatDuration(d.p90Ms)} 内 · ${d.count} 次`)

function ItemTable({ items, names, msLabel, onOpen, testId }: { items: StatItem[]; names: ReadonlyMap<string, string>; msLabel: string; onOpen: (i: StatItem) => void; testId: string }): React.JSX.Element {
  if (items.length === 0) return <div className="empty-hint">没有</div>
  return (
    <table className="cost-table" data-testid={testId}>
      <thead>
        <tr>
          <th>发出时间</th>
          <th>项目</th>
          <th>位置</th>
          <th>消息</th>
          <th className="num">{msLabel}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={`${i.project}-${i.source}-${i.ref}-${i.sentAt}`}>
            <td>{formatTime(i.sentAt)}</td>
            <td>{names.get(i.project) ?? i.project}</td>
            <td>{MESSAGE_SOURCE_LABEL[i.source]}</td>
            <td className="cost-title">
              <button type="button" className="link-button" onClick={() => onOpen(i)} title="打开原消息">
                {i.preview || i.ref}
              </button>
              {i.inferred ? <span className="run-tag">推测</span> : null}
            </td>
            <td className="num">{formatDuration(i.ms)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** 状态窗口的「运行状态」页（TK-558）。 */
export function RunStatusView(): React.JSX.Element {
  const [granularity, setGranularity] = useState<StatGranularity>('day')
  const [days, setDays] = useState(DEFAULT_DAYS.day)
  const [project, setProject] = useState('')
  const [excludeInferred, setExcludeInferred] = useState(false)
  const [deductSleep, setDeductSleep] = useState(true)
  const [data, setData] = useState<RunStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((n) => n + 1), [])

  useEffect(() => {
    let alive = true
    window.flagship
      .getRunStats({ granularity, days, excludeInferred, deductSleep, ...(project ? { projects: [project] } : {}) })
      .then((r) => {
        if (!alive) return
        setData(r)
        setError(null)
      })
      .catch((e: unknown) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
  }, [granularity, days, project, excludeInferred, deductSleep, tick])
  useEffect(() => {
    const timer = setInterval(reload, REFRESH_MS)
    return () => clearInterval(timer)
  }, [reload])

  const names = new Map((data?.projects ?? []).map((p) => [p.slug, p.name]))
  const open = (i: StatItem): void => {
    window.flagship.openRunStatMessage(i.project, i.ref).catch((e: unknown) => setError(`打开失败：${errMsg(e)}`))
  }
  const l = data?.latency

  return (
    <main className="cost-body" data-testid="run-status">
      <div className="cost-toolbar">
        <div className="cost-seg" role="group" aria-label="时间粒度">
          {(['day', 'hour'] as const).map((g) => (
            <button
              type="button"
              key={g}
              className={granularity === g ? 'on' : ''}
              onClick={() => {
                setGranularity(g)
                setDays(DEFAULT_DAYS[g])
              }}
            >
              {g === 'day' ? '按天' : '按小时'}
            </button>
          ))}
        </div>
        <div className="cost-seg" role="group" aria-label="时间范围">
          {DAY_RANGES[granularity].map((r) => (
            <button type="button" key={r.days} className={days === r.days ? 'on' : ''} onClick={() => setDays(r.days)}>
              {r.label}
            </button>
          ))}
        </div>
        <label className="cost-field">
          项目
          <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="项目">
            <option value="">全部</option>
            {(data?.projects ?? []).map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="cost-check">
          <input type="checkbox" checked={excludeInferred} onChange={(e) => setExcludeInferred(e.target.checked)} /> 排除推测
        </label>
        <label className="cost-check">
          <input type="checkbox" checked={deductSleep} onChange={(e) => setDeductSleep(e.target.checked)} /> 扣除电脑休眠
        </label>
        <button type="button" className="btn small" onClick={reload}>
          刷新
        </button>
      </div>
      {error !== null ? (
        <div className="git-error" role="alert">
          {error}
        </div>
      ) : null}
      {data === null || !l ? (
        <div className="empty-hint">正在计算…</div>
      ) : (
        <>
          <h2 className="run-h2">响应时间</h2>
          <h3 className="run-h3">第一个答复（含「先回一句」）</h3>
          <div className="cost-cards">
            <Card label="平均响应时间" value={formatDuration(l.total.avgMs)} sub={`${l.total.count} 条已答复 / 共 ${l.messages} 条`} testId="run-avg" />
            <Card label="中位数" value={formatDuration(l.total.medianMs)} />
            <Card label="九成在此之内" value={formatDuration(l.total.p90Ms)} />
            <Card label="现在还没答复" value={String(l.unanswered.length)} sub={`不需要答复、未列出：已结束 ${l.noReply.closed} · 只答表单 ${l.noReply.form} · 超过 7 天 ${l.noReply.expired}`} testId="run-unanswered" />
          </div>
          <h3 className="run-h3">给出结果</h3>
          <div className="cost-cards">
            <Card label="平均给出结果时间" value={formatDuration(l.result.avgMs)} sub={`${l.result.count} 条已给结果`} testId="run-result-avg" />
            <Card label="中位数" value={formatDuration(l.result.medianMs)} />
            <Card label="九成在此之内" value={formatDuration(l.result.p90Ms)} />
            <Card label="只回了一句、还没给结果" value={String(l.pending.length)} testId="run-pending" />
          </div>
          <div className="cost-disclaimer">
            {data.ackSince
              ? `「先回一句」从 v${data.ackSince.version}（本机 ${formatTime(data.ackSince.at)} 起）开始区分；更早的消息没有标记，两项时间相同，并不代表当时答复即出结果。`
              : '本机还没有「先回一句」的记录：两项时间相同。'}
          </div>
          <div className="cost-disclaimer">
            {excludeInferred ? '已排除按时间推测的对应关系；' : ''}已答复消息里推测对应的占 {percent(l.inferredCount, l.answeredCount)}（{l.inferredCount}/{l.answeredCount}）。图中每个时段左柱是第一个答复、右柱是给出结果，柱上数字是消息条数。
          </div>
          <BarChart label="平均响应时间趋势" format={(v) => formatDuration(v)} bars={l.buckets.map((b) => ({ bucket: b.bucket, value: b.avgMs, value2: b.resultAvgMs, label: String(b.count), tip: `${b.bucket}：第一个答复平均 ${formatDuration(b.avgMs)}，给出结果平均 ${formatDuration(b.resultAvgMs)}，${b.count} 条消息（已答复 ${b.answered}）` }))} />
          <h3 className="run-h3">最慢的 10 条</h3>
          <ItemTable items={l.slowest} names={names} msLabel="响应时间" onOpen={open} testId="run-slowest" />
          <h3 className="run-h3">只回了一句、还没给结果</h3>
          <ItemTable items={l.pending} names={names} msLabel="已等" onOpen={open} testId="run-pending-list" />
          <h3 className="run-h3">还没答复</h3>
          <ItemTable items={l.unanswered} names={names} msLabel="已等" onOpen={open} testId="run-unanswered-list" />

          <h2 className="run-h2">慢在哪里</h2>
          <div className="cost-cards">
            <Card label="发出 → 送达（平均）" value={formatDuration(l.deliver.avgMs)} sub={summaryLine(l.deliver)} />
            <Card label="送达 → 答复（平均）" value={formatDuration(l.respond.avgMs)} sub={summaryLine(l.respond)} />
            <Card label="送达时 Architect 正忙" value={percent(l.busyAtDelivery.busy, l.busyAtDelivery.known)} sub={l.busyAtDelivery.known ? `${l.busyAtDelivery.busy} / ${l.busyAtDelivery.known} 次` : '无记录'} />
          </div>
          <div className="cost-disclaimer">送达时间与忙闲从本版本起记录，更早的消息是「无记录」。</div>

          <h2 className="run-h2">调研助手</h2>
          <div className="cost-cards">
            <Card label="调研次数" value={String(data.research.count)} sub={data.research.cancelled > 0 ? `其中 ${data.research.cancelled} 次被取消` : undefined} testId="run-research-count" />
            <Card label="耗时（中位数）" value={formatDuration(data.research.done.medianMs)} sub={summaryLine(data.research.done)} />
            <Card label="没查成" value={String(data.research.failed)} />
          </div>

          <h2 className="run-h2">Architect 有多忙</h2>
          {data.architect.since === undefined ? (
            <div className="empty-hint">无记录：忙闲从本版本起记录。</div>
          ) : (
            <>
              <BarChart label="Architect 忙碌占比" max={1} format={(v) => `${Math.round(v * 100)}%`} bars={data.architect.buckets.map((b) => ({ bucket: b.bucket, value: b.ratio, tip: `${b.bucket}：忙碌 ${b.ratio === null ? '无记录' : `${Math.round(b.ratio * 100)}%`}` }))} />
              <h3 className="run-h3">耗时最长的几轮</h3>
              <table className="cost-table">
                <thead>
                  <tr>
                    <th>开始时间</th>
                    <th>项目</th>
                    <th>在处理什么</th>
                    <th className="num">时长</th>
                  </tr>
                </thead>
                <tbody>
                  {data.architect.longest.map((t) => (
                    <tr key={`${t.project}-${t.startAt}`}>
                      <td>{formatTime(t.startAt)}</td>
                      <td>{names.get(t.project) ?? t.project}</td>
                      <td>{t.handled.join('、') || '无记录'}</td>
                      <td className="num">{formatDuration(t.ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}

          <h2 className="run-h2">任务流转</h2>
          <div className="cost-cards">
            <Card label="等待派单（平均）" value={formatDuration(data.flow.waitDispatch.avgMs)} sub={summaryLine(data.flow.waitDispatch)} />
            <Card label="执行（平均）" value={formatDuration(data.flow.execute.avgMs)} sub={summaryLine(data.flow.execute)} />
            <Card label="等待合并（平均）" value={formatDuration(data.flow.waitMerge.avgMs)} sub={summaryLine(data.flow.waitMerge)} />
            <Card label="合入 / 打回" value={`${data.flow.merged} / ${data.flow.rejected}`} />
          </div>

          <h2 className="run-h2">worker 使用情况</h2>
          {data.workers.since === undefined ? (
            <div className="empty-hint">无记录：忙闲从本版本起记录。</div>
          ) : (
            <table className="cost-table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>worker</th>
                  <th className="num">忙碌时长</th>
                  <th className="num">忙碌占比</th>
                </tr>
              </thead>
              <tbody>
                {data.workers.rows.map((w) => (
                  <tr key={`${w.project}-${w.session}`}>
                    <td>{names.get(w.project) ?? w.project}</td>
                    <td>{w.session}</td>
                    <td className="num">{formatDuration(w.busyMs)}</td>
                    <td className="num">{Math.round(w.ratio * 100)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="cost-disclaimer">
            计算用时 {data.meta.tookMs} 毫秒（{data.meta.events} 条事件，{data.meta.messages} 条消息）
          </div>
        </>
      )}
    </main>
  )
}
