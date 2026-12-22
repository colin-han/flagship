import { describe, expect, it } from 'vitest'
import { parseDiscussionBody } from '@flagship/board-core'
import script from '../../demo/examples/demo'
import { checkScript, findStep, flattenSteps, frameAt, type DemoFrame } from '../../demo/src/state'
import type { DemoScript } from '../../demo/src/types'
import { Player, type PlayerView } from '../../demo/src/player'

const total = flattenSteps(script).length
const oneStep = (beats: DemoScript['acts'][number]['steps'][number]['beats']): DemoScript => ({ title: 't', startAt: '2026-01-05T09:00:00+08:00', acts: [{ title: 'a', steps: [{ title: 's', narration: '', beats }] }] })

describe('示例剧本', () => {
  it('能完整推算，且包含一幕「预想」', () => {
    expect(checkScript(script)).toEqual({ acts: 2, steps: total })
    expect(script.acts.map((a) => a.imagined ?? false)).toEqual([false, true])
  })
  it('可以原样序列化成 JSON（构建时内嵌进网页）', () => {
    const copy = JSON.parse(JSON.stringify(script)) as DemoScript
    for (let n = 1; n <= total; n++) expect(frameAt(copy, n)).toEqual(frameAt(script, n))
  })
})

describe('「幕-步」编号', () => {
  const steps = flattenSteps(script)
  it('每幕从 1 起编', () => expect(steps.map((s) => s.code)).toEqual(['1-1', '1-2', '1-3', '1-4', '1-5', '2-1', '2-2']))
  it.each([['2-1', 6], ['6', 6], ['1-5', 5], ['3-1', undefined], ['1-6', undefined], ['0', undefined], ['', undefined], [null, undefined]] as const)('网址里写 %s → 第 %s 步', (text, n) => expect(findStep(steps, text)?.n).toBe(n))
  it('画面带着自己的编号', () => expect(frameAt(script, 7).code).toBe('2-2'))
})

describe('frameAt', () => {
  it('表单与答复按 app 的格式写进讨论正文', () => {
    const asked = frameAt(script, 4, 1).world.discussions.find((d) => d.id === 'D-2')
    expect(asked?.pendingQuestions).toBe(2)
    const answered = frameAt(script, 4).world.discussions.find((d) => d.id === 'D-2')
    expect(answered).toMatchObject({ status: 'answered', pendingQuestions: 0 })
    expect(parseDiscussionBody(answered?.body ?? '')?.entries.map((e) => [e.author, e.at])).toEqual([['architect', '2026-01-05 09:05'], ['user', '2026-01-05 09:06']])
  })
  it('打字、点击与高亮只在自己那一拍有效，界面位置沿用到后面', () => {
    expect(frameAt(script, 2, 2).action.typing?.into).toBe('setup')
    expect(frameAt(script, 2, 3).action.typing).toBeUndefined()
    expect(frameAt(script, 4, 2).ui).toMatchObject({ view: 'project', detail: 'D-2' })
  })
  it('inputSeq 写 -1 指向最近一条用户输入', () => {
    const events = frameAt(script, 5).world.events
    expect(events.at(-1)?.inputSeq).toBe(events.find((e) => e.kind === 'user_input')?.seq)
  })
})

describe('checkScript 拦下写错的剧本', () => {
  it.each([
    ['时间倒流', oneStep([{ at: '2026-01-05T08:00:00+08:00' }]), /早于/],
    ['倒叙的步里，第一拍之后仍不能倒流', { ...oneStep([]), acts: [{ title: 'a', steps: [{ title: 's', narration: '', flashback: true, beats: [{ at: '2026-01-05T08:00:00+08:00' }, { at: '2026-01-05T07:00:00+08:00' }] }] }] }, /早于/],
    ['时间没写时区', oneStep([{ at: '2026-01-05T10:00:00' }]), /时区/],
    ['没有项目却显示项目界面', oneStep([{ ui: { view: 'project' } }]), /还没有项目/],
    ['回复不存在的讨论', oneStep([{ changes: [{ op: 'reply', id: 'D-9', author: 'user', body: 'x' }] }]), /1-1「s」：还没有讨论 D-9/],
    ['空步骤', oneStep([]), /没有任何一拍/]
  ])('%s', (_name, bad, message) => expect(() => checkScript(bad)).toThrow(message))
})

