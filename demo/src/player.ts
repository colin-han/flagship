/** 播放控制：决定当前在第几步第几拍、什么时候自动进入下一拍。不碰 DOM，便于测试。 */
import { flattenSteps, frameAt, type DemoFrame, type FlatStep } from './state'
import type { DemoScript, TypingTarget } from './types'

export interface PlayerView {
  show(frame: DemoFrame, opts: { fade: boolean }): Promise<boolean>
  type(into: TypingTarget, text: string): void
}

export interface PlayerState {
  /** 当前步（从 1 开始） */
  step: number
  total: number
  current: FlatStep
  /** 开场：停在第 1 步的第一拍，等观众按「开始」 */
  opening: boolean
  /** 正在播放这一步的动画 */
  playing: boolean
  /** 已经显示出来的画面；装载中为上一个 */
  frame: DemoFrame | null
}

const DEFAULT_HOLD_MS = 900
const TYPE_INTERVAL_MS = 40
/** 再长的文字也在这个时间内打完 */
const TYPE_MAX_MS = 4_500
const TYPE_CHARS_PER_TICK = 2

export class Player {
  readonly steps: FlatStep[]
  private step = 1
  private opening = false
  private playing = false
  private frame: DemoFrame | null = null
  /** 每次用户操作加一，让还在播的旧动画停下 */
  private run = 0
  private wake: (() => void) | null = null
  private state: PlayerState
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly script: DemoScript,
    private readonly view: PlayerView,
    private readonly opts: { animate: boolean; sleep?: (ms: number) => Promise<void> }
  ) {
    this.steps = flattenSteps(script)
    this.state = this.snapshot()
  }

  getState = (): PlayerState => this.state
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** 开场画面：第 1 步的动画等观众按「开始」再播。不播动画时直接显示第 1 步的最终画面。 */
  async open(): Promise<void> {
    if (!this.opts.animate) return this.jump(1)
    const mine = this.interrupt()
    this.opening = true
    this.emit()
    await this.present(frameAt(this.script, 1, 1), mine)
  }

  /** 下一步：动画还没播完时先补完当前步，再按一次才前进。 */
  async next(): Promise<void> {
    if (this.opening) return this.play()
    if (this.playing) return this.jump(this.step)
    if (this.step >= this.steps.length) return
    this.step++
    await (this.opts.animate ? this.play() : this.jump(this.step))
  }

  async back(): Promise<void> {
    await this.jump(this.step - 1)
  }

  /** 直接显示某一步的最终画面（回退、跳转、补完动画都走这里）。 */
  async jump(step: number): Promise<void> {
    const mine = this.interrupt()
    this.step = Math.min(Math.max(step, 1), this.steps.length)
    this.opening = false
    this.playing = false
    this.emit()
    await this.present(frameAt(this.script, this.step), mine)
  }

  private async play(): Promise<void> {
    const mine = this.interrupt()
    const beats = this.steps[this.step - 1]?.step.beats.length ?? 0
    this.opening = false
    this.playing = true
    this.emit()
    for (let beat = 1; beat <= beats; beat++) {
      const frame = frameAt(this.script, this.step, beat)
      const { typing, ...action } = frame.action
      // 打字：先显示空输入框，再逐段填进去，最后与直接跳到这一拍的画面相同
      if (!(await this.present(typing ? { ...frame, action: { ...action, typing: { ...typing, text: '' } } } : frame, mine))) return
      if (typing && !(await this.typeOut(typing.into, typing.text, mine))) return
      if (beat < beats) await this.pause(frame.action.holdMs ?? DEFAULT_HOLD_MS)
      if (mine !== this.run) return
    }
    this.playing = false
    this.emit()
  }

  private async typeOut(into: TypingTarget, text: string, mine: number): Promise<boolean> {
    const chars = [...text]
    const per = Math.max(TYPE_CHARS_PER_TICK, Math.ceil(chars.length / (TYPE_MAX_MS / TYPE_INTERVAL_MS)))
    for (let n = per; ; n += per) {
      await this.pause(TYPE_INTERVAL_MS)
      if (mine !== this.run) return false
      this.view.type(into, chars.slice(0, n).join(''))
      if (n >= chars.length) return true
    }
  }

  private async present(frame: DemoFrame, mine: number): Promise<boolean> {
    const shown = await this.view.show(frame, { fade: this.opts.animate })
    if (!shown || mine !== this.run) return false
    this.frame = frame
    this.emit()
    return true
  }

  private pause(ms: number): Promise<void> {
    if (this.opts.sleep) return this.opts.sleep(ms)
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      this.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  private interrupt(): number {
    this.run++
    this.wake?.()
    this.wake = null
    return this.run
  }

  private snapshot(): PlayerState {
    const current = this.steps[this.step - 1]
    if (!current) throw new Error('剧本里没有任何一步')
    return { step: this.step, total: this.steps.length, current, opening: this.opening, playing: this.playing, frame: this.frame }
  }

  private emit(): void {
    this.state = this.snapshot()
    this.listeners.forEach((fn) => fn())
  }
}
