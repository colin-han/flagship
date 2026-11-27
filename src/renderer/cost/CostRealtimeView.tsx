import { useEffect, useMemo, useState } from 'react'
import type { CostRealtime, CostRealtimeRange, CostRealtimeSeries } from '@shared/cost'
import { chartModel, formatTokens, REALTIME_RANGE_LABEL, REALTIME_REFRESH_MS, REALTIME_SERIES_LABEL, recentCostText, type Metric } from '../costLogic'
import { CostChart, CostLegend } from './CostCharts'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 「实时」视图（TK-317）：按 10 分钟统计的等效金额曲线。数据来自主进程每分钟入库的 minutes.jsonl，
 * 面板打开时主进程每分钟统计完推送 costUpdated，这里再兜底每分钟取一次（右边缘随时间前进）。
 * 最右侧的当前 10 分钟桶标为「进行中」（虚线 / 空心点）。
 */
export function CostRealtimeView({ projects }: { projects: readonly string[] | null }): React.JSX.Element {
  const [range, setRange] = useState<CostRealtimeRange>('24h')
  const [series, setSeries] = useState<CostRealtimeSeries>('total')
  const [metric, setMetric] = useState<Metric>('cost')
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [data, setData] = useState<CostRealtime | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const projectsKey = projects === null ? '*' : [...projects].sort().join(',')

  useEffect(() => {
    let alive = true
    const list = projectsKey === '*' ? undefined : projectsKey === '' ? [] : projectsKey.split(',')
    window.flagship
      .costRealtime({ range, series, ...(list && list.length > 0 ? { projects: list } : {}) })
      .then((d) => {
        if (!alive) return
        setData(d)
        setError(null)
      })
      .catch((e: unknown) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
  }, [range, series, projectsKey, tick])

  // 实时：主进程统计完推送变化 → 防抖后重取；另每分钟兜底重取一次（没有新增消耗时右边缘也要前进）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.flagship.onCostUpdated(() => {
      clearTimeout(timer)
      timer = setTimeout(() => setTick((t) => t + 1), 400)
    })
    const interval = setInterval(() => setTick((t) => t + 1), REALTIME_REFRESH_MS)
    return () => {
      clearTimeout(timer)
      clearInterval(interval)
      off()
    }
  }, [])

  const timeline = data?.timeline
  const costModel = useMemo(() => chartModel(timeline ?? { buckets: [], series: [] }, 'cost', hidden), [timeline, hidden])
  const cnyModel = useMemo(() => chartModel(timeline ?? { buckets: [], series: [] }, 'costCny', hidden), [timeline, hidden])
  const tokenModel = useMemo(() => chartModel(timeline ?? { buckets: [], series: [] }, 'tokens', hidden), [timeline, hidden])
  const hasCny = cnyModel.lines.some((l) => l.total > 0)
  const model = metric === 'cost' ? costModel : metric === 'costCny' ? cnyModel : tokenModel
  const toggle = (key: string): void =>
    setHidden((h) => {
      const next = new Set(h)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <div data-testid="cost-realtime">
      {error !== null ? (
        <div className="git-error" role="alert">
          加载实时数据失败：{error}{' '}
          <button type="button" className="link-button" onClick={() => setTick((t) => t + 1)}>
            重试
          </button>
        </div>
      ) : null}
      <div className="cost-cards">
        <div className="cost-card">
          <div className="cost-card-label">最近 10 分钟（等效金额）</div>
          <div className="cost-card-value mono" data-testid="cost-realtime-10min">
            {data ? recentCostText(data.tenMin) : '—'}
          </div>
          {data ? <div className="cost-token-parts">{formatTokens(data.tenMin.tokens)} tokens</div> : null}
        </div>
        <div className="cost-card">
          <div className="cost-card-label">最近 1 小时（等效金额）</div>
          <div className="cost-card-value mono" data-testid="cost-realtime-hour">
            {data ? recentCostText(data.hour) : '—'}
          </div>
          {data ? <div className="cost-token-parts">{formatTokens(data.hour.tokens)} tokens</div> : null}
        </div>
      </div>
      <div className="cost-toolbar">
        <div className="cost-seg" role="group" aria-label="实时范围">
          {(Object.keys(REALTIME_RANGE_LABEL) as CostRealtimeRange[]).map((r) => (
            <button type="button" key={r} className={range === r ? 'on' : ''} onClick={() => setRange(r)}>
              {REALTIME_RANGE_LABEL[r]}
            </button>
          ))}
        </div>
        <div className="cost-seg" role="group" aria-label="实时系列">
          {(Object.keys(REALTIME_SERIES_LABEL) as CostRealtimeSeries[]).map((s) => (
            <button
              type="button"
              key={s}
              className={series === s ? 'on' : ''}
              onClick={() => {
                setHidden(new Set())
                setSeries(s)
              }}
            >
              {REALTIME_SERIES_LABEL[s]}
            </button>
          ))}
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
        <span className="cost-disclaimer">每 10 分钟一个点；最右侧虚线为进行中的当前 10 分钟</span>
      </div>
      {data ? (
        <>
          <CostChart model={model} costModel={costModel} cnyModel={cnyModel} tokenModel={tokenModel} metric={metric} hidden={hidden} kind="line" currentBucket={data.currentBucket} />
          <CostLegend model={model} metric={metric} hidden={hidden} onToggle={toggle} />
        </>
      ) : error === null ? (
        <div className="skeleton-list" aria-label="加载中">
          {[0, 1, 2].map((i) => (
            <div className="skeleton-row" key={i} style={{ width: `${95 - i * 8}%` }} />
          ))}
        </div>
      ) : null}
    </div>
  )
}
