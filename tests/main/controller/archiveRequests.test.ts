import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ArchiveRequestService, type ArchiveRequestDeps } from '../../../src/main/controller/archiveRequests'
import { ArchiveRequestStore } from '../../../src/main/project/archiveRequestStore'
import { PlanError, type ResolvedPlan } from '../../../src/main/git/archivePlan'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { ArchiveConfirmPush, ArchiveRequest } from '../../../src/shared/archiveRequest'
import type { ArchivePreview, ArchiveResult } from '../../../src/shared/projectArchive'
import type { ProjectConfig } from '../../../src/shared/types'

let dir: string
let board: BoardStore
let projects: Map<string, ProjectConfig>
let injected: Array<[string, string]>
let events: string[]
let sent: Array<[number, ArchiveConfirmPush]>
let overviewPops: ArchiveConfirmPush[]
let notices: string[]
let broadcasts: ArchiveRequest[][]
let archived: Array<[number | undefined, string, ResolvedPlan]>
let archiveImpl: () => Promise<ArchiveResult | { cancelled: true }>
let openWindows: Set<number>
let running: boolean
let svc: ArchiveRequestService
let store: ArchiveRequestStore

const cfg = (slug: string, withArchitect = true): ProjectConfig => ({
  slug,
  name: slug.toUpperCase(),
  repoPath: '/repo',
  mainBranch: 'develop',
  goal: '',
  worktreeRoot: '/repo-worktrees',
  sessions: [{ role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }, ...(withArchitect ? [{ role: 'architect', model: 'opus', cwd: 'repo' as const, modelProvider: 'claude-official' }] : [])]
})

let previewPacked: readonly string[] | undefined
let previewRemovals: readonly string[] | undefined
const preview: ArchivePreview = { slug: 'demo', name: 'DEMO', worktrees: [{ role: 'worker-1', session: 'demo-worker-1', label: 'W-1', path: '/repo-worktrees/worker-1', exists: true, dirtyFiles: 0, bytes: 4000 }], dataBytes: 1000, estimatedArchiveBytes: 1000, estimatedFreedBytes: 4000, archivePath: '/data/archives/demo.tar.gz', freeBytes: 1e9 }

const okResult: ArchiveResult = { slug: 'demo', archivePath: '/data/archives/demo.tar.gz', freedBytes: 4000, removed: ['/repo-worktrees/worker-1'], failed: [], unstopped: [] }

/** 白名单校验的替身：路径以 /bad 开头就拒绝，其余原样通过（真实校验见 tests/main/git/archivePlan.test.ts）。 */
const fakeValidate: NonNullable<ArchiveRequestDeps['validate']> = async (input) => {
  const bad = [...input.include, ...input.cleanup].filter((i) => i.path.startsWith('/bad'))
  if (bad.length > 0) throw new PlanError(bad.map((b) => `${b.path}：不在白名单里`))
  return { include: input.include.map((i) => ({ ...i, kind: 'dir' as const })), cleanup: input.cleanup.map((i) => ({ ...i, kind: 'dir' as const })) }
}

