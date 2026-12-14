import { useRef, useState } from 'react'
import { bucketLabel, formatCny, formatTokens, formatUsd, niceMax, type ChartModel, type Metric } from '../costLogic'

const W = 860
const H = 260
const PAD = { l: 56, r: 12, t: 12, b: 28 }

const fmt = (metric: Metric, v: number): string => (metric === 'cost' ? formatUsd(v) : metric === 'costCny' ? formatCny(v) : formatTokens(v))

interface Props {
  /** 当前指标的图表数据 */
  model: ChartModel
  /** 另一个指标的数据（用于悬停时同时显示金额与 tokens；线条 key 与 model 一致） */
  costModel: ChartModel
  /** 人民币金额（GLM）的图表数据：悬停时与美元一起显示 */
  cnyModel: ChartModel
  tokenModel: ChartModel
  metric: Metric
  hidden: ReadonlySet<string>
  kind: 'line' | 'bar'
  /** 正在进行的桶（实时视图最右侧）：折线用虚线与空心点区分，悬停标题带「进行中」 */
  currentBucket?: string
}

/** 轻量 SVG 图表（无第三方库）：折线图 / 堆叠柱状图；悬停显示当天各线的金额与 tokens 由外层 tooltip 提供。 */
export function CostChart({ model, costModel, cnyModel, tokenModel, metric, hidden, kind, currentBucket }: Props): React.JSX.Element {
  const [hover, setHover] = useState<number | null>(null)
  const ref = useRef<SVGSVGElement>(null)
  const n = model.buckets.length
  const visible = model.lines.filter((l) => !hidden.has(l.key))
  const isStack = kind === 'bar'
  const top = niceMax(isStack ? model.stackMax : model.max)
  const innerW = W - PAD.l - PAD.r
  const innerH = H - PAD.t - PAD.b
  const x = (i: number): number => PAD.l + (n <= 1 ? innerW / 2 : (i / (n - 1)) * innerW)
  const slot = innerW / Math.max(1, n)
  const bx = (i: number): number => PAD.l + slot * i + slot * 0.15
  const y = (v: number): number => PAD.t + innerH - (v / top) * innerH
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((r) => r * top)
  const labelEvery = Math.max(1, Math.ceil(n / 10))
  // 进行中的桶必须是最后一个才画虚线段
  const liveLast = currentBucket !== undefined && n >= 2 && model.buckets[n - 1] === currentBucket

  const onMove = (e: React.MouseEvent): void => {
    const rect = ref.current?.getBoundingClientRect()
    if (!rect || n === 0) return
    const px = ((e.clientX - rect.left) / rect.width) * W
    const idx = isStack ? Math.floor((px - PAD.l) / slot) : Math.round(((px - PAD.l) / innerW) * (n - 1))
    setHover(idx >= 0 && idx < n ? idx : null)
  }

  if (n === 0) return <div className="empty-hint">所选范围内没有成本数据：会话开始运行、产生调用后才有数据；也可以换一个更大的时间范围。</div>

  const stackLines = visible.filter((l) => l.key !== 'total')
  return (
    <div className="cost-chart-wrap">
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} className="cost-chart" role="img" aria-label="成本曲线" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="cost-grid" />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" className="cost-axis">
              {fmt(metric, t)}
            </text>
          </g>
        ))}
        {model.buckets.map((b, i) =>
          i % labelEvery === 0 ? (
            <text key={b} x={isStack ? bx(i) + slot * 0.35 : x(i)} y={H - 8} textAnchor="middle" className="cost-axis">
              {bucketLabel(b)}
            </text>
          ) : null
        )}
        {isStack
          ? model.buckets.map((b, i) => {
              let acc = 0
              return (
                <g key={b}>
                  {stackLines.map((l) => {
                    const v = l.values[i]
                    const y0 = y(acc + v)
                    const h = y(acc) - y0
                    acc += v
                    return h > 0 ? <rect key={l.key} x={bx(i)} y={y0} width={slot * 0.7} height={h} fill={l.color} opacity={hover === i ? 1 : 0.85} /> : null
                  })}
                </g>
              )
            })
          : visible.map((l) => (
              <g key={l.key}>
                <polyline fill="none" stroke={l.color} strokeWidth={l.key === 'total' ? 2.5 : 1.8} strokeLinejoin="round" points={(liveLast ? l.values.slice(0, n - 1) : l.values).map((v, i) => `${x(i)},${y(v)}`).join(' ')} />
                {liveLast ? <line data-testid="cost-live-segment" x1={x(n - 2)} y1={y(l.values[n - 2])} x2={x(n - 1)} y2={y(l.values[n - 1])} stroke={l.color} strokeWidth={l.key === 'total' ? 2.5 : 1.8} strokeDasharray="5 4" opacity={0.7} /> : null}
                {n <= 40 || liveLast ? l.values.map((v, i) => (n <= 40 || i === n - 1 ? <circle key={model.buckets[i]} cx={x(i)} cy={y(v)} r={hover === i ? 4 : 2.2} fill={liveLast && i === n - 1 ? 'var(--bg, #fff)' : l.color} stroke={l.color} strokeWidth={liveLast && i === n - 1 ? 1.5 : 0} /> : null)) : null}
              </g>
            ))}
        {hover !== null ? <line x1={isStack ? bx(hover) + slot * 0.35 : x(hover)} x2={isStack ? bx(hover) + slot * 0.35 : x(hover)} y1={PAD.t} y2={PAD.t + innerH} className="cost-hover-line" /> : null}
      </svg>
      {hover !== null ? (
        <div className="cost-tooltip" style={{ left: `${(((isStack ? bx(hover) + slot * 0.35 : x(hover)) / W) * 100).toFixed(1)}%` }} role="tooltip">
          <div className="cost-tooltip-title">{model.buckets[hover]}{currentBucket !== undefined && model.buckets[hover] === currentBucket ? '（进行中）' : ''}</div>
          {visible.map((l) => (
            <div className="cost-tooltip-row" key={l.key}>
              <i style={{ background: l.color }} />
              <span className="cost-tooltip-name">{l.label}</span>
              <span className="mono">
                {formatUsd(costModel.lines.find((c) => c.key === l.key)?.values[hover] ?? 0)}
                {(cnyModel.lines.find((c) => c.key === l.key)?.values[hover] ?? 0) > 0 ? ` + ${formatCny(cnyModel.lines.find((c) => c.key === l.key)?.values[hover] ?? 0)}` : ''} · {formatTokens(tokenModel.lines.find((c) => c.key === l.key)?.values[hover] ?? 0)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 图例：点击勾选 / 取消某条线；右侧显示该线总量。 */
export function CostLegend({ model, metric, hidden, onToggle }: { model: ChartModel; metric: Metric; hidden: ReadonlySet<string>; onToggle: (key: string) => void }): React.JSX.Element {
  return (
    <div className="cost-legend" role="group" aria-label="图例">
      {model.lines.map((l) => {
        const off = hidden.has(l.key)
        return (
          <button type="button" key={l.key} className={`cost-legend-item${off ? ' off' : ''}`} aria-pressed={!off} onClick={() => onToggle(l.key)} title={off ? '点击显示' : '点击隐藏'}>
            <i style={{ background: off ? 'transparent' : l.color, borderColor: l.color }} />
            <span>{l.label}</span>
            <span className="cost-legend-total mono">{fmt(metric, l.total)}</span>
          </button>
        )
      })}
    </div>
  )
}