/** 记录显示过的画面；停顿由测试放行。 */
function setup(): { player: Player; shown: DemoFrame[]; typed: string[]; release(): void } {
  const shown: DemoFrame[] = []
  const typed: string[] = []
  let waiting: Array<() => void> = []
  const view: PlayerView = {
    show: async (f) => {
      shown.push(f)
      return true
    },
    type: (_into, text) => void typed.push(text)
  }
  const player = new Player(script, view, { animate: true, sleep: () => new Promise((r) => waiting.push(r)) })
  return {
    player,
    shown,
    typed,
    release: () => {
      const all = waiting
      waiting = []
      all.forEach((r) => r())
    }
  }
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
async function playOut(t: ReturnType<typeof setup>): Promise<void> {
  const done = t.player.next()
  await flush()
  for (let i = 0; t.player.getState().playing && i < 2_000; i++) {
    t.release()
    await flush()
  }
  await done
}
/** 观众看到的最终画面：打字拍结束时输入框里是全文，与直接跳到该拍相同。 */
const settled = (t: ReturnType<typeof setup>): unknown => {
  const f = t.shown.at(-1)
  return f?.action.typing ? { ...f, action: { ...f.action, typing: { ...f.action.typing, text: t.typed.at(-1) } } } : f
}

describe('Player', () => {
  it('顺序走、回退、跳转到第 n 步，画面都一致', async () => {
    const forward = setup()
    await forward.player.open()
    const seq: unknown[] = []
    for (let n = 1; n <= total; n++) {
      await playOut(forward)
      expect(forward.player.getState()).toMatchObject({ step: n, playing: false })
      seq.push(settled(forward))
    }
    for (let n = total - 1; n >= 1; n--) {
      await forward.player.back()
      expect(settled(forward)).toEqual(seq[n - 1])
    }
    for (const n of [5, 2, 7, 1, 4, 3, 6]) {
      const jump = setup()
      await jump.player.jump(n)
      expect(settled(jump)).toEqual(seq[n - 1])
    }
  })
  it('开场停在第 1 步的第一拍，按「下一步」才播放第 1 步', async () => {
    const t = setup()
    await t.player.open()
    expect(t.player.getState()).toMatchObject({ step: 1, opening: true, playing: false })
    await playOut(t)
    expect(t.player.getState()).toMatchObject({ step: 1, opening: false })
  })
  it('动画没播完时按「下一步」：先补完当前步，不前进，旧动画也不再继续', async () => {
    const t = setup()
    await t.player.jump(1)
    void t.player.next()
    await flush()
    t.release()
    await flush()
    expect(t.player.getState()).toMatchObject({ step: 2, playing: true })
    await t.player.next()
    expect(t.player.getState()).toMatchObject({ step: 2, playing: false })
    expect(t.shown.at(-1)).toEqual(frameAt(script, 2))
    const count = t.shown.length
    t.release()
    await flush()
    expect(t.shown).toHaveLength(count)
  })
  it('打字逐段进行，最后是全文', async () => {
    const t = setup()
    await t.player.jump(1)
    await playOut(t)
    expect(t.typed.length).toBeGreaterThan(2)
    expect(t.typed.at(-1)).toBe('给清单加上搜索，合并到 develop')
  })
  it('首尾越界时停在原地', async () => {
    const t = setup()
    await t.player.jump(99)
    expect(t.player.getState().step).toBe(total)
    await t.player.next()
    expect(t.player.getState().step).toBe(total)
    await t.player.jump(1)
    await t.player.back()
    expect(t.player.getState().step).toBe(1)
  })
})
