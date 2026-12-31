import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readJevUsage, triageUsageFile } from '../../../src/main/cost/jevUsage'
import { UserInputService, type UserInputServiceHost } from '../../../src/main/controller/userInput'
import type { JevFetch } from '../../../src/main/project/jevRouter'
import type { FlagshipEvent, ProjectConfig } from '../../../src/shared/types'
import type { AppSettings } from '../../../src/main/settings'
import { JEV_KEY_NAME } from '../../../src/shared/jev'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'
import { DELIVERY_RULES, type MessageKind } from '../../../src/main/project/delivery'

/** Jev 作 triage 路由（TK-467）：UserInputService 的投递分流。Jev 客户端用注入的 fetch，超时用手动时钟，不访问网络、不依赖真实耗时。 */

const NAMES = { triage: 'demo-triage', architect: 'demo-architect', 'task-manager': 'demo-task-manager', 'worker-1': 'demo-worker-1' }
const cfg = {
  slug: 'demo',
  name: 'Demo',
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'e' },
    { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'e' },
    { role: 'task-manager', model: 'sonnet', cwd: 'repo', modelProvider: 'e' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'e', kind: 'worker' }
  ]
} as unknown as ProjectConfig

interface Rig {
  svc: UserInputService
  ctx: Parameters<UserInputService['sendUserInputTo']>[0]
  settings: AppSettings
  secrets: Record<string, string>
  bridge: string[]
  injected: Array<{ session: string; key: string; text: string; kind?: MessageKind; opts?: { why?: string } }>
  woken: string[]
  events: FlagshipEvent[]
  fetchBodies: string[]
  respond: { current: () => Promise<{ status: number; text(): Promise<string> }> }
  clock: ManualClock
}

function jevResponse(recipient: string, confidence: number): { status: number; text(): Promise<string> } {
  return { status: 200, text: async () => JSON.stringify({ answers: { recipient: { choice: recipient, confidence, probabilities: { [recipient]: confidence } }, is_board_question: { noul: 0.1 } }, usage: { input_tokens: 100 } }) }
}

let rig: Rig
let usageDir: string
afterEach(() => rm(usageDir, { recursive: true, force: true }))
beforeEach(async () => {
  usageDir = await mkdtemp(join(tmpdir(), 'fs-jevtriage-'))
  const events: FlagshipEvent[] = []
  const bridge: string[] = []
  const injected: Rig['injected'] = []
  const woken: string[] = []
  const fetchBodies: string[] = []
  const clock = manualClock()
  const respond = { current: async () => jevResponse('demo-architect', 0.95) }
  const fetchFn: JevFetch = async (_url, init) => {
    fetchBodies.push(init.body)
    return respond.current()
  }
  const settings: AppSettings = { triageRouter: 'jev' }
  const secrets: Record<string, string> = { [JEV_KEY_NAME]: 'synthetic-test-key' }
  const ctx = {
    cfg,
    sessionNames: NAMES,
    monitors: { list: async () => [] },
    schedulers: { list: async () => [] },
    bridge: { userInput: (text: string, seq?: number) => void bridge.push(`${seq}:${text}`) },
    board: { listTasks: async () => [{ id: 'TK-1', title: '示例任务', status: 'in_progress' }] },
    events: {
      list: async () => [...events],
      append: async (e: Partial<FlagshipEvent>) => {
        const ev = { seq: events.length + 1, ts: new Date().toISOString(), ...e } as FlagshipEvent
        events.push(ev)
        return ev
      }
    }
  }
  const host = {
    deps: { settings, paths: { projectDir: () => usageDir }, jevFetch: fetchFn, jevSchedule: (fn: () => void, ms: number) => {
      const t = clock.setTimer(fn, ms)
      return () => clock.clearTimer(t)
    } },
    settingsOps: { readSecrets: () => secrets },
    hibernate: { noteUserMessage: () => undefined },
    wakeSession: (_ctx: unknown, name: string) => void woken.push(name),
    deliver: (_ctx: unknown, session: string, key: string, text: string, kind: MessageKind, opts?: { why?: string }) => {
      if (DELIVERY_RULES[kind].wake) woken.push(session)
      injected.push({ session, key, text, kind, ...(opts ? { opts } : {}) })
    }
  } as unknown as UserInputServiceHost
  const svc = new UserInputService(host)
  rig = { svc, ctx: ctx as unknown as Rig['ctx'], settings, secrets, bridge, injected, woken, events, fetchBodies, respond, clock }
})

