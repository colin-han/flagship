import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InjectionService, type InjectionServiceHost } from '../../../src/main/controller/injection'
import { UserInputService, type UserInputServiceHost } from '../../../src/main/controller/userInput'
import type { ProjectContext } from '../../../src/main/controller/types'
import type { JevFetch } from '../../../src/main/project/jevRouter'
import { PendingInjectionStore } from '../../../src/main/project/pendingInjections'
import { TimelineLinks } from '../../../src/main/project/timelineLinks'
import type { AppSettings } from '../../../src/main/settings'
import { JEV_KEY_NAME } from '../../../src/shared/jev'
import { isBusyNote } from '../../../src/shared/eventAction'
import { buildRouting } from '../../../src/shared/routing'
import type { FlagshipEvent, ProjectConfig, SessionStatus } from '../../../src/shared/types'
import { waitFor } from '../../helpers/waitFor'

/** 经 Jev 路由、回复直达、triage 兜底转交的用户消息（TK-616）：收件人忙碌时也立即写出，没送达的落盘、告警、可重发。 */

const NAMES = { triage: 'demo-triage', architect: 'demo-architect', 'task-manager': 'demo-task-manager' }
const cfg = {
  slug: 'demo',
  name: 'Demo',
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'e' },
    { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'e' },
    { role: 'task-manager', model: 'sonnet', cwd: 'repo', modelProvider: 'e' }
  ]
} as unknown as ProjectConfig

const jevFetch: JevFetch = async () => ({
  status: 200,
  text: async () => JSON.stringify({ answers: { recipient: { choice: 'demo-architect', confidence: 0.95, probabilities: { 'demo-architect': 0.95 } }, is_board_question: { noul: 0.1 } }, usage: { input_tokens: 100 } })
})

interface Rig {
  svc: UserInputService
  injection: InjectionService
  ctx: ProjectContext
  written: Array<{ session: string; text: string }>
  events: FlagshipEvent[]
  alerts: string[]
}

let dir: string
let status: SessionStatus
let ready: boolean
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-delivery-'))
  status = 'busy'
  ready = true
})
afterEach(() => rm(dir, { recursive: true, force: true }))

/** 一次「app 启动」：内存状态全部重建，事件和落盘的待投递条目沿用。 */
function boot(events: FlagshipEvent[] = []): Rig {
  const written: Rig['written'] = []
  const alerts: string[] = []
  const settings: AppSettings = { triageRouter: 'jev' }
  const append = async (e: Partial<FlagshipEvent>): Promise<FlagshipEvent> => {
    const ev = { seq: events.length + 1, ts: new Date().toISOString(), ...e } as FlagshipEvent
    events.push(ev)
    return ev
  }
  const ctx = {
    cfg,
    activated: true,
    sessionNames: NAMES,
    triageName: 'demo-triage',
    monitors: { list: async () => [] },
    schedulers: { list: async () => [] },
    bridge: { userInput: () => undefined, queuedSeqs: () => new Set<number>(), writtenAt: () => undefined },
    board: { listTasks: async () => [] },
    events: { list: async () => [...events], append, timeline: () => undefined },
    links: new TimelineLinks({ timeline: () => undefined, collect: async () => undefined, sessions: () => new Set(), now: Date.now, log: () => undefined }),
    pending: new PendingInjectionStore(dir),
    injectors: new Map(),
    sessions: {
      list: () => Object.entries(NAMES).map(([role, name]) => ({ role, name, status })),
      transcriptOf: async () => undefined,
      hasPendingOp: () => false
    },
    recover: { recoverable: () => false },
    issues: { report: async (i: { text: string }) => void alerts.push(i.text) }
  } as unknown as ProjectContext
  const injectionHost = {
    deps: {},
    ptyHub: { write: (session: string, text: string) => void written.push({ session, text }) },
    quota: { limitOf: () => undefined },
    terminals: { readyOrAttach: () => ready }
  } as unknown as InjectionServiceHost
  const injection = new InjectionService(injectionHost)
  const host = {
    deps: { settings, jevFetch, paths: { projectDir: () => dir }, jevSchedule: () => () => undefined },
    settingsOps: { readSecrets: () => ({ [JEV_KEY_NAME]: 'synthetic-test-key' }) },
    hibernate: { noteUserMessage: () => undefined },
    quota: { limitOf: () => undefined },
    contexts: new Map([['demo', ctx]]),
    requireBound: () => ctx,
    wakeSession: (c: ProjectContext, name: string) => void injection.wakeSession(c, name),
    deliver: (...a: Parameters<InjectionService['deliver']>) => injection.deliver(...a)
  } as unknown as UserInputServiceHost
  return { svc: new UserInputService(host), injection, ctx, written, events, alerts }
}

/** 一条 architect 发给用户的消息，供「回复直达」引用。 */
const agentMessage = (): FlagshipEvent => ({ seq: 1, ts: new Date().toISOString(), actor: 'demo-architect', kind: 'message_to_user', text: '进展：已完成 80%' }) as FlagshipEvent

const routed = (rig: Rig): FlagshipEvent[] => rig.events.filter((e) => e.kind === 'routed')
const pendingKeys = async (rig: Rig): Promise<string[]> => (await rig.ctx.pending.load()).map((e) => `${e.session} ${e.key}`)
const userInput = (rig: Rig): FlagshipEvent => rig.events.find((e) => e.kind === 'user_input') as FlagshipEvent

