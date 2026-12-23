import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExternalMessageService, type ExternalTarget } from '../../../src/main/external/externalMessageService'
import type { ExternalPendingCard } from '../../../src/shared/externalMessages'
import type { AgentListEntry } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'

/** 测试用的会话环境：一个项目 demo，W-H-1（编号 W-1）忙碌、进程号 100；它启动的测试进程 101 → 102。 */
export interface Harness {
  dir: string
  clock: ManualClock
  svc: ExternalMessageService
  targets: ExternalTarget[]
  alive: AgentListEntry[]
  parents: Map<number, number>
  writes: { session: string; text: string }[]
  timeline: string[]
  cards: ExternalPendingCard[]
  typing: Set<string>
  notReady: Set<string>
  dialogs: Set<string>
  listCalls: number
  /** 重新创建服务（模拟 app 重启） */
  restart(): Promise<void>
  /** 直接设置会话状态：app 已知的与实时的 */
  setStatus(session: string, status: ExternalTarget['status'], live?: string | null): void
  close(): Promise<void>
}

/** 外部调用方的进程号（不属于任何会话） */
export const OUTSIDE = 900

export async function makeHarness(opts: { realTimers?: boolean } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'flagship-external-'))
  const clock = manualClock(Date.UTC(2030, 0, 1))
  const entry = (name: string, id: string, pid: number, status: string): AgentListEntry => ({ id, sessionId: `s-${id}`, name, cwd: '/repo', kind: 'background', pid, status, startedAt: 1 })
  const base = { project: 'demo', projectName: 'Demo 项目' }
  const h: Harness = {
    dir,
    clock,
    svc: undefined as unknown as ExternalMessageService,
    targets: [
      { ...base, session: 'demo-worker-1', label: 'W-H-1', id: 'W-1', role: 'worker-1', status: 'busy', bgId: 'b1', pid: 100 },
      { ...base, session: 'demo-reviewer', label: 'reviewer', role: 'reviewer', status: 'idle', bgId: 'b2', pid: 200 }
    ],
    alive: [entry('demo-worker-1', 'b1', 100, 'busy'), entry('demo-reviewer', 'b2', 200, 'idle')],
    parents: new Map([[1, 0], [100, 1], [101, 100], [102, 101], [200, 1], [OUTSIDE, 1]]),
    writes: [],
    timeline: [],
    cards: [],
    typing: new Set(),
    notReady: new Set(),
    dialogs: new Set(),
    listCalls: 0,
    async restart() {
      h.svc?.dispose()
      await h.svc?.whenIdle()
      h.svc = new ExternalMessageService({
        dataDir: dir,
        now: opts.realTimers ? Date.now : clock.now,
        setTimer: opts.realTimers ? (fn, ms) => setTimeout(fn, ms) : clock.setTimer,
        clearTimer: opts.realTimers ? (t) => clearTimeout(t as NodeJS.Timeout) : clock.clearTimer,
        targets: async () => h.targets,
        listAlive: async () => {
          h.listCalls++
          return h.alive
        },
        parents: async () => h.parents,
        userTyping: (s) => h.typing.has(s),
        ready: (s) => !h.notReady.has(s),
        dialogOpen: async (s) => h.dialogs.has(s),
        write: (session, text) => void h.writes.push({ session, text }),
        timeline: async (_p, _s, text) => void h.timeline.push(text),
        onChange: () => undefined,
        onPending: (c) => void h.cards.push(c),
        log: () => undefined
      })
      await h.svc.start()
    },
    setStatus(session, status, live = status) {
      const t = h.targets.find((x) => x.session === session) as ExternalTarget
      t.status = status
      const old = h.alive.find((x) => x.name === session)
      h.alive = h.alive.filter((x) => x.name !== session)
      if (live !== null) h.alive.push({ ...(old ?? entry(session, t.bgId ?? '', t.pid ?? 0, live)), status: live })
    },
    async close() {
      h.svc.dispose()
      await h.svc.whenIdle()
      await rm(dir, { recursive: true, force: true })
    }
  }
  await h.restart()
  return h
}