const send = (text: string): Promise<number> => rig.svc.sendUserInputTo(rig.ctx, text)
const routed = (): FlagshipEvent[] => rig.events.filter((e) => e.kind === 'routed')
const notes = (): FlagshipEvent[] => rig.events.filter((e) => e.kind === 'session_status')

describe('triage 路由开关（TK-467）', () => {
  it('Haiku（缺省 / 显式）：完全走原路径，不调用 Jev', async () => {
    rig.settings.triageRouter = 'haiku'
    const seq = await send('把 TK-1 提为 P0')
    expect(rig.bridge).toEqual([`${seq}:把 TK-1 提为 P0`])
    expect(rig.fetchBodies).toHaveLength(0)
    expect(rig.injected).toHaveLength(0)
    delete rig.settings.triageRouter
    await send('再来一条')
    expect(rig.fetchBodies).toHaveLength(0)
    expect(rig.bridge).toHaveLength(2)
  })

  it('选了 Jev 但没有 key：保持现状（交 triage），不调用 Jev', async () => {
    delete rig.secrets[JEV_KEY_NAME]
    const seq = await send('把 TK-1 提为 P0')
    expect(rig.bridge).toEqual([`${seq}:把 TK-1 提为 P0`])
    expect(rig.fetchBodies).toHaveLength(0)
  })

  it('Jev 高置信：app 直接投递给选中的会话（先唤醒），按用户消息投递（送达时才记 routed），不交 triage', async () => {
    const seq = await send('界面上加个暗色主题')
    await waitFor(() => expect(rig.injected).toHaveLength(1))
    expect(rig.bridge).toHaveLength(0)
    expect(rig.woken).toEqual(['demo-architect'])
    expect(rig.injected).toEqual([{ session: 'demo-architect', key: `input:${seq}`, text: `[input #${seq}]\n用户消息：界面上加个暗色主题`, kind: 'user', opts: { why: '由 Jev 路由，confidence 0.95' } }])
    expect(routed()).toHaveLength(0)
    // 候选只有 architect / task-manager：worker 与 triage 不在其中
    const body = JSON.parse(rig.fetchBodies[0]) as { questions: { recipient: { criteria: Record<string, string> } } }
    expect(Object.keys(body.questions.recipient.criteria).sort()).toEqual(['demo-architect', 'demo-task-manager'])
  })

  it('置信度低于阈值（默认 0.8）：回落给 triage，时间线记原因；阈值可调', async () => {
    rig.respond.current = async () => jevResponse('demo-task-manager', 0.7)
    const seq = await send('把 TK-1 提为 P0')
    await waitFor(() => expect(rig.bridge).toHaveLength(1))
    expect(rig.bridge[0]).toBe(`${seq}:把 TK-1 提为 P0`)
    expect(rig.injected).toHaveLength(0)
    await waitFor(() => expect(notes()).toHaveLength(1))
    expect(notes()[0].text).toContain('置信度 0.70 低于阈值 0.8')
    // 阈值调到 0.6：同样的回答直接投递
    rig.settings.jevConfidence = 0.6
    await send('再提一次')
    await waitFor(() => expect(rig.injected).toHaveLength(1))
    expect(rig.injected[0].session).toBe('demo-task-manager')
  })

  it('接口报错：回落给 triage，时间线记原因；不重试', async () => {
    rig.respond.current = async () => ({ status: 500, text: async () => '' })
    await send('随便说点什么')
    await waitFor(() => expect(rig.bridge).toHaveLength(1))
    expect(rig.fetchBodies).toHaveLength(1)
    await waitFor(() => expect(notes()).toHaveLength(1))
    expect(notes()[0].text).toContain('Jev 接口出错')
  })

  it('超时（2 秒，注入时钟）：回落给 triage，不等接口', async () => {
    rig.respond.current = () => new Promise(() => undefined) // 永不返回
    await send('随便说点什么')
    await waitFor(() => expect(rig.fetchBodies).toHaveLength(1))
    expect(rig.bridge).toHaveLength(0)
    rig.clock.advance(1999)
    expect(rig.bridge).toHaveLength(0)
    rig.clock.advance(1)
    await waitFor(() => expect(rig.bridge).toHaveLength(1))
    await waitFor(() => expect(notes()).toHaveLength(1))
    expect(notes()[0].text).toContain('超时')
  })

  it('带明确标记的输入（@ 会话 / skill）不调用 Jev，照原规则交 triage', async () => {
    await send('@architect 看一下方案')
    await send('/simplify 当前改动')
    expect(rig.fetchBodies).toHaveLength(0)
    expect(rig.bridge).toHaveLength(2)
    expect(rig.bridge[0]).toContain('看一下方案')
    expect(rig.injected).toHaveLength(0)
  })

  it('同一项目的 Jev 路由串行：先发的输入先处理完，顺序不乱', async () => {
    const order: string[] = []
    let n = 0
    rig.respond.current = async () => {
      n += 1
      order.push(`call${n}`)
      return jevResponse('demo-architect', 0.9)
    }
    const a = await send('第一条')
    const b = await send('第二条')
    await waitFor(() => expect(rig.injected).toHaveLength(2))
    expect(rig.injected.map((i) => i.key)).toEqual([`input:${a}`, `input:${b}`])
    expect(order).toEqual(['call1', 'call2'])
  })
})

