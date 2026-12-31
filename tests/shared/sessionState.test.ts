import { describe, expect, it } from 'vitest'
import { inspectBackground } from '../../src/main/controller/backgroundIdleClose'
import { sessionViews } from '../../src/main/controller/sessionViews'
import type { ProjectContext } from '../../src/main/controller/types'
import { hibernateBlockers } from '../../src/main/project/hibernate'
import { dotStatus } from '../../src/renderer/sessionStatusLogic'
import { summarize } from '../../src/renderer/sessionGroups'
import { sessionProblem as overviewProblemOf } from '../../src/shared/sessionState'
import { buildOverviewProject, type OverviewInput } from '../../src/shared/overview'
import { planRestart } from '../../src/shared/restartPlan'
import * as state from '../../src/shared/sessionState'
import type { ProjectConfig, SessionRuntime, SessionStatus } from '../../src/shared/types'

/** 会话状态的唯一定义（TK-731）：每种状态在每个判断下的结果，以及用到它的几处场景。 */

const session = (status: SessionStatus, over: Partial<SessionRuntime> = {}): SessionRuntime => ({ name: 'demo-w1', role: 'worker-1', model: 'm', cwd: '/repo', status, ...over })

//                 alive  running busy   working free   stopped down   writable problem          停用 / 手动停止后的 problem
const TABLE: Record<SessionStatus, [boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, string | undefined, string | undefined]> = {
  busy:     [true,  true,  true,  true,  false, false, false, true,  undefined,  undefined],
  idle:     [true,  true,  false, false, true,  false, false, true,  undefined,  undefined],
  waiting:  [true,  true,  true,  true,  false, false, false, false, undefined,  undefined],
  starting: [false, true,  true,  false, false, false, false, false, undefined,  undefined],
  dormant:  [false, false, false, false, true,  true,  false, false, undefined,  undefined],
  offline:  [false, false, false, false, false, true,  true,  false, '离线',     undefined],
  failed:   [false, false, false, false, false, false, true,  false, '启动失败', undefined]
}

const statuses = Object.keys(TABLE) as SessionStatus[]

function overview(sessions: SessionRuntime[], expectedOffline: ReadonlySet<string>): OverviewInput {
  return { slug: 'demo', name: 'Demo', loaded: true, discussions: [], tasks: [], sessions, expectedOffline, monitors: [], phases: [], now: 0 } as unknown as OverviewInput
}

describe('每种状态在每个判断下的结果', () => {
  it.each(statuses)('%s', (s) => {
    expect([
      state.isAliveStatus(s),
      state.isRunningStatus(s),
      state.isBusyStatus(s),
      state.isWorkingStatus(s),
      state.isFreeStatus(s),
      state.isStoppedStatus(s),
      state.isDownStatus(s),
      state.isWritableStatus(s),
      state.sessionProblem(session(s)),
      state.sessionProblem(session(s, { expectedOffline: true }))
    ]).toEqual(TABLE[s])
    expect(state.SESSION_STATUS_LABEL[s]).not.toBe('')
  })

  it.each(statuses)('%s：左栏和总览对同一会话结论一致', (s) => {
    const cases: Array<Partial<SessionRuntime>> = [{}, { authRequired: true }, { envOk: false }, { stuckMinutes: 30 }, { alert: 'MCP 异常' }]
    for (const over of cases) {
      for (const expected of [false, true]) {
        const rt = session(s, over)
        const view = expected ? { ...rt, expectedOffline: true } : rt
        const left = summarize([view]).abnormal === 1
        // 另放一个空闲会话：全部离线时总览把项目当作已关闭，不列会话异常
        const other = session('idle', { name: 'demo-architect', role: 'architect' })
        const card = buildOverviewProject(overview([rt, other], new Set(expected ? [rt.name] : []))).sessions
        expect({ over, expected, left }).toEqual({ over, expected, left: card.length === 1 })
        expect(card[0]?.problem).toBe(overviewProblemOf(view))
      }
    }
  })

  it('需要登录算异常', () => {
    expect(state.sessionProblem(session('idle', { authRequired: true }))).toBe('需要登录')
  })
})

describe('停用的 worker 左栏不显示异常', () => {
  const cfg = { sessions: [{ role: 'worker-1', disabled: {} }] } as unknown as ProjectConfig
  const ctx = { cfg, sessionNames: { 'worker-1': 'demo-w1' }, manuallyStopped: new Set<string>() }

  it.each(['offline', 'failed'] as const)('停用后是 %s', (status) => {
    const [view] = sessionViews(ctx, [session(status)])
    expect(view?.expectedOffline).toBe(true)
    expect(summarize([view as SessionRuntime]).abnormal).toBe(0)
    expect(dotStatus(view as SessionRuntime)).toBe('offline')
  })

  it('手动停止的同样不算；没停的照常算', () => {
    const plain = { sessions: [{ role: 'worker-1' }] } as unknown as ProjectConfig
    const stopped = sessionViews({ ...ctx, cfg: plain, manuallyStopped: new Set(['demo-w1']) }, [session('offline')])
    expect(summarize(stopped).abnormal).toBe(0)
    expect(summarize(sessionViews({ ...ctx, cfg: plain }, [session('offline')])).abnormal).toBe(1)
  })
})

describe('会话在等用户答复时不被打断', () => {
  const waiting = session('waiting')

  it('不重启', () => {
    expect(planRestart([waiting], { onlyIdle: true })).toEqual({ restart: [], skippedBusy: ['worker-1'] })
  })

  it('项目不休眠', () => {
    const blockers = hibernateBlockers({ now: 0, idleMin: 10, tasks: [], sessions: [waiting], pendingInjection: false, lastUserInputAt: () => undefined, interventionActive: () => false, busyOperations: [], answeredDiscussions: 0 })
    expect(blockers).toEqual([`会话未空闲：demo-w1(waiting)`])
  })

  it('后台项目不空闲关闭', async () => {
    const none = { list: async () => [] }
    const ctx = { board: { listTasks: async () => [] }, schedulers: none, monitors: none, cfg: {}, sessions: { list: () => [waiting] }, appMerge: {}, fullTest: {}, checkSetup: {}, research: {} } as unknown as ProjectContext
    expect((await inspectBackground(ctx)).busySessions).toBe(1)
  })
})
