import './environment' // 必须最先：界面模块加载时就会读时间与本地存储
import { createRoot } from 'react-dom/client'
import '../../src/renderer/styles.css'
import './demo.css'
import { Controls } from './controls'
import { Player } from './player'
import { Stage } from './stage'
import type { DemoScript } from './types'

const must = (id: string): HTMLElement => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`缺少 #${id}`)
  return el
}

const script = JSON.parse(must('demo-script').textContent ?? '') as DemoScript
const params = new URLSearchParams(location.hash.slice(1))

const stage = new Stage(must('demo-stage'), script.prefs)
// 地址后加 #step=3 从第 3 步开始；#animate=0 或系统设置了「减弱动态效果」时不播动画，每一步直接显示最终画面
const player = new Player(script, stage, { animate: params.get('animate') !== '0' && !matchMedia('(prefers-reduced-motion: reduce)').matches })

const mark = (): void => {
  const s = player.getState()
  document.body.dataset.demoStep = String(s.step)
  document.body.dataset.demoReady = String(!s.opening && !s.playing && s.frame?.step === s.step && s.frame.beat === s.current.step.beats.length)
}
player.subscribe(mark)

createRoot(must('demo-controls')).render(<Controls player={player} stage={stage} />)
const startStep = Number(params.get('step'))
void (startStep > 0 ? player.jump(startStep) : player.open())