describe('Jev 选了候选之外的会话', () => {
  it('回落给 triage', async () => {
    rig.respond.current = async () => jevResponse('demo-worker-1', 0.99)
    await send('随便说点什么')
    await waitFor(() => expect(rig.bridge).toHaveLength(1))
    await waitFor(() => expect(notes()[0]?.text).toContain('候选之外'))
  })
})

describe('Jev 分诊记账（TK-485）', () => {
  const entries = (): ReturnType<typeof readJevUsage> => readJevUsage(triageUsageFile(usageDir))

  it('直投成功：写一条 direct 记录（token、费用、inputSeq）', async () => {
    const seq = await send('把 TK-1 提为 P0')
    await waitFor(async () => expect(await entries()).toHaveLength(1))
    expect((await entries())[0]).toMatchObject({ slug: 'demo', purpose: 'triage', model: 'jev-latest', inputTokens: 100, result: 'direct', inputSeq: seq })
  })

  it('接口出错：回落并记 0 token 的 fallback 记录，路由结果不受影响', async () => {
    rig.respond.current = async () => ({ status: 500, text: async () => '' })
    const seq = await send('随便问问')
    await waitFor(async () => expect(await entries()).toHaveLength(1))
    expect((await entries())[0]).toMatchObject({ inputTokens: 0, result: 'fallback', inputSeq: seq })
    await waitFor(() => expect(rig.bridge).toEqual([`${seq}:随便问问`]))
  })

  it('记账目录不可写：路由照常直投', async () => {
    await rm(usageDir, { recursive: true, force: true })
    await writeFile(usageDir, 'x') // 目录位置换成文件，append 必失败
    const seq = await send('把 TK-1 提为 P0')
    await waitFor(() => expect(rig.injected.map((i) => i.key)).toEqual([`input:${seq}`]))
  })
})
