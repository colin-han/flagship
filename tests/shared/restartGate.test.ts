import { describe, expect, it } from 'vitest'
import { COUNTDOWN_MS, gateNotice, IDLE_GATE, sameGate, secondsLeft, stepGate, type GateState } from '../../src/shared/restartGate'

const T = 1_000_000
const step = (prev: GateState, pending: boolean, blocked: boolean, now = T): GateState => stepGate(prev, { pending, blocked, now })

describe('stepGate 状态机', () => {
  it('没有待重启的更新：始终 idle（无论是否有输入）', () => {
    expect(step(IDLE_GATE, false, false)).toEqual(IDLE_GATE)
    expect(step(IDLE_GATE, false, true)).toEqual(IDLE_GATE)
    expect(step({ kind: 'blocked' }, false, true)).toEqual(IDLE_GATE)
    expect(step({ kind: 'countdown', endsAt: T }, false, false)).toEqual(IDLE_GATE)
  })

  it('待重启且有阻塞：blocked（已是 blocked 时返回同一对象）', () => {
    expect(step(IDLE_GATE, true, true)).toEqual({ kind: 'blocked' })
    const blocked: GateState = { kind: 'blocked' }
    expect(step(blocked, true, true)).toBe(blocked)
  })

  it('每次重启前都倒计时：进入待重启时没有阻塞也先 countdown（10 秒）', () => {
    expect(step(IDLE_GATE, true, false)).toEqual({ kind: 'countdown', endsAt: T + COUNTDOWN_MS })
    expect(COUNTDOWN_MS).toBe(10_000)
  })

  it('blocked 且阻塞全部解除 → countdown', () => {
    expect(step({ kind: 'blocked' }, true, false, T + 5)).toEqual({ kind: 'countdown', endsAt: T + 5 + COUNTDOWN_MS })
  })

  it('倒计时期间再出现阻塞 → 回到 blocked（倒计时取消）', () => {
    expect(step({ kind: 'countdown', endsAt: T + 5000 }, true, true, T + 1000)).toEqual({ kind: 'blocked' })
  })

  it('倒计时中无变化：保持同一对象；到点且仍无阻塞 → restart；到点时有阻塞则不重启', () => {
    const c: GateState = { kind: 'countdown', endsAt: T + 5000 }
    expect(step(c, true, false, T + 4999)).toBe(c)
    expect(step(c, true, false, T + 5000)).toEqual({ kind: 'restart' })
    expect(step(c, true, true, T + 5000)).toEqual({ kind: 'blocked' })
  })

  it('restart 保持（等待重启执行期间不再倒计时）；出现阻塞则回到 blocked', () => {
    const r: GateState = { kind: 'restart' }
    expect(step(r, true, false)).toBe(r)
    expect(step(r, true, true)).toEqual({ kind: 'blocked' })
  })

  it('多窗口汇总：任一窗口有阻塞即 blocked，全部解除才倒计时（blocked 由调用方汇总为一个布尔）', () => {
    const windows = { a: true, b: false }
    const blocked = (): boolean => Object.values(windows).some(Boolean)
    let s = step(IDLE_GATE, true, blocked())
    expect(s.kind).toBe('blocked')
    windows.a = false
    s = step(s, true, blocked(), T + 1)
    expect(s.kind).toBe('countdown')
    windows.b = true
    s = step(s, true, blocked(), T + 2)
    expect(s.kind).toBe('blocked')
  })

  it('完整流程：输入 → 清空倒计时 → 再输入取消 → 清空 → 重启', () => {
    let s = step(IDLE_GATE, true, true)
    s = step(s, true, false, T)
    expect(s).toEqual({ kind: 'countdown', endsAt: T + COUNTDOWN_MS })
    s = step(s, true, true, T + 3000)
    expect(s.kind).toBe('blocked')
    s = step(s, true, false, T + 4000)
    expect(s).toEqual({ kind: 'countdown', endsAt: T + 4000 + COUNTDOWN_MS })
    s = step(s, true, false, T + 4000 + COUNTDOWN_MS)
    expect(s.kind).toBe('restart')
  })
})

describe('sameGate / secondsLeft / gateNotice', () => {
  it('sameGate 比较种类与倒计时终点', () => {
    expect(sameGate({ kind: 'blocked' }, { kind: 'blocked' })).toBe(true)
    expect(sameGate({ kind: 'countdown', endsAt: 1 }, { kind: 'countdown', endsAt: 1 })).toBe(true)
    expect(sameGate({ kind: 'countdown', endsAt: 1 }, { kind: 'countdown', endsAt: 2 })).toBe(false)
    expect(sameGate({ kind: 'idle' }, { kind: 'blocked' })).toBe(false)
  })
  it('secondsLeft 向上取整，最少 0', () => {
    expect(secondsLeft(T + 10_000, T)).toBe(10)
    expect(secondsLeft(T + 9_001, T)).toBe(10)
    expect(secondsLeft(T + 1, T)).toBe(1)
    expect(secondsLeft(T - 5, T)).toBe(0)
  })
  it('提示文案：blocked / countdown（秒数递减、带新版本）；idle / restart 不显示', () => {
    const head = 'abcdef0123456789'
    expect(gateNotice({ gate: { kind: 'blocked' }, head }, T)).toEqual({ text: '新版本 abcdef0 已就绪，提交或清空输入后将重启', countdown: false })
    expect(gateNotice({ gate: { kind: 'countdown', endsAt: T + 10_000 }, head }, T)).toEqual({ text: '10 秒后重启以更新到 abcdef0', countdown: true })
    expect(gateNotice({ gate: { kind: 'countdown', endsAt: T + 10_000 }, head }, T + 3_200)?.text).toBe('7 秒后重启以更新到 abcdef0')
    expect(gateNotice({ gate: { kind: 'countdown', endsAt: T + 10_000 } }, T)?.text).toBe('10 秒后重启以更新到新版本')
    expect(gateNotice({ gate: { kind: 'idle' } }, T)).toBeNull()
    // 热更新（TK-181）：刷新界面而不是重启 app
    expect(gateNotice({ gate: { kind: 'blocked' }, head, hot: true }, T)).toEqual({ text: '界面更新 abcdef0 已就绪，提交或清空输入后将刷新（不重启 app）', countdown: false })
    expect(gateNotice({ gate: { kind: 'countdown', endsAt: T + 10_000 }, head, hot: true }, T)).toEqual({ text: '10 秒后刷新界面以更新到 abcdef0（不重启 app）', countdown: true })
    expect(gateNotice({ gate: { kind: 'idle' }, hot: true }, T)).toBeNull()
    expect(gateNotice({ gate: { kind: 'restart' } }, T)).toBeNull()
  })
})
