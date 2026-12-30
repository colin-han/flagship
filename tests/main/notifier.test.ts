import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'
import { classifyEvent, DEDUPE_MS, needsUserCandidate, Notifier, type NotificationCandidate } from '../../src/main/notifier'

const sessions = new Set(['p-triage', 'p-worker-1'])
let seq = 0
const ev = (kind: EventKind, text: string, ref?: string, actor = 'p-architect'): FlagshipEvent => ({ seq: ++seq, ts: '', actor, kind, ref, text })
const classify = (e: FlagshipEvent): NotificationCandidate | undefined => classifyEvent(e, 'Proj', sessions)

describe('classifyEvent', () => {
  it('讨论变为 needs-user', () => {
    expect(classify(ev('discussion_status', '讨论 D-2 状态变为 needs-user', 'D-2'))).toMatchObject({ key: 'discussion:D-2', ref: 'D-2' })
    expect(classify(ev('discussion_status', '讨论 D-2 状态变为 settled', 'D-2'))).toBeUndefined()
    expect(classify(ev('discussion_status', '讨论 D-2 状态变为 discussing', 'D-2'))).toBeUndefined()
  })

  it('用户自己的操作不通知', () => {
    expect(classify(ev('discussion_status', '讨论 D-2 状态变为 needs-user', 'D-2', 'user'))).toBeUndefined()
  })

  it('合并被驳回（冲突或检查失败）通知，成功不通知', () => {
    expect(classify(ev('merge_result', '合并 TK-3 被驳回，冲突文件：a.ts', 'TK-3'))).toMatchObject({ key: 'merge:TK-3', ref: 'TK-3' })
    expect(classify(ev('merge_result', '已合并 TK-3', 'TK-3'))).toBeUndefined()
  })

  it('会话变为 failed、启动失败、环境自检不一致通知；共用同一个去重键', () => {
    const a = classify(ev('session_status', '会话 p-worker-1 状态：busy → failed', 'p-worker-1', 'flagship'))
    const b = classify(ev('error', '会话 p-worker-1 启动失败：boom', 'p-worker-1', 'flagship'))
    const c = classify(ev('session_env_mismatch', 'ANTHROPIC_API_KEY 应为空', 'p-worker-1', 'flagship'))
    for (const x of [a, b, c]) expect(x).toMatchObject({ key: 'session:p-worker-1', ref: 'session:p-worker-1' })
    expect(classify(ev('session_status', '会话 p-worker-1 状态：idle → busy', 'p-worker-1'))).toBeUndefined()
  })

  it('主工作目录初始化失败（不挂在会话上）通知，点击只打开项目', () => {
    const c = classify(ev('error', 'worktree 初始化失败（主工作目录）：退出码 1，日志：/l', undefined, 'flagship'))
    expect(c).toMatchObject({ key: 'integration-setup', title: 'Proj：主工作目录初始化失败', ref: '' })
    expect(classify(ev('worktree_setup', 'worktree 初始化完成（主工作目录），日志：/l', undefined, 'flagship'))).toBeUndefined()
  })

  it('其他 error（如向 triage 注入失败、非会话 ref）与普通事件不通知', () => {
    expect(classify(ev('error', '向 p-triage 注入消息失败', 'p-triage'))).toBeUndefined()
    expect(classify(ev('error', '会话 x 启动失败', 'other'))).toBeUndefined()
    const c = classify(ev('error', 'worktree 初始化失败（worker-1）：退出码 1，日志：/l', 'p-worker-1', 'flagship'))
    expect(c).toMatchObject({ ref: 'session:p-worker-1', key: 'session:p-worker-1' })
    for (const k of ['task_updated', 'routed', 'post_to_user', 'user_input'] as const) expect(classify(ev(k, 'x', 'TK-1'))).toBeUndefined()
  })
})

function make(over: { enabled?: boolean; foreground?: boolean } = {}): { n: Notifier; shown: string[]; clock: { t: number } } {
  const shown: string[] = []
  const clock = { t: 1_000_000 }
  const n = new Notifier({
    enabled: over.enabled ?? true,
    isForeground: () => over.foreground ?? false,
    show: (x) => void shown.push(`${x.slug}|${x.ref}`),
    now: () => clock.t
  })
  return { n, shown, clock }
}

describe('Notifier', () => {
  const c = needsUserCandidate('D-1', 'Proj', 'x')

  it('同一对象 1 分钟内去重，过后再发；不同对象/项目互不影响', () => {
    const { n, shown, clock } = make()
    expect(n.notify('a', c)).toBe(true)
    expect(n.notify('a', c)).toBe(false)
    expect(n.notify('b', c)).toBe(true)
    expect(n.notify('a', needsUserCandidate('D-2', 'Proj', 'x'))).toBe(true)
    clock.t += DEDUPE_MS - 1
    expect(n.notify('a', c)).toBe(false)
    clock.t += 1
    expect(n.notify('a', c)).toBe(true)
    expect(shown).toEqual(['a|D-1', 'b|D-1', 'a|D-2', 'a|D-1'])
  })

  it('窗口在前台且显示该项目时不发（也不占用去重窗口）', () => {
    const { n, shown } = make({ foreground: true })
    expect(n.notify('a', c)).toBe(false)
    expect(shown).toEqual([])
  })

  it('settings.notifications=false 时不发', () => {
    const { n, shown } = make({ enabled: false })
    expect(n.notify('a', c)).toBe(false)
    expect(shown).toEqual([])
  })
})