const paths: Array<{ name: string; summary: RegExp; send: (rig: Rig) => Promise<number> }> = [
  { name: '经 Jev 路由', summary: /由 Jev 路由，confidence 0\.95/, send: (rig) => rig.svc.sendUserInputTo(rig.ctx, '界面上加个暗色主题') },
  {
    name: '回复直达',
    summary: /回复直达/,
    send: (rig) => {
      rig.events.push(agentMessage())
      return rig.svc.sendUserInputTo(rig.ctx, '那剩下 20% 什么时候好？', [], 1)
    }
  },
  {
    name: 'triage 兜底转交',
    summary: /triage 未转发，app 兜底转交/,
    send: async (rig) => {
      const e = await rig.ctx.events.append({ actor: 'user', kind: 'user_input', text: '代码推送了吗？' })
      const later = Date.now() + 60_000
      // triage 写进去后回合结束（idle）仍没转发
      const bridge = rig.ctx.bridge as unknown as { writtenAt: () => number }
      bridge.writtenAt = () => Date.now()
      const before = status
      const list = rig.ctx.sessions.list.bind(rig.ctx.sessions)
      rig.ctx.sessions.list = () => list().map((r) => (r.name === 'demo-triage' ? { ...r, status: 'idle' as const } : { ...r, status: before }))
      await rig.svc.checkUndelivered(Date.now())
      await rig.svc.checkUndelivered(later)
      return e.seq
    }
  }
]

describe.each(paths)('$name', ({ summary, send }) => {
  it('收件人 busy：立即写出，写出后才记 routed', async () => {
    const rig = boot()
    const seq = await send(rig)
    await waitFor(() => expect(rig.written).toHaveLength(1))
    expect(rig.written[0].session).toBe('demo-architect')
    expect(rig.written[0].text).toContain(`[input #${seq}]`)
    await waitFor(() => expect(routed(rig)).toHaveLength(1))
    expect(routed(rig)[0].text).toMatch(summary)
    expect(routed(rig)[0].text).toContain('已送达（收件人正忙）')
    await waitFor(async () => expect(await pendingKeys(rig)).toEqual([]))
  })

  it('收件人未就绪：落盘且不记 routed；重启后补送一次，再重启不重复送', async () => {
    ready = false
    const first = boot()
    const seq = await send(first)
    await waitFor(async () => expect(await pendingKeys(first)).toEqual([`demo-architect input:${seq}`]))
    expect(first.written).toHaveLength(0)
    expect(routed(first)).toHaveLength(0)

    ready = true
    const second = boot(first.events)
    await second.injection.restorePendingInjections(second.ctx)
    expect(second.written).toHaveLength(1)
    expect(second.written[0].text).toContain(`[input #${seq}]`)
    await waitFor(() => expect(routed(second)).toHaveLength(1))
    expect(routed(second)[0].text).toMatch(summary)
    await waitFor(async () => expect(await pendingKeys(second)).toEqual([]))

    const third = boot(first.events)
    await third.injection.restorePendingInjections(third.ctx)
    expect(third.written).toHaveLength(0)
    expect(routed(third)).toHaveLength(1)
  })
})

describe('启用时间线数据库', () => {
  it('说明记进送达记录，不另记 routed（界面只出现一个「→ 收件人」）', async () => {
    const rig = boot()
    const notes: Array<string | undefined> = []
    rig.ctx.links = { queued: () => undefined, delivered: (_s: string, _k: string, note?: string) => notes.push(note) > 0 } as unknown as TimelineLinks
    await rig.svc.sendUserInputTo(rig.ctx, '界面上加个暗色主题')
    await waitFor(() => expect(rig.written).toHaveLength(1))
    expect(notes).toEqual(['已送达（收件人正忙） · 由 Jev 路由，confidence 0.95'])
    expect(isBusyNote(notes[0] as string)).toBe(true)
    expect(routed(rig)).toHaveLength(0)
  })
})

describe('排队超时', () => {
  it('告警指出没送达给谁；重新发送只补写一次', async () => {
    ready = false
    const rig = boot()
    const seq = await rig.svc.sendUserInputTo(rig.ctx, '界面上加个暗色主题')
    await waitFor(async () => expect(await pendingKeys(rig)).toHaveLength(1))
    await rig.svc.checkUndelivered(Date.now() + 3 * 60_000)
    expect(rig.alerts).toHaveLength(1)
    expect(rig.alerts[0]).toContain(`#${seq}`)
    expect(rig.alerts[0]).toContain('demo-architect')
    expect(buildRouting(rig.events).routes.has(userInput(rig).seq)).toBe(false)

    await rig.svc.resendInput(1, seq)
    expect(rig.written).toHaveLength(0)
    ready = true
    await rig.svc.resendInput(1, seq)
    expect(rig.written).toHaveLength(1)
    await waitFor(() => expect(routed(rig)).toHaveLength(1))
    rig.injection.flushInjectors(rig.ctx)
    expect(rig.written).toHaveLength(1)
    await expect(rig.svc.resendInput(1, seq)).rejects.toThrow('已被转发')
  })
})

describe('app 事件', () => {
  it('收件人 busy 时仍排队，空闲后才写出', () => {
    const rig = boot()
    rig.injection.injectorFor(rig.ctx, 'demo-architect').enqueueOnce('task-review', '[flagship-event] 例行走查', 'reminder')
    expect(rig.written).toHaveLength(0)
    status = 'idle'
    rig.injection.flushInjectors(rig.ctx)
    expect(rig.written).toHaveLength(1)
  })
})
