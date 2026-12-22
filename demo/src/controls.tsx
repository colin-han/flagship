import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { formatDemoClock } from './clock'
import type { Player } from './player'
import type { Stage } from './stage'

const CHINESE = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
const actLabel = (i: number): string => `第${CHINESE[i] ?? i + 1}幕`

/** 旁白：只支持 **加粗**。 */
function Narration({ text }: { text: string }): React.JSX.Element {
  return <p className="demo-narration" data-testid="demo-narration">{text.split('**').map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : <Fragment key={i}>{part}</Fragment>))}</p>
}

/** 焦点在输入框里时 ← → 用来移动光标，不翻步；空的文本框里没有光标可移，照常翻步。 */
const isEditing = (el: EventTarget | null): boolean => el instanceof HTMLElement && !(el instanceof HTMLTextAreaElement && el.value === '') && (el.isContentEditable || el.matches('input, textarea, select'))

export function Controls({ player, stage }: { player: Player; stage: Stage }): React.JSX.Element {
  const s = useSyncExternalStore(player.subscribe, player.getState)
  const [menu, setMenu] = useState(false)
  const barRef = useRef<HTMLElement>(null)
  const currentRef = useRef<HTMLButtonElement>(null)
  const { act, actIndex, step, code } = s.current

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing || isEditing(e.target)) return
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      e.stopPropagation()
      setMenu(false)
      void (e.key === 'ArrowRight' ? player.next() : player.back())
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [player])

  // 步数多时目录要滚动：打开时让当前步可见
  useEffect(() => {
    if (menu) currentRef.current?.scrollIntoView({ block: 'center' })
  }, [menu])

  // 点目录以外的地方收起目录
  useEffect(() => {
    if (!menu) return
    const onDown = (e: MouseEvent): void => {
      if (e.target instanceof Node && !barRef.current?.contains(e.target)) setMenu(false)
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [menu])

  const go = (n: number): void => {
    setMenu(false)
    void player.jump(n)
  }

  return (
    <>
      <Highlight player={player} stage={stage} />
      {act.imagined ? (
        <div className="demo-imagined" data-testid="demo-imagined">
          <b>预想</b>这一幕还没有真实发生，画面是计划中的样子
        </div>
      ) : null}
      <section className="demo-bar" aria-label="演示控制" ref={barRef}>
        <div className="demo-progress" role="presentation">
          {player.steps.map((x) => (
            <button key={x.n} type="button" tabIndex={-1} className={`demo-dot${x.n < s.step ? ' done' : ''}${x.n === s.step ? ' on' : ''}${x.n > 1 && x.act !== player.steps[x.n - 2]?.act ? ' act-start' : ''}${x.act.imagined ? ' imagined' : ''}`} title={`${x.code} ${x.step.title}`} aria-label={`跳到 ${x.code}：${x.step.title}`} onClick={() => go(x.n)} />
          ))}
        </div>
        <div className="demo-bar-body">
          <span className="demo-code" data-testid="demo-code" title="这一步的编号（幕-步）">{code}</span>
          <div className="demo-text">
            <div className="demo-heading">
              <span className="demo-act">{actLabel(actIndex)} · {act.title}</span>
              {/* 时间跳跃（隔夜、隔天）在界面里不显眼，这里一直显示剧情时间；预想的日期没有意义，不显示 */}
              {s.frame && !act.imagined ? <time className="demo-clock" data-testid="demo-clock" key={formatDemoClock(s.frame.world.now).slice(0, 6)}>{step.flashback ? '回到 ' : ''}{formatDemoClock(s.frame.world.now)}</time> : null}
              <span className="demo-step-title" data-testid="demo-step-title">{step.title}</span>
            </div>
            <Narration text={step.narration} />
          </div>
          <div className="demo-buttons">
            <span className="demo-count" data-testid="demo-count">{s.step} / {s.total}</span>
            <button type="button" className="demo-btn" aria-expanded={menu} onClick={() => setMenu(!menu)} data-testid="demo-menu-toggle">目录</button>
            <button type="button" className="demo-btn" disabled={s.step === 1} onClick={() => void player.back()} title="上一步（←）" data-testid="demo-back">← 上一步</button>
            <button type="button" className="demo-btn primary" disabled={s.step === s.total && !s.playing && !s.opening} onClick={() => void player.next()} title={s.playing ? '先播完这一步（→）' : '下一步（→）'} data-testid="demo-next">{s.opening ? '开始 ▶' : '下一步 →'}</button>
          </div>
        </div>
        {menu ? (
          <nav className="demo-menu" aria-label="幕目录" data-testid="demo-menu">
            {player.steps.map((x) => (
              <Fragment key={x.n}>
                {x.act !== player.steps[x.n - 2]?.act ? (
                  <div className="demo-menu-act">
                    {actLabel(x.actIndex)} · {x.act.title}
                    {x.act.imagined ? <b>预想</b> : null}
                  </div>
                ) : null}
                <button type="button" ref={x.n === s.step ? currentRef : undefined} className={x.n === s.step ? 'on' : ''} aria-current={x.n === s.step ? 'step' : undefined} onClick={() => go(x.n)}>
                  <span>{x.code}</span>
                  {x.step.title}
                </button>
              </Fragment>
            ))}
          </nav>
        ) : null}
      </section>
    </>
  )
}

/** 高亮框：跟着界面里的目标走（窗口缩放、观众滚动时也对得上）；不挡鼠标。 */
function Highlight({ player, stage }: { player: Player; stage: Stage }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let raf = 0
    let shown = ''
    const draw = (): void => {
      raf = requestAnimationFrame(draw)
      const layer = ref.current
      if (!layer) return
      const frame = player.getState().frame
      const rects = frame ? stage.highlightRects(frame) : []
      const key = rects.map((r) => [r.x, r.y, r.width, r.height].map(Math.round).join(',')).join(';')
      if (key === shown) return
      shown = key
      layer.replaceChildren(
        ...rects.map((r) => {
          const el = document.createElement('div')
          el.className = 'demo-ring'
          Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` })
          return el
        })
      )
    }
    draw()
    return () => cancelAnimationFrame(raf)
  }, [player, stage])
  return <div className="demo-highlight" ref={ref} aria-hidden="true" />
}