function makeService(): ArchiveRequestService {
  store = new ArchiveRequestStore(dir)
  return new ArchiveRequestService({
    store,
    getProject: async (slug) => projects.get(slug),
    projectHandle: async (slug, opts) => {
      if (!running && !opts?.start) return undefined
      running = true
      return {
        name: projects.get(slug)?.name ?? slug,
        architect: 'demo-architect',
        board,
        notifyArchitect: (key, text) => void injected.push([key, text]),
        event: async (text) => void events.push(text)
      }
    },
    preview: async (_slug, packed, removals) => {
      previewPacked = packed
      previewRemovals = removals
      return preview
    },
    planScope: async () => ({ repoPath: '/repo', worktreeDirs: [], claudeDirs: [] }),
    validate: fakeValidate,
    dirBytes: async (p) => (p.includes('logs') ? 500 : 200),
    archive: async (windowId, slug, plan) => {
      archived.push([windowId, slug, plan])
      return archiveImpl()
    },
    windowExists: (id) => openWindows.has(id),
    sendConfirm: (windowId, push) => void sent.push([windowId, push]),
    confirmInOverview: (push) => void overviewPops.push(push),
    notify: (o) => void notices.push(o.title),
    broadcast: (active) => void broadcasts.push(active),
    log: () => undefined
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-archive-svc-'))
  board = new BoardStore(join(dir, 'projects', 'demo'), new EventLog(join(dir, 'projects', 'demo')))
  projects = new Map([
    ['demo', cfg('demo')],
    ['solo', cfg('solo', false)]
  ])
  injected = []
  events = []
  sent = []
  overviewPops = []
  notices = []
  broadcasts = []
  archived = []
  archiveImpl = async () => okResult
  openWindows = new Set([7])
  running = false
  svc = makeService()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const plan = { include: [{ path: '/repo/logs', reason: '运行日志' }], cleanup: [{ path: '/repo/.cache', reason: '缓存' }] }

async function startDemo(origin: number | undefined = 7): Promise<ArchiveRequest> {
  const r = await svc.start(origin, 'demo')
  if (r.kind !== 'request') throw new Error('应建归档请求')
  return r.request
}

describe('归档前沟通：归档请求', () => {
  it('没有 architect 的项目退回原流程（direct），不建请求、不建讨论', async () => {
    expect(await svc.start(7, 'solo')).toEqual({ kind: 'direct' })
    expect(await store.list()).toEqual([])
    expect(await board.listDiscussions()).toEqual([])
  })

  it('有 architect：建请求与 needs-user 讨论（主题含预检与默认清单），订阅并通知 architect；项目没运行时先拉起；再点「归档」返回同一个请求', async () => {
    const req = await startDemo()
    expect(running).toBe(true)
    expect(req).toMatchObject({ id: 'AR-1', slug: 'demo', status: 'discussing', origin: 7, discussionId: 'D-1' })
    const d = await board.getDiscussion('D-1')
    expect(d).toMatchObject({ title: '归档准备：DEMO', status: 'needs-user', subscribers: ['demo-architect'] })
    expect(d.body).toContain('默认清理')
    expect(injected[0][0]).toBe('archive-request:AR-1')
    expect(injected[0][1]).toContain('[flagship-event] 归档请求 AR-1')
    expect(broadcasts.at(-1)?.map((r) => r.id)).toEqual(['AR-1'])
    // 从另一个窗口再点一次：同一个请求，发起窗口更新
    const again = await svc.start(9, 'demo')
    expect(again).toMatchObject({ kind: 'request', request: { id: 'AR-1', origin: 9 } })
    expect(await board.listDiscussions()).toHaveLength(1)
  })

  it('讨论定论但还没提交清单：不弹框，提醒 architect 补交；补交后立即弹框', async () => {
    const req = await startDemo()
    await board.replyDiscussion('D-1', 'demo-architect', '就这样', 'settled')
    await svc.onDiscussionSettled('demo', 'D-1')
    expect(sent).toEqual([])
    expect(overviewPops).toEqual([])
    expect((await store.get(req.id))?.status).toBe('discussing')
    expect(injected.at(-1)?.[1]).toContain('还没有提交清单')

    const text = await svc.submitPlan('demo', req.id, plan, 'demo-architect')
    expect(text).toContain('已弹出确认框')
    expect((await store.get(req.id))?.status).toBe('confirming')
    expect(sent).toEqual([[7, { slug: 'demo', requestId: 'AR-1' }]])
    expect(notices).toEqual(['归档待确认：DEMO'])
  })

  it('先提交清单、后定论：定论时弹框；发起窗口已关闭时改在总览窗口弹', async () => {
    const req = await startDemo()
    expect(await svc.submitPlan('demo', req.id, plan, 'demo-architect')).toContain('定论（settled）后')
    expect(sent).toEqual([])
    openWindows.clear()
    await svc.onDiscussionSettled('demo', 'D-1')
    expect(overviewPops).toEqual([{ slug: 'demo', requestId: 'AR-1', overview: true }])
    expect((await store.get(req.id))?.plan).toMatchObject({ include: [{ path: '/repo/logs' }], cleanup: [{ path: '/repo/.cache' }], submittedBy: 'demo-architect' })
  })

  it('清单不合格：整份拒绝，请求不变；不是本项目的请求、已结束的请求不能提交', async () => {
    const req = await startDemo()
    await expect(svc.submitPlan('demo', req.id, { include: [{ path: '/bad/x', reason: 'r' }], cleanup: [] }, 'demo-architect')).rejects.toThrow('清单不合格')
    expect((await store.get(req.id))?.plan).toBeUndefined()
    await expect(svc.submitPlan('other', req.id, plan, 'x')).rejects.toThrow('不属于本项目')
    await svc.cancel(req.id)
    await expect(svc.submitPlan('demo', req.id, plan, 'demo-architect')).rejects.toThrow('不能再提交清单')
  })

  it('确认框：各项大小与按清单的估算；确认后按清单归档 → 已归档', async () => {
    const req = await startDemo()
    await svc.submitPlan('demo', req.id, plan, 'demo-architect')
    await svc.onDiscussionSettled('demo', 'D-1')
    const v = await svc.planView(req.id)
    expect(v.include).toEqual([{ path: '/repo/logs', reason: '运行日志', bytes: 500 }])
    expect(v.cleanup).toEqual([{ path: '/repo/.cache', reason: '缓存', bytes: 200 }])
    expect(v.estimatedArchiveBytes).toBe(1500)
    expect(v.estimatedFreedBytes).toBe(4000 + 1000 + 200 - 1500)
    expect(previewPacked).toEqual(['/repo/logs'])
    expect(previewRemovals).toEqual(['/repo/.cache'])

    const r = await svc.confirm(3, req.id)
    expect(r).toBe(okResult)
    expect(archived).toEqual([[3, 'demo', { include: [{ path: '/repo/logs', reason: '运行日志', kind: 'dir' }], cleanup: [{ path: '/repo/.cache', reason: '缓存', kind: 'dir' }] }]])
    expect((await store.get(req.id))?.status).toBe('done')
    expect(broadcasts.at(-1)).toEqual([]) // 不再是进行中
  })

  it('确认前不能归档；归档失败 / 忙碌确认框里取消：回到待确认，可以再试', async () => {
    const req = await startDemo()
    await expect(svc.confirm(7, req.id)).rejects.toThrow('不在待确认状态')
    await svc.submitPlan('demo', req.id, plan, 'demo-architect')
    await svc.onDiscussionSettled('demo', 'D-1')
    archiveImpl = async () => {
      throw new Error('打包项目数据失败')
    }
    await expect(svc.confirm(7, req.id)).rejects.toThrow('打包项目数据失败')
    expect(await store.get(req.id)).toMatchObject({ status: 'confirming', lastError: '打包项目数据失败' })
    archiveImpl = async () => ({ cancelled: true })
    expect(await svc.confirm(7, req.id)).toEqual({ cancelled: true })
    expect((await store.get(req.id))?.status).toBe('confirming')
  })

  it('取消：请求结束，讨论用 closed 关闭并写明原因；讨论被别人关闭时请求随之取消', async () => {
    const req = await startDemo()
    await svc.cancel(req.id)
    expect(await store.get(req.id)).toMatchObject({ status: 'cancelled', cancelReason: '用户取消了归档' })
    const d = await board.getDiscussion('D-1')
    expect(d.status).toBe('closed')
    expect(d.body).toContain('归档请求 AR-1 已取消')

    const req2 = await startDemo()
    await svc.onDiscussionClosed('demo', req2.discussionId ?? '', 'flagship', 'app 自己关的') // app 关的不处理
    expect((await store.get(req2.id))?.status).toBe('discussing')
    await svc.onDiscussionClosed('demo', req2.discussionId ?? '', 'demo-architect', '用户说不归档了')
    expect((await store.get(req2.id))?.cancelReason).toContain('用户说不归档了')
  })

  it('app 重启：归档中的请求在第一次使用时恢复（没归档完 → 待确认）', async () => {
    const req = await startDemo()
    await svc.submitPlan('demo', req.id, plan, 'demo-architect')
    await svc.onDiscussionSettled('demo', 'D-1')
    await store.update(req.id, { status: 'archiving' }) // 模拟归档进行中 app 退出
    svc = makeService()
    const active = await svc.listActive()
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ id: 'AR-1', status: 'confirming' })
    expect(active[0].lastError).toContain('没有完成')
  })
})
