import { beforeEach, describe, expect, it } from 'vitest'
import { replyDirectRecipient, UserInputService, type UserInputServiceHost } from '../../../src/main/controller/userInput'
import type { JevFetch } from '../../../src/main/project/jevRouter'
import type { AppSettings } from '../../../src/main/settings'
import type { FlagshipEvent, ProjectConfig, ReplyTo } from '../../../src/shared/types'
import { JEV_KEY_NAME } from '../../../src/shared/jev'
import { waitFor } from '../../helpers/waitFor'
import { DELIVERY_RULES, type MessageKind } from '../../../src/main/project/delivery'

/** 追问直达（D-96 M4）：回复 agent 的消息时直接投递给发送者，Haiku / Jev 两种路由模式都不经分诊。 */

const NAMES = { triage: 'demo-triage', architect: 'demo-architect', 'task-manager': 'demo-task-manager' }
const cfg = { slug: 'demo', name: 'Demo', sessions: [] } as unknown as ProjectConfig

interface Rig {
  svc: UserInputService
  ctx: Parameters<UserInputService['sendUserInputTo']>[0]
  settings: AppSettings
  bridge: string[]
  injected: Array<{ session: string; key: string; text: string; kind?: MessageKind; opts?: { why?: string } }>
  woken: string[]
  events: FlagshipEvent[]
  jevCalls: { n: number }
}

let rig: Rig
beforeEach(() => {
  const events: FlagshipEvent[] = []
  const bridge: string[] = []
  const injected: Rig['injected'] = []
  const woken: string[] = []
  const jevCalls = { n: 0 }
  const fetchFn: JevFetch = async () => {
    jevCalls.n++
    return { status: 500, text: async () => '' }
  }
  const settings: AppSettings = {}
  const ctx = {
    cfg,
    sessionNames: NAMES,
    triageName: 'demo-triage',
    monitors: { list: async () => [] },
    schedulers: { list: async () => [] },
    bridge: { userInput: (text: string, seq?: number) => void bridge.push(`${seq}:${text}`) },
    board: { listTasks: async () => [] },
    events: {
      list: async () => [...events],
      append: async (e: Partial<FlagshipEvent>) => {
        const ev = { seq: events.length + 1, ts: '2026-12-08T10:00:00.000Z', ...e } as FlagshipEvent
        events.push(ev)
        return ev
      }
    }
  }
  const host = {
    deps: { settings, jevFetch: fetchFn },
    settingsOps: { readSecrets: () => ({ [JEV_KEY_NAME]: 'synthetic-test-key' }) },
    hibernate: { noteUserMessage: () => undefined },
    wakeSession: (_ctx: unknown, name: string) => void woken.push(name),
    deliver: (_ctx: unknown, session: string, key: string, text: string, kind: MessageKind, opts?: { why?: string }) => {
      if (DELIVERY_RULES[kind].wake) woken.push(session)
      injected.push({ session, key, text, kind, ...(opts ? { opts } : {}) })
    }
  } as unknown as UserInputServiceHost
  rig = { svc: new UserInputService(host), ctx: ctx as unknown as Rig['ctx'], settings, bridge, injected, woken, events, jevCalls }
  // 先放一条 architect 发给用户的消息（seq 1）与一条 app 告警（seq 2）
  events.push({ seq: 1, ts: '2026-12-08T09:00:00.000Z', actor: 'demo-architect', kind: 'message_to_user', text: '进展：已完成 80%' } as FlagshipEvent)
  events.push({ seq: 2, ts: '2026-12-08T09:01:00.000Z', actor: 'flagship-app', kind: 'error', text: '某某告警' } as FlagshipEvent)
})

const routed = (): FlagshipEvent[] => rig.events.filter((e) => e.kind === 'routed')

for (const mode of ['haiku', 'jev'] as const) {
  describe(`${mode} 模式`, () => {
    beforeEach(() => {
      rig.settings.triageRouter = mode
    })

    it('回复 architect 的消息：直接投递给 architect（带引用与 [input #n]），不交 triage、不调 Jev，说明记「回复直达」', async () => {
      const seq = await rig.svc.sendUserInputTo(rig.ctx, '那剩下 20% 什么时候好？', [], 1)
      await waitFor(() => expect(rig.injected).toHaveLength(1))
      expect(rig.bridge).toHaveLength(0)
      expect(rig.jevCalls.n).toBe(0)
      expect(new Set(rig.woken)).toEqual(new Set(['demo-architect']))
      expect(rig.injected).toHaveLength(1)
      expect(rig.injected[0]).toMatchObject({ session: 'demo-architect', key: `input:${seq}` })
      expect(rig.injected[0].text).toMatch(new RegExp(`^\\[input #${seq}\\]\\n\\[回复 #1 demo-architect .*："进展：已完成 80%"\\]\\n用户消息：那剩下 20% 什么时候好？$`))
      expect(rig.injected[0]).toMatchObject({ kind: 'user', opts: { why: '回复直达' } })
      expect(routed()).toHaveLength(0)
    })

    it('回复 app 告警（发送者不是会话）：照常交 triage 分诊', async () => {
      const seq = await rig.svc.sendUserInputTo(rig.ctx, '帮我看看这个告警', [], 2)
      expect(rig.bridge).toHaveLength(1)
      expect(rig.bridge[0]).toContain(`${seq}:`)
      expect(rig.injected).toHaveLength(0)
    })

    it('回复里还 @ 了别的会话：保持原样交 triage 按 @ 转发', async () => {
      await rig.svc.sendUserInputTo(rig.ctx, '@task-manager 顺便把 TK-1 提为 P0', [], 1)
      expect(rig.bridge).toHaveLength(1)
      expect(rig.injected).toHaveLength(0)
    })
  })
}

describe('replyDirectRecipient', () => {
  const ctx = { sessionNames: NAMES, triageName: 'demo-triage' }
  const rt = (actor: string): ReplyTo => ({ seq: 1, actor, ts: '2026-12-08T09:00:00.000Z', excerpt: 'x' })
  it('只有回复 triage 以外的会话、且没有别的 @ / 配置对象 / skill 时才直达', () => {
    expect(replyDirectRecipient(ctx, 'hi', { replyTo: rt('demo-architect'), mentions: ['demo-architect'], configTargets: [] })).toBe('demo-architect')
    expect(replyDirectRecipient(ctx, 'hi', { mentions: [], configTargets: [] })).toBeUndefined()
    expect(replyDirectRecipient(ctx, 'hi', { replyTo: rt('demo-triage'), mentions: ['demo-triage'], configTargets: [] })).toBeUndefined()
    expect(replyDirectRecipient(ctx, '/review', { replyTo: rt('demo-architect'), mentions: ['demo-architect'], configTargets: [] })).toBeUndefined()
    expect(replyDirectRecipient(ctx, 'hi', { replyTo: rt('demo-architect'), mentions: ['demo-architect'], configTargets: [{ kind: 'monitor', name: 'm' }] })).toBeUndefined()
    expect(replyDirectRecipient(ctx, 'hi', { replyTo: rt('flagship-app'), mentions: [], configTargets: [] })).toBeUndefined()
  })
})
