import { describe, expect, it } from 'vitest'
import { START_EXAMPLES, WELCOME_STEPS, hasUserInput, loadDismissed, saveDismissed, showRoadmapCard, showStartCard, type KvStorage } from '../../src/renderer/onboardingLogic'

const mem = (): KvStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>()
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) }
}

describe('说明卡片的关闭记录（TK-453）', () => {
  it('按项目区分：关闭 A 项目的卡片不影响 B 项目', () => {
    const st = mem()
    saveDismissed(st, 'demo-a', 'start')
    expect(loadDismissed(st, 'demo-a').has('start')).toBe(true)
    expect(loadDismissed(st, 'demo-b').has('start')).toBe(false)
    saveDismissed(st, 'demo-a', 'roadmap')
    expect([...loadDismissed(st, 'demo-a')].sort()).toEqual(['roadmap', 'start'])
  })

  it('存储不可用 / 内容损坏：当作没关闭过，不抛错', () => {
    expect(loadDismissed(undefined, 'demo').size).toBe(0)
    const bad = mem()
    bad.setItem('flagship.onboarding.demo', '{oops')
    expect(loadDismissed(bad, 'demo').size).toBe(0)
    const junk = mem()
    junk.setItem('flagship.onboarding.demo', JSON.stringify(['start', 'unknown', 3]))
    expect([...loadDismissed(junk, 'demo')]).toEqual(['start'])
    expect(() => saveDismissed({ getItem: () => null, setItem: () => { throw new Error('quota') } }, 'demo', 'start')).not.toThrow()
  })
})

describe('卡片显示条件', () => {
  it('「开始吧」：事件加载完、用户还没发过输入、没手动关闭才显示；有了第一条用户输入自动消失', () => {
    expect(showStartCard(true, [{ kind: 'session_status' }], false)).toBe(true)
    expect(showStartCard(false, [], false)).toBe(false)
    expect(showStartCard(true, [{ kind: 'user_input' }], false)).toBe(false)
    expect(showStartCard(true, [], true)).toBe(false)
    expect(hasUserInput([{ kind: 'message_to_user' }])).toBe(false)
  })

  it('Roadmap 空态卡片：没有阶段且没关闭才显示', () => {
    expect(showRoadmapCard(0, false)).toBe(true)
    expect(showRoadmapCard(1, false)).toBe(false)
    expect(showRoadmapCard(0, true)).toBe(false)
  })
})

describe('欢迎页内容', () => {
  const text = WELCOME_STEPS.map((s) => `${s.title}\n${s.lines.join('\n')}`).join('\n')
  it('3–4 步，写明前置条件与「确认主工作分支」', () => {
    expect(WELCOME_STEPS.length).toBeGreaterThanOrEqual(3)
    expect(WELCOME_STEPS.length).toBeLessThanOrEqual(4)
    expect(text).toContain('已经安装并登录 claude')
    expect(text).toContain('git 仓库')
    expect(text).toContain('确认主工作分支')
  })
  it('不提系统通知（D-92）', () => {
    expect(text).not.toContain('通知')
  })
  it('有 2–3 个示例输入', () => {
    expect(START_EXAMPLES.length).toBeGreaterThanOrEqual(2)
    expect(START_EXAMPLES.length).toBeLessThanOrEqual(3)
  })
})
