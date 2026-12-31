import { execFileSync } from 'node:child_process'
import { RESEARCH_ACTOR } from '../../src/shared/research'
import { enableTimeline } from '../helpers/timelineBackend'
import { inspectBackground } from '../../src/main/controller/backgroundIdleClose'
import { existsSync } from 'node:fs'
import { workerTier } from '../../src/shared/dispatchRules'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { AppController, type WindowHost } from '../../src/main/appController'
import { resolveAppPaths, type AppPaths } from '../../src/main/paths'
import { buildRouting } from '../../src/shared/routing'
import type { PtyProcess } from '../../src/main/session/ptyHub'
import type { SpawnFn } from '../../src/main/update/selfUpdate'
import { defaultSessions, ProjectStore } from '../../src/main/store/projectStore'
import { BoardStore, InvalidTransitionError } from '../../src/main/store/boardStore'
import { withLock } from '../../src/main/store/atomicFile'
import { EventLog } from '../../src/main/store/eventLog'
import { loadSettings } from '../../src/main/settings'
import { execSnapshot, resetExecStats } from '../../src/main/execStats'
import { IPC_PUSH } from '../../src/shared/ipc'
import type { AgentListEntry, FlagshipEvent, ProjectConfig } from '../../src/shared/types'
import type { ModelProfiles } from '../../src/shared/modelProfiles'
import type { ProjectContext as ProjectContextT } from '../../src/main/controller/types'
import { manualClock } from '../helpers/clock'
import { fakeCipher } from '../helpers/fakeCipher'
import { waitFor } from '../helpers/waitFor'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerTools } from '../../src/main/mcp/tools'

const project = (slug: string): ProjectConfig => ({
  slug,
  name: `Project ${slug}`,
  repoPath: '/repo',
  mainBranch: 'main',
  goal: 'g',
  worktreeRoot: '/wt',
  // 全部在主仓库运行，避免触发 worktree 逻辑；角色须是提示词模板支持的内置角色。
  // 固定的 5 个会话（与默认新项目的 5 个 worker 无关，用例按需自己 addWorker）
  sessions: defaultSessions()
    .filter((s) => !['worker-2', 'worker-3', 'worker-4', 'worker-5'].includes(s.role))
    .map((s) => ({ ...s, model: s.role === 'worker-1' ? 'sonnet' : s.model, cwd: 'repo' as const }))
})
const ROLES = ['triage', 'architect', 'worker-1', 'reviewer', 'task-manager']

interface Sent {
  windowId: number
  channel: string
  args: unknown[]
}

let tmp: string
let paths: AppPaths
let sent: Sent[]
let broadcasts: { channel: string; args: unknown[] }[]
let focused: number[]
let titles: Map<number, string | null>
let existing: Set<number>
let ptyData: Map<string, (d: string) => void>
let controller: AppController
let focusedWindows: Set<number>
let relaunches: number
let ptyWrites: string[]
let nextWindow: number
let notifications: { title: string; body: string; onClick: () => void }[]
let alive: AgentListEntry[]
let started: { name: string; model: string }[]
let startSpecs: Array<{ name: string; model?: string; profile: { set: Record<string, string>; clear: string[] }; sessionEnv?: Record<string, string>; initialPrompt?: string; contextLimit?: number }>
let worktreeCalls: Array<{ role: string; branch?: string }>
let ensureCalls: Array<{ dir: string; requireBranch?: boolean }>
/** 测试里覆盖 claude stop 的行为 */
let stopImpl: ((id: string) => Promise<void>) | undefined
/** 设置后 cli.start 要等它（模拟启动很慢，TK-227） */
let startGate: Promise<void> | undefined
let stopped: string[]
let worktrees: string[]
/** host.confirm 的返回值与收到的确认文案（TK-209） */
let confirmAnswer: boolean
let confirms: string[]

const host: WindowHost = {
  send: (windowId, channel, ...args) => void sent.push({ windowId, channel, args }),
  broadcast: (channel, ...args) => void broadcasts.push({ channel, args }),
  focus: (id) => void focused.push(id),
  exists: (id) => existing.has(id),
  onWindowProject: (id, p) => void titles.set(id, p ? p.name : null),
  confirm: (_id, opts) => {
    confirms.push(opts.message)
    return Promise.resolve(confirmAnswer)
  },
  relaunch: () => void relaunches++,
  isFocused: (id) => focusedWindows.has(id),
  createWindow: () => {
    const id = nextWindow++
    existing.add(id)
    return id
  },
  notify: (n) => void notifications.push(n)
}

function sentTo(windowId: number, channel: string): Sent[] {
  return sent.filter((s) => s.windowId === windowId && s.channel === channel)
}

function entry(name: string): AgentListEntry {
  return { id: `bg-${name}`, sessionId: `sid-${name}`, name, cwd: '/repo', kind: 'background', pid: 1, status: 'idle' }
}

/** 终端按需挂载（TK-116）：窗口 1 选中该会话（bg-<会话名>）并等 attach 建立。 */
async function watchTerminal(bgId: string): Promise<void> {
  await controller.setTerminalViewed(1, bgId.slice('bg-'.length))
  await waitFor(() => expect(ptyData.has(bgId)).toBe(true))
}

/** 窗口 1 取会话的屏幕快照（序列化文本，TK-167）。 */
async function screenText(name: string): Promise<string> {
  return (await controller.ptySnapshot(1, name))?.data ?? ''
}

/**
 * 手动派单：项目的派单引擎会在任务事件后异步自动派单，可能抢在用例的 dispatchTask 之前（TK-247）。
 * 任务已被派走（InvalidTransitionError）视为目的已达成；其余错误照常抛出。
 */
async function dispatchSettled(board: BoardStore | undefined, id: string, worker = 'alpha-worker-1'): Promise<void> {
  try {
    await board?.dispatchTask(id, worker)
  } catch (err) {
    if (!(err instanceof InvalidTransitionError)) throw err
  }
}

/** 控制器默认注入的当前时间：本机时区 2026-11-17 12:00（落在 18:00–09:00 窗口之外），派单引擎 / 每天时段检查不随真实时钟变化（TK-234） */
const FIXED_NOW = new Date(2026, 10, 17, 12, 0, 0).getTime()

function makeController(extra: Partial<ConstructorParameters<typeof AppController>[0]> = {}): AppController {
  return new AppController({
    now: () => FIXED_NOW,
    secretCipher: fakeCipher(),
    // 不跑真实的 ps：进程快照为空、负载正常
    proc: { scan: async () => [], loadAvg: () => ({ load1: 0, cores: 8 }) },
    // 不读本机真实的会话记录
    locateTranscript: async () => undefined,
    ...extra,
    paths,
    settings: { claudePath: '/bin/claude', ...extra.settings },
    host,
    spawnPty: (_file, args): PtyProcess => {
      const bgId = args[1]
      return {
        write: (d) => void ptyWrites.push(`${bgId}:${d}`),
        resize: () => undefined,
        kill: () => undefined,
        onData: (cb) => void ptyData.set(bgId, cb),
        onExit: () => undefined
      }
    },
    // 初始时两个项目的全部会话都"已存活"：对账只关联、不启动。
    cli: {
      start: async (spec) => {
        if (startGate) await startGate
        started.push({ name: spec.name, model: spec.model })
        startSpecs.push({ name: spec.name, model: spec.model, profile: spec.profile, sessionEnv: spec.sessionEnv, initialPrompt: spec.initialPrompt, contextLimit: spec.contextLimit })
        alive.push(entry(spec.name))
        return { bgId: `bg-${spec.name}` }
      },
      // 停止只按存活条目的 id（I3）
      stop: (id) => {
        stopped.push(id)
        if (stopImpl) return stopImpl(id)
        alive = alive.filter((a) => a.id !== id)
        return Promise.resolve()
      },
      listAlive: () => Promise.resolve([...alive])
    },
    session: {
      pollMs: 3_600_000,
      git: {
        resolveSessionCwd: (_cfg, s, opts) => {
          const branch = opts?.worktreeBranch ? opts.worktreeBranch(s.role) : `b/${s.role}`
          worktreeCalls.push({ role: s.role, ...(opts?.worktreeBranch ? { branch } : {}) })
          return Promise.resolve({ dir: s.cwd === 'repo' ? '/repo' : `/wt/${s.role}`, branch, createFrom: 'main' })
        },
        ensureWorktree: (_repo, dir, opts) => {
          ensureCalls.push({ dir, requireBranch: opts.requireBranch })
          // 与真实行为一致：同一目录第二次是 reused
          const result = worktrees.includes(dir) ? 'reused' : 'created'
          worktrees.push(dir)
          return Promise.resolve(result)
        }
      },
      ensureTrusted: () => Promise.resolve()
    }
  })
}

async function seedProject(slug: string): Promise<void> {
  await new ProjectStore(paths).save(project(slug))
  const dir = paths.projectDir(slug)
  await mkdir(dir, { recursive: true })
  const records = Object.fromEntries(
    ROLES.map((role) => [paths.sessionName(slug, role), { cwd: '/repo', token: `tok-${slug}-${role}` }])
  )
  await writeFile(join(dir, 'sessions.json'), JSON.stringify(records))
}

/** 归档 I/O 的纯 fs 实现（D-69）：不起 tar / du 进程；"压缩包"是一个记录全部文件内容的 JSON。 */
function fakeArchiveIo(): NonNullable<ConstructorParameters<typeof AppController>[0]['archiveIo']> {
  const walk = async (dir: string, base = dir): Promise<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (const d of await readdir(dir, { withFileTypes: true })) {
      if (d.name.endsWith('.lock')) continue
      const p = join(dir, d.name)
      if (d.isDirectory()) Object.assign(out, await walk(p, base))
      else out[`./${p.slice(base.length + 1)}`] = await readFile(p, 'base64')
    }
    return out
  }
  return {
    dirBytes: async () => 1024,
    freeBytes: async () => 1024 ** 4,
    tar: {
      create: async (src, out) => writeFile(out, JSON.stringify(await walk(src))),
      list: async (file) => Object.keys(JSON.parse(await readFile(file, 'utf8')) as Record<string, string>),
      extract: async (file, dest) => {
        for (const [rel, text] of Object.entries(JSON.parse(await readFile(file, 'utf8')) as Record<string, string>)) {
          const p = join(dest, rel)
          await mkdir(dirname(p), { recursive: true })
          await writeFile(p, text, 'base64')
        }
      }
    }
  }
}

const stateFile = (): string => join(paths.dataDir, 'state.json')
const readState = async (): Promise<unknown> => JSON.parse(await readFile(stateFile(), 'utf8'))

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'fs-appctl-'))
  paths = resolveAppPaths({ appDataDir: tmp, isPackaged: true })
  sent = []
  broadcasts = []
  focused = []
  titles = new Map()
  existing = new Set([1, 2, 3])
  focusedWindows = new Set()
  relaunches = 0
  ptyWrites = []
  nextWindow = 10
  notifications = []
  ptyData = new Map()
  started = []
  startSpecs = []
  worktreeCalls = []
  ensureCalls = []
  stopImpl = undefined
  confirmAnswer = true
  confirms = []
  startGate = undefined
  stopped = []
  worktrees = []
  alive = ['alpha', 'beta'].flatMap((slug) => ROLES.map((role) => entry(paths.sessionName(slug, role))))
  await seedProject('alpha')
  await seedProject('beta')
  controller = makeController()
})

afterEach(async () => {
  // 先等后台还在持锁的写入（events 追加等）收尾再删目录：否则 proper-lockfile 的锁刷新发现锁文件没了，抛 ECOMPROMISED（TK-142）
  await controller.disposeAsync()
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) // 后台的异步写（如 state.json）可能与清理竞争：ENOTEMPTY 时重试
})

describe('窗口与项目绑定', () => {
  it('未绑定项目的窗口调用项目相关 IPC 会报错', async () => {
    await expect(controller.listTasks(1)).rejects.toThrow('此窗口尚未打开项目')
    await expect(controller.getSessions(1)).resolves.toEqual([])
    await expect(controller.getCurrentProject(1)).resolves.toBeNull()
    await expect(controller.sendUserInput(1, 'hi')).rejects.toThrow('此窗口尚未打开项目')
    // repoTree（TK-32）同样只对已绑定项目的窗口可用；不接受任何参数
    await expect(controller.repoTree(1)).rejects.toThrow('此窗口尚未打开项目')
  })

  it('两个窗口各开一个项目：当前项目、标题、会话互不串扰', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    expect((await controller.getCurrentProject(2))?.slug).toBe('beta')
    expect(titles.get(1)).toBe('Project alpha')
    expect(titles.get(2)).toBe('Project beta')
    expect((await controller.getSessions(1)).map((s) => s.name)).toEqual(ROLES.map((r) => `alpha-${r}`))
    expect((await controller.getSessions(2)).map((s) => s.name)).toEqual(ROLES.map((r) => `beta-${r}`))
    // projectChanged 只发给绑定该项目的窗口
    expect(sentTo(1, IPC_PUSH.projectChanged).map((s) => (s.args[0] as ProjectConfig).slug)).toEqual(['alpha'])
    expect(sentTo(2, IPC_PUSH.projectChanged).map((s) => (s.args[0] as ProjectConfig).slug)).toEqual(['beta'])
  })

  it('窗口不能操作其他项目的会话终端', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await expect(controller.ptyWrite(1, 'beta-triage', 'x')).rejects.toThrow('不属于当前项目')
    await expect(controller.ptySnapshot(2, 'alpha-triage')).rejects.toThrow('不属于当前项目')
  })

  it('终端干预（TK-87）：默认拒绝用户输入；干预中才写入 PTY；结束 / 切换 / 窗口关闭后恢复拒绝；每次变化写一条事件', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1') // 干预必然发生在可见（已挂载）的终端上
    const mine = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-worker-1:') && w.endsWith(':hello'))
    // 默认只读：不抛错、不写入
    await controller.ptyWrite(1, 'alpha-worker-1', 'hello')
    expect(mine()).toEqual([])
    // 进入干预：只放行这个会话
    await controller.setIntervention(1, 'alpha-worker-1')
    await controller.ptyWrite(1, 'alpha-worker-1', 'hello')
    expect(mine()).toHaveLength(1)
    await controller.ptyWrite(1, 'alpha-triage', 'hello')
    expect(ptyWrites.filter((w) => w.startsWith('bg-alpha-triage:') && w.endsWith(':hello'))).toEqual([])
    // 别的窗口不受影响
    await controller.openProject(2, 'beta')
    await controller.ptyWrite(2, 'beta-worker-1', 'hello')
    expect(ptyWrites.filter((w) => w.startsWith('bg-beta-worker-1:'))).toEqual([])
    // 结束干预后恢复拒绝
    await controller.setIntervention(1, null)
    await controller.ptyWrite(1, 'alpha-worker-1', 'hello')
    expect(mine()).toHaveLength(1)
    // 进入后切到另一个会话：先结束再开始
    await controller.setIntervention(1, 'alpha-worker-1')
    await controller.setIntervention(1, 'alpha-reviewer')
    await controller.ptyWrite(1, 'alpha-worker-1', 'hello')
    expect(mine()).toHaveLength(1)
    // 窗口关闭：干预结束（不持久化）
    controller.windowClosed(1)
    const interventionTexts = async (): Promise<string[]> => (await new EventLog(paths.projectDir('alpha')).list()).filter((e) => e.kind === 'intervention').map((e) => e.text)
    await vi.waitFor(async () => expect(await interventionTexts()).toHaveLength(6))
    const texts = await interventionTexts()
    expect(texts).toEqual(['用户开始干预 alpha-worker-1', '用户结束干预 alpha-worker-1', '用户开始干预 alpha-worker-1', '用户结束干预 alpha-worker-1', '用户开始干预 alpha-reviewer', '用户结束干预 alpha-reviewer'])
  })

  it('终端干预：不能干预其他项目的会话；app 自身的注入不受影响', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.setIntervention(1, 'beta-triage')).rejects.toThrow('不属于当前项目')
    await controller.setIntervention(1, null) // 结束一个不存在的干预：无副作用
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h') // triage 就绪后注入才会写入
    await controller.sendUserInput(1, '把 TK-1 提为 P0') // 经 TriageBridge 注入，不经 ptyWrite：非干预状态下照样写入
    await vi.waitFor(() => expect(ptyWrites.some((w) => w.startsWith('bg-alpha-triage:') && w.includes('把 TK-1 提为 P0'))).toBe(true))
  })

  it('项目已在另一个窗口打开时聚焦该窗口，不重复绑定', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'alpha')
    expect(focused).toEqual([1])
    await expect(controller.getCurrentProject(2)).resolves.toBeNull()
    expect(sentTo(2, IPC_PUSH.projectChanged)).toHaveLength(0)
  })

  it('webContents 身份变化后的绑定自愈（TK-51）：绑定迁到新编号并重新推送项目状态', async () => {
    await controller.openProject(1, 'alpha')
    controller.migrateWindowBinding(1, 9)
    expect((await controller.getCurrentProject(9))?.slug).toBe('alpha')
    await expect(controller.getCurrentProject(1)).resolves.toBeNull() // 旧编号的绑定已删
    expect(sentTo(9, IPC_PUSH.projectChanged)).toHaveLength(1) // 迁移补发的推送（打开项目的推送发给了旧编号）
    expect(sentTo(9, IPC_PUSH.sessions)).toHaveLength(1)
    // 旧编号没有绑定：迁移是无操作
    controller.migrateWindowBinding(7, 8)
    await expect(controller.getCurrentProject(8)).resolves.toBeNull()
    expect(sentTo(8, IPC_PUSH.projectChanged)).toHaveLength(0)
    // 新旧编号相同（页面就绪但身份未变）：不动
    controller.migrateWindowBinding(9, 9)
    expect((await controller.getCurrentProject(9))?.slug).toBe('alpha')
  })

  describe('切换项目 switchProject（TK-253）', () => {
    it('已在另一个窗口打开 → 聚焦那个窗口，当前窗口保持原项目，不新开窗口', async () => {
      await controller.openProject(1, 'alpha')
      await controller.openProject(2, 'beta')
      const next = nextWindow
      await controller.switchProject(2, 'alpha')
      expect(focused).toEqual([1])
      expect(nextWindow).toBe(next)
      expect((await controller.getCurrentProject(2))?.slug).toBe('beta')
    })

    it('没在任何窗口打开 → 新开窗口打开，当前窗口保持原项目', async () => {
      await controller.openProject(1, 'alpha')
      const created = nextWindow
      await controller.switchProject(1, 'beta')
      expect(nextWindow).toBe(created + 1)
      expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
      expect((await controller.getCurrentProject(created))?.slug).toBe('beta')
      expect(titles.get(created)).toBe('Project beta')
    })

    it('当前窗口还没有项目 → 本窗口直接打开，不新开窗口', async () => {
      const created = nextWindow
      await controller.switchProject(1, 'alpha')
      expect(nextWindow).toBe(created)
      expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    })

    it('选中的就是当前项目 → 什么都不做', async () => {
      await controller.openProject(1, 'alpha')
      const created = nextWindow
      focused = []
      await controller.switchProject(1, 'alpha')
      expect(nextWindow).toBe(created)
      expect(focused).toEqual([])
      expect(sentTo(1, IPC_PUSH.projectChanged)).toHaveLength(1)
    })
  })

  it('同一窗口重复打开同一项目是空操作', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(1, 'alpha')
    expect(focused).toEqual([])
    expect(sentTo(1, IPC_PUSH.projectChanged)).toHaveLength(1)
  })

  it('打开过程中窗口已关闭则不绑定', async () => {
    existing.delete(1)
    await controller.openProject(1, 'alpha')
    await expect(controller.getCurrentProject(1)).resolves.toBeNull()
  })

  it('项目不存在时报错', async () => {
    await expect(controller.openProject(1, 'nope')).rejects.toThrow('项目 nope 不存在')
  })

  it('窗口切换项目后，旧项目没有窗口使用，不再推送；新项目照常推送', async () => {
    await controller.openProject(1, 'alpha')
    const alpha = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    await controller.openProject(1, 'beta')
    sent = []
    await alpha?.events.append({ actor: 'x', kind: 'user_input', text: 'to alpha' })
    expect(sent).toEqual([])
    const beta = await controller.resolveMcp('beta', 'beta-triage', 'tok-beta-triage')
    await beta?.events.append({ actor: 'x', kind: 'user_input', text: 'to beta' })
    expect(sentTo(1, IPC_PUSH.event)).toHaveLength(1)
  })
})

describe('会话异常巡检 (TK-36)', () => {
  const tiny = { offlineMin: 0.0001, mcpFailures: 2 } // 约 6ms：由手动时钟推进（TK-79），不依赖真实耗时
  let clock = manualClock()
  const mk = (probe: () => Promise<boolean> = () => Promise.resolve(true)): AppController => {
    clock = manualClock()
    return makeController({ settings: { watchdog: tiny }, probeMcp: probe, watchdogNow: clock.now })
  }
  const sleep = async (ms: number): Promise<void> => clock.advance(ms)
  // 巡检告警降级（本机看板 TK-27）：会话 / 环境类是 notice warn，任务一致性提示是 notice info——不再有 error
  const errors = async (): Promise<string[]> => (await controller.listEvents(1)).filter((e) => (e.kind === 'error' || e.kind === 'notice') && e.text.startsWith('巡检：')).map((e) => e.text)

  it('意外离线（不是界面手动停止）：写巡检 error 事件、左栏会话显示原因、发系统通知；30 分钟内不重复', async () => {
    controller.dispose()
    controller = mk()
    await controller.openProject(1, 'alpha')
    const ctx = await controller.resolveMcp('alpha', 'alpha-worker-1', 'tok-alpha-worker-1')
    await ctx?.sessions.stop('worker-1') // 绕过界面：等同于 claude 后台进程被外部停掉
    await controller.runWatchdog() // 记下离线起点
    await sleep(20)
    await controller.runWatchdog()
    await waitFor(async () => expect((await errors()).some((t) => t.startsWith('巡检：意外离线'))).toBe(true))
    expect((await controller.getSessions(1)).find((s) => s.role === 'worker-1')?.alert).toContain('意外离线')
    await waitFor(() => expect(notifications.some((n) => n.title.includes('意外离线'))).toBe(true))
    const count = (await errors()).length
    await controller.runWatchdog()
    await sleep(20)
    expect((await errors()).length).toBe(count) // 去重
  })

  describe('任务状态一致性 (TK-49)', () => {
    const board = async () => (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect'))?.board
    const mkTasks = (git: (args: string[]) => Promise<string> = () => Promise.resolve('')): AppController => {
      clock = manualClock()
      return makeController({
        settings: { watchdog: { taskReviewStaleMin: 0.0001, taskReviewMergedMin: 0.0001 } },
        watchdogNow: clock.now,
        update: { enabled: false, git: (_cwd, args) => git(args) }
      })
    }

    it('review 的分支已合入主工作分支：写巡检告警事件并在任务上追加备注，状态不变', async () => {
      controller.dispose()
      controller = mkTasks() // git stub：rev-parse 与 merge-base 都成功 = 分支存在且已是祖先
      await controller.openProject(1, 'alpha')
      const b = await board()
      const t = await b?.createTask({ title: '改文档', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
      const id = t?.id ?? ''
      await dispatchSettled(b, id)
      await b?.claimTask(id, 'alpha-worker-1', 'task/docs')
      await b?.updateTask(id, 'alpha-worker-1', { status: 'in_progress' })
      await b?.updateTask(id, 'alpha-worker-1', { status: 'review' })
      await controller.runWatchdog() // 记下"已合入"的起点（宽限期，TK-153）
      clock.advance(60_000)
      await controller.runWatchdog()
      await waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.kind === 'notice' && e.text.startsWith('巡检：任务已合入但仍在 review'))).toBe(true))
      await waitFor(async () => expect((await b?.getTask(id))?.body).toContain('flagship-watchdog：watchdog：任务已合入但仍在 review'))
      expect((await b?.getTask(id))?.status).toBe('review')
    })

    it('分支不是祖先（git 退出码 1）→ 不算已合入；分支不存在 → 无法判断，都不误报', async () => {
      controller.dispose()
      const exit1 = Object.assign(new Error('exit 1'), { code: 1 })
      let branchExists = true
      controller = mkTasks((args) => {
        if (args[0] === 'rev-parse') return branchExists ? Promise.resolve('') : Promise.reject(new Error('no ref'))
        if (args[0] === 'merge-base') return Promise.reject(exit1)
        return Promise.resolve('')
      })
      await controller.openProject(1, 'alpha')
      const b = await board()
      const t = await b?.createTask({ title: '改文档', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
      const id = t?.id ?? ''
      await dispatchSettled(b, id)
      await b?.claimTask(id, 'alpha-worker-1', 'task/docs')
      await b?.updateTask(id, 'alpha-worker-1', { status: 'in_progress' })
      await b?.updateTask(id, 'alpha-worker-1', { status: 'review' })
      await b?.updateTask(id, 'alpha-reviewer', { status: 'merged' })
      await controller.runWatchdog()
      await waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.text.startsWith('巡检：已合并的任务不在主工作分支'))).toBe(true))
      // 分支被删除后无法判断：不再新增告警
      controller.dispose()
      branchExists = false
      controller = mkTasks((args) => (args[0] === 'rev-parse' ? Promise.reject(new Error('no ref')) : Promise.resolve('')))
      await controller.openProject(1, 'alpha')
      const before = (await controller.listEvents(1)).filter((e) => e.text.startsWith('巡检：已合并')).length
      await controller.runWatchdog()
      await sleep(60_000) // 任务的 updatedAt 是真实写入时间：推进足够久，不受真实耗时影响
      expect((await controller.listEvents(1)).filter((e) => e.text.startsWith('巡检：已合并')).length).toBe(before)
    })
  })

  it('界面手动停止的会话不告警；重新启动后清除标记', async () => {
    controller.dispose()
    controller = mk()
    await controller.openProject(1, 'alpha')
    await controller.sessionAction(1, 'architect', 'stop')
    await controller.runWatchdog()
    await sleep(20)
    await controller.runWatchdog()
    expect((await errors()).filter((t) => t.includes('alpha-architect') || t.startsWith('巡检：意外离线'))).toEqual([])
    expect((await controller.getSessions(1)).find((s) => s.role === 'architect')?.alert).toBeUndefined()
  })

  it('MCP 自检连续失败：告警挂在 triage 名下', async () => {
    controller.dispose()
    controller = mk(() => Promise.resolve(false))
    await controller.openProject(1, 'alpha')
    await controller.runWatchdog()
    await controller.runWatchdog()
    await waitFor(async () => expect((await errors()).some((t) => t.startsWith('巡检：MCP 服务异常'))).toBe(true))
    expect((await controller.getSessions(1)).find((s) => s.role === 'triage')?.alert).toContain('MCP 服务异常')
  })

  it('PtyHub 记录最后输出时间；设置 watchdog.enabled=false 时不巡检', async () => {
    controller.dispose()
    controller = makeController({ settings: { watchdog: { ...tiny, enabled: false } } })
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    expect(controller.ptyHub.lastOutputAt('alpha-triage')).toBeUndefined()
    ptyData.get('bg-alpha-triage')?.('hello')
    expect(controller.ptyHub.lastOutputAt('alpha-triage')).toBeGreaterThan(Date.now() - 5000)
    const ctx = await controller.resolveMcp('alpha', 'alpha-worker-1', 'tok-alpha-worker-1')
    await ctx?.sessions.stop('worker-1')
    await controller.runWatchdog()
    await sleep(20)
    await controller.runWatchdog()
    expect(await errors()).toEqual([])
  })

  it('settings.watchdog 校验：布尔 enabled、正数阈值、未知字段报错', async () => {
    const { loadSettings } = await import('../../src/main/appController')
    const dir = join(tmp, 'settings-wd')
    await mkdir(dir, { recursive: true })
    const load = async (json: string): Promise<ReturnType<typeof loadSettings>> => {
      await writeFile(join(dir, 'settings.json'), json)
      return loadSettings(dir)
    }
    expect((await load('{}')).watchdog).toBeUndefined()
    expect((await load('{"watchdog":{"stuckBusyMin":30,"enabled":false}}')).watchdog).toEqual({ stuckBusyMin: 30, enabled: false })
    await expect(load('{"watchdog":{"stuckBusyMin":0}}')).rejects.toThrow('watchdog.stuckBusyMin')
    await expect(load('{"watchdog":{"enabled":"yes"}}')).rejects.toThrow('watchdog.enabled')
    await expect(load('{"watchdog":{"nope":1}}')).rejects.toThrow('不支持字段 nope')
    await expect(load('{"watchdog":3}')).rejects.toThrow('watchdog 必须是对象')
  })
})

describe('设置页 (TK-38)', () => {
  const settingsJson = async (): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(join(paths.dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>

  it('getSettings：当前值、缺省值、生效方式、密钥库已配置键名（不含值）；旧 .env.local 自动迁移并改名', async () => {
    await mkdir(paths.dataDir, { recursive: true })
    await writeFile(join(paths.dataDir, '.env.local'), 'ANTHROPIC_AUTH_TOKEN=sk-secret-value\n# c\nOTHER=1\n')
    const v = await controller.getSettings()
    expect(v.settings).toMatchObject({ claudePath: '/bin/claude' })
    expect(v.defaults).toMatchObject({ selfProject: 'flagship', releaseBranch: 'main', taskReviewIntervalMin: 30, terminal: { fontSize: 14, lineHeight: 1.35 } })
    expect(v.effects).toMatchObject({ terminal: 'immediate', modelProviders: 'sessions', mcpPort: 'restart-app' })
    expect(v.secretKeys).toEqual(['ANTHROPIC_AUTH_TOKEN', 'OTHER'])
    expect(v.secretStorageAvailable).toBe(true)
    expect(existsSync(join(paths.dataDir, '.env.local'))).toBe(false)
    expect(existsSync(join(paths.dataDir, '.env.local.migrated'))).toBe(true)
    expect(JSON.stringify(v)).not.toContain('sk-secret-value')
    expect(v.builtinProfiles).toEqual(['claude-official'])
  })

  it('updateSettings：写入 settings.json、就地生效并广播给所有窗口；null 恢复默认；非法值整体拒绝', async () => {
    broadcasts = []
    const v = await controller.updateSettings({ terminal: { fontSize: 16 }, taskReviewIntervalMin: 0, defaultModel: 'opus' })
    expect(v.settings).toMatchObject({ terminal: { fontSize: 16 }, taskReviewIntervalMin: 0, defaultModel: 'opus' })
    expect(await settingsJson()).toEqual({ terminal: { fontSize: 16 }, taskReviewIntervalMin: 0, defaultModel: 'opus' })
    expect(broadcasts.some((b) => b.channel === IPC_PUSH.settingsChanged)).toBe(true)
    const v2 = await controller.updateSettings({ defaultModel: null })
    expect(v2.settings.defaultModel).toBeUndefined()
    expect(await settingsJson()).not.toHaveProperty('defaultModel')
    await expect(controller.updateSettings({ mcpPort: 0 })).rejects.toThrow('mcpPort')
    expect((await controller.getSettings()).settings.terminal).toEqual({ fontSize: 16 })
  })

  it('自定义 Model Provider：可新增并被 worker 选用；启动时 token 取自密钥库，缺失时该会话启动失败；密钥不落盘', async () => {
    await controller.openProject(1, 'alpha')
    const profile = { set: { ANTHROPIC_BASE_URL: 'https://proxy.example' }, clear: ['ANTHROPIC_API_KEY'], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] }
    await controller.updateSettings({ modelProviders: { 'my-proxy': profile } })
    expect(controller.listModelProviders()).toEqual(['claude-official', 'my-proxy'])
    // 缺密钥：新增 worker 虽然成功建出，但会话启动失败并说明缺哪个键
    await controller.addWorker(1, { model: 'haiku', modelProvider: 'my-proxy' })
    const failed = (await controller.getSessions(1)).find((s) => s.role === 'w-2')
    expect(failed).toMatchObject({ status: 'failed' })
    expect(failed?.error).toContain('ANTHROPIC_AUTH_TOKEN')
    // 补上密钥后重启：profile 带上密钥值，settings.json 里没有密钥
    await writeFile(join(paths.dataDir, '.env.local'), 'ANTHROPIC_AUTH_TOKEN=tok-abc\n')
    await controller.sessionAction(1, 'w-2', 'restart')
    const spec = startSpecs.find((s) => s.name === 'alpha-w-2')
    expect(spec?.profile.set).toEqual({ ANTHROPIC_BASE_URL: 'https://proxy.example', ANTHROPIC_AUTH_TOKEN: 'tok-abc' })
    expect(JSON.stringify(await settingsJson())).not.toContain('tok-abc')
    // 自检：缺 token 上报 unset 会判不一致
    const hello = await controller.resolveMcp('alpha', 'alpha-w-2', 'tok-alpha-w-2')
    expect(hello).toBeUndefined() // w-2 是新建的，没有预置 token：只验证上面的启动参数
  })

  it('被会话使用中的自定义 profile 不能删除；不再使用后可删除；写入 token 类键到 set 被拒绝', async () => {
    await controller.openProject(1, 'alpha')
    await writeFile(join(paths.dataDir, '.env.local'), 'T=1\n')
    await controller.updateSettings({ modelProviders: { 'my-proxy': { set: {}, clear: [], secretKeys: [] } } })
    await controller.addWorker(1, { model: 'haiku', modelProvider: 'my-proxy' })
    await expect(controller.updateSettings({ modelProviders: null })).rejects.toThrow('正被会话使用')
    await expect(controller.updateSettings({ modelProviders: {} })).rejects.toThrow('alpha/w-2')
    expect(controller.listModelProviders()).toContain('my-proxy')
    // 改回内置 profile 后可以删
    await controller.updateSession(1, 'w-2', { modelProvider: 'claude-official' })
    await controller.updateSettings({ modelProviders: null })
    expect(controller.listModelProviders()).toEqual(['claude-official'])
    await expect(
      controller.updateSettings({ modelProviders: { p1: { set: { ANTHROPIC_AUTH_TOKEN: 'sk-xxx' }, clear: [], secretKeys: [] } } })
    ).rejects.toThrow('密钥')
    expect(JSON.stringify(await settingsJson())).not.toContain('sk-xxx')
  })
})

describe('阻止系统空闲休眠（TK-98）', () => {
  const mkBlocker = (): { calls: string[]; blocker: { start: (t: 'prevent-app-suspension') => number; stop: (id: number) => void } } => {
    const calls: string[] = []
    return { calls, blocker: { start: (t) => (calls.push(`start:${t}`), 7), stop: (id) => void calls.push(`stop:${id}`) } }
  }

  it('有未完成任务时 start，任务全部完成（取消）后 stop；设置关闭不启动；界面状态可取', async () => {
    const b = mkBlocker()
    controller.dispose()
    controller = makeController({ sleepBlocker: b.blocker, sleepDebounceMs: 20, onBattery: () => true })
    await controller.openProject(1, 'alpha')
    const ctx = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    const t = await ctx?.board.createTask({ title: '做按钮', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await vi.waitFor(() => expect(b.calls).toEqual(['start:prevent-app-suspension']), { timeout: 10_000 })
    expect(controller.getSleepGuard()).toMatchObject({ active: true, count: 1, onBattery: true })
    expect(broadcasts.some((x) => x.channel === IPC_PUSH.sleepGuard)).toBe(true)
    await ctx?.board.updateTask(t?.id ?? '', 'alpha-architect', { status: 'cancelled' })
    await vi.waitFor(() => expect(b.calls).toEqual(['start:prevent-app-suspension', 'stop:7']), { timeout: 10_000 })
    expect(controller.getSleepGuard()).toMatchObject({ active: false, count: 0 })
  })

  it('settings.preventIdleSleep=false：有未完成任务也一次都不启动；运行时改回开启后才启动', async () => {
    const b = mkBlocker()
    controller.dispose()
    controller = makeController({ settings: { preventIdleSleep: false }, sleepBlocker: b.blocker, sleepDebounceMs: 20 })
    await controller.openProject(1, 'alpha')
    controller.startSleepGuard()
    const ctx = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    await ctx?.board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    // 关闭时 enabled() 在 refresh 与去抖到点都检查：没有任何会启动 blocker 的路径，等待只是给"万一启动了"留出时间
    await new Promise((r) => setTimeout(r, 150))
    expect(b.calls).toEqual([])
    expect(controller.getSleepGuard()).toMatchObject({ active: false, count: 1 })
    await controller.updateSettings({ preventIdleSleep: null }) // 恢复默认（开启）
    await vi.waitFor(() => expect(b.calls).toEqual(['start:prevent-app-suspension']), { timeout: 10_000 })
  })

  it('运行模式切换（TK-365）：写入 settings、向已打开项目的时间线记一条事件；设成相同值不重复记', async () => {
    await controller.openProject(1, 'alpha')
    await controller.updateSettings({ runMode: 'poor' })
    expect(controller.deps.settings.runMode).toBe('poor')
    await controller.updateSettings({ runMode: 'poor' })
    const events = await controller.listEvents(1)
    const modes = events.filter((e) => e.text.startsWith('运行模式：'))
    expect(modes).toHaveLength(1)
    expect(modes[0]?.text).toContain('默认 → 贫穷')
    expect(modes[0]?.text).toContain('H 1 级、M 2–3 级、L 4–5 级')
    await controller.updateSettings({ runMode: null })
    expect(controller.deps.settings.runMode).toBeUndefined()
    expect((await controller.listEvents(1)).filter((e) => e.text.startsWith('运行模式：'))).toHaveLength(2)
  })

  it('被释放且 notBefore 在阈值之后的任务不计入未完成（暂停任务在 controller 加载前写好，避免中间状态）', async () => {
    // 用独立的 BoardStore 直接在磁盘上准备数据：controller 看不到"先创建（todo）再释放"的中间状态，
    // 否则机器很慢时去抖到点会落在释放之前，blocker 先启动再停止（TK-102）。
    const dir = paths.projectDir('alpha')
    const board = new BoardStore(dir, new EventLog(dir))
    const t = await board.createTask({ title: '今晚做', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await dispatchSettled(board, t.id)
    await board.claimTask(t.id, 'alpha-worker-1', 'task/x')
    await board.updateTask(t.id, 'alpha-worker-1', { status: 'todo', note: '用户要求晚点做', notBefore: new Date(Date.now() + 8 * 3_600_000).toISOString() })
    const b = mkBlocker()
    controller.dispose()
    controller = makeController({ sleepBlocker: b.blocker, sleepDebounceMs: 20 })
    controller.windowClosed(1)
    await controller.openProject(1, 'alpha')
    controller.startSleepGuard() // 加载后的初始判定
    await new Promise((r) => setTimeout(r, 150))
    expect(b.calls).toEqual([])
    expect(controller.getSleepGuard()).toMatchObject({ active: false, count: 0 })
    // 对照：notBefore 在阈值内（1 小时后）的暂停任务计入，blocker 启动
    await board.updateTask(t.id, 'alpha-architect', { status: 'cancelled' })
    const t2 = await board.createTask({ title: '一小时后做', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await dispatchSettled(board, t2.id)
    await board.claimTask(t2.id, 'alpha-worker-1', 'task/y')
    await board.updateTask(t2.id, 'alpha-worker-1', { status: 'todo', note: '稍后', notBefore: new Date(Date.now() + 3_600_000).toISOString() })
    controller.startSleepGuard()
    await vi.waitFor(() => expect(b.calls).toEqual(['start:prevent-app-suspension']), { timeout: 10_000 })
  })

  it('系统休眠恢复：休眠 ≥ 1 分钟时间线记一条并触发巡检；不足 1 分钟忽略', async () => {
    await controller.openProject(1, 'alpha')
    await controller.noteSystemSleep(30_000)
    expect((await controller.listEvents(1)).some((e) => e.text.includes('系统曾休眠'))).toBe(false)
    await controller.noteSystemSleep(12 * 60_000)
    await vi.waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.text.includes('系统曾休眠约 12 分钟'))).toBe(true), { timeout: 10_000 })
  })
})

describe('会话 context 占用 (TK-54)', () => {
  it('刷新：存活会话得到占用与上限（[1m] 模型用扩展窗口），随对话增长更新，/compact 后下降；离线的会话没有', async () => {
    let tokens = 62_000
    controller.dispose()
    controller = makeController({ readContext: async () => ({ tokens, at: new Date().toISOString() }) })
    await controller.openProject(1, 'alpha')
    const ctx = await controller.resolveMcp('alpha', 'alpha-worker-1', 'tok-alpha-worker-1')
    await controller.refreshContext()
    const find = async (role: string) => (await controller.getSessions(1)).find((s) => s.role === role)
    expect(await find('worker-1')).toMatchObject({ contextTokens: 62_000, contextLimit: 1_000_000, contextLimitSource: 'official' })
    tokens = 150_000
    await controller.refreshContext()
    expect((await find('worker-1'))?.contextTokens).toBe(150_000)
    tokens = 12_000 // /compact 之后
    await controller.refreshContext()
    expect((await find('worker-1'))?.contextTokens).toBe(12_000)
    await ctx?.sessions.stop('worker-1')
    await controller.refreshContext()
    expect((await find('worker-1'))?.contextTokens).toBeUndefined()
  })

  it('真实模型（TK-89）：写入 actualModel；与配置不符时写一条事件（同一会话同一真实模型去重）', async () => {
    let model = 'claude-sonnet-5-5'
    controller.dispose()
    controller = makeController({ readContext: async () => ({ tokens: 1000, at: new Date().toISOString(), model }) })
    await controller.openProject(1, 'alpha')
    const mismatches = async (): Promise<string[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'session_env_mismatch' && e.text.includes('实际使用的模型')).map((e) => e.text)
    const find = async (role: string) => (await controller.getSessions(1)).find((s) => s.role === role)
    await controller.refreshContext()
    expect((await find('worker-1'))?.actualModel).toBe('claude-sonnet-5-5')
    // 配置为 haiku / opus 的会话（triage / architect 等）与真实的 sonnet 不符 → 报；同一真实模型再刷新不重复
    await vi.waitFor(async () => expect((await mismatches()).some((t) => t.includes('claude-sonnet-5-5'))).toBe(true), { timeout: 10_000 })
    await controller.refreshContext()
    await controller.refreshContext()
    const afterSonnet = await mismatches()
    expect(new Set(afterSonnet).size).toBe(afterSonnet.length)
    // 真实模型变了（第三方）：每个会话新写一条
    model = 'glm-5.3'
    await controller.refreshContext()
    await vi.waitFor(async () => expect((await mismatches()).filter((t) => t.includes('glm-5.3')).length).toBeGreaterThan(0), { timeout: 10_000 })
    const glm = (await mismatches()).filter((t) => t.includes('glm-5.3'))
    expect(new Set(glm).size).toBe(glm.length)
  })

  it('配置了会话上限：占用按它计算（左栏百分比），超过时不扩大窗口；占用明显回落时写一条自动压缩事件（TK-95）', async () => {
    let tokens = 380_000
    controller.dispose()
    controller = makeController({ readContext: async () => ({ tokens, at: new Date().toISOString() }) })
    await controller.openProject(1, 'alpha')
    await controller.updateSession(1, 'worker-1', { contextLimit: 400_000 })
    const find = async () => (await controller.getSessions(1)).find((s) => s.role === 'worker-1')
    await controller.refreshContext()
    expect(await find()).toMatchObject({ contextTokens: 380_000, contextLimit: 400_000, contextLimitSource: 'config', contextModelWindow: 1_000_000 })
    tokens = 450_000 // 超过上限：保持 400k，百分比 > 100%
    await controller.refreshContext()
    expect(await find()).toMatchObject({ contextTokens: 450_000, contextLimit: 400_000 })
    tokens = 60_000 // 下一轮开始时 Claude Code 自动压缩
    await controller.refreshContext()
    await vi.waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.kind === 'session_status' && e.text.includes('已自动压缩 alpha-worker-1 的上下文'))).toBe(true), { timeout: 10_000 })
    // 没有配置上限的会话不写事件
    expect((await controller.listEvents(1)).filter((e) => e.text.includes('已自动压缩')).every((e) => e.text.includes('alpha-worker-1'))).toBe(true)
  })

  it('读不到 transcript 时留空不报错；settings.contextWindow 覆盖上限', async () => {
    controller.dispose()
    controller = makeController({ readContext: async () => undefined })
    await controller.openProject(1, 'alpha')
    await expect(controller.refreshContext()).resolves.toBeUndefined()
    expect((await controller.getSessions(1)).every((s) => s.contextTokens === undefined)).toBe(true)

    controller.dispose()
    controller = makeController({ settings: { contextWindow: { models: { sonnet: 123_456 } } }, readContext: async () => ({ tokens: 50_000 }) })
    controller.windowClosed(1)
    await controller.openProject(1, 'alpha')
    await controller.refreshContext()
    expect((await controller.getSessions(1)).find((s) => s.role === 'worker-1')).toMatchObject({ contextTokens: 50_000, contextLimit: 123_456, contextLimitSource: 'override' })
  })

  it('关窗后在后台运行的项目照常读取（D-57）；关闭（停止）的项目不读取', async () => {
    let reads = 0
    controller.dispose()
    controller = makeController({ readContext: async () => (reads++, { tokens: 1 }) })
    await controller.openProject(1, 'alpha')
    controller.windowClosed(1)
    await controller.refreshContext()
    expect(reads).toBeGreaterThan(0)
    await controller.stopProjectAndClose(2, 'alpha')
    reads = 0
    await controller.refreshContext()
    expect(reads).toBe(0)
  })
})

describe('各角色 memory (TK-34)', () => {
  const writes = (role: string): string[] => ptyWrites.filter((w) => w.startsWith(`bg-alpha-${role}:`))
  const mcp = (role: string) => controller.resolveMcp('alpha', `alpha-${role}`, `tok-alpha-${role}`)

  it('界面读取与保存：成功后写 memory_updated 事件、重写提示词，并向该会话注入"请重新读取"', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    ptyData.get('bg-alpha-worker-1')?.('\x1b[?2004h') // 终端就绪（I1）后注入才写出
    const empty = await controller.getMemory(1, 'worker-1')
    expect(empty.content).toBe('')
    const r = await controller.saveMemory(1, 'worker-1', '- 提交信息用英文\n', empty.version)
    expect(r.ok).toBe(true)
    expect(await controller.getMemory(1, 'worker-1')).toMatchObject({ content: '- 提交信息用英文\n', updatedBy: 'user' })
    const events = await controller.listEvents(1)
    expect(events.find((e) => e.kind === 'memory_updated')).toMatchObject({ actor: 'user', ref: 'worker-1' })
    await waitFor(() => expect(writes('worker-1').some((w) => w.includes('[flagship-event] 用户更新了你的 memory，请 memory_get 重新读取并以新内容为准。'))).toBe(true))
    // 提示词文件已含新内容（重启后的会话读到）
    expect(await readFile(join(paths.projectDir('alpha'), 'prompts', 'worker-1.md'), 'utf8')).toContain('提交信息用英文')
  })

  it('并发修改不静默覆盖：agent 刚改过，用户的保存返回冲突与对方内容；不注入通知', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    ptyData.get('bg-alpha-worker-1')?.('\x1b[?2004h') // 终端就绪（I1）后注入才写出
    const base = await controller.getMemory(1, 'worker-1')
    const ctx = await mcp('worker-1')
    await ctx?.memory.append('worker-1', 'agent 记的', 'alpha-worker-1')
    const r = await controller.saveMemory(1, 'worker-1', '用户覆盖', base.version)
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.current.content).toContain('agent 记的')
    expect((await controller.getMemory(1, 'worker-1')).content).toContain('agent 记的') // 没被覆盖
    await new Promise((res) => setTimeout(res, 30))
    expect(writes('worker-1').some((w) => w.includes('用户更新了你的 memory'))).toBe(false)
  })

  it('agent 通过 MCP 修改 memory 后，提示词文件自动刷新（重启后行为保持）', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await mcp('worker-1')
    await ctx?.memory.append('worker-1', '界面文案用中文', 'alpha-worker-1')
    ctx?.onMemoryChanged?.('worker-1')
    await waitFor(async () => expect(await readFile(join(paths.projectDir('alpha'), 'prompts', 'worker-1.md'), 'utf8')).toContain('界面文案用中文'))
  })

  it('窗口未绑定项目 / 角色不属于当前项目时拒绝', async () => {
    await expect(controller.getMemory(1, 'worker-1')).rejects.toThrow('此窗口尚未打开项目')
    await controller.openProject(1, 'alpha')
    await expect(controller.getMemory(1, 'ghost')).rejects.toThrow('不属于当前项目')
    await expect(controller.saveMemory(1, 'ghost', 'x', 'v')).rejects.toThrow('不属于当前项目')
  })

  it('infra 会话（triage / reviewer / task-manager）同样有 memory', async () => {
    await controller.openProject(1, 'alpha')
    for (const role of ['triage', 'reviewer', 'task-manager']) {
      const m = await controller.getMemory(1, role)
      expect((await controller.saveMemory(1, role, `- ${role} 的规则\n`, m.version)).ok).toBe(true)
    }
  })

  it('超过 16KB 的内容保存时报错（不写入）', async () => {
    await controller.openProject(1, 'alpha')
    const m = await controller.getMemory(1, 'worker-1')
    await expect(controller.saveMemory(1, 'worker-1', 'x'.repeat(16 * 1024 + 1), m.version)).rejects.toThrow('超过 16KB')
    expect((await controller.getMemory(1, 'worker-1')).content).toBe('')
  })
})

describe('task-manager 例行走查 (TK-33)', () => {
  const MIN = 60_000
  const reviewWrites = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-task-manager:'))
  const reviews = async (): Promise<string[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'task_review').map((e) => e.text)
  const board = async () => (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect'))?.board

  async function open(c: AppController = controller): Promise<void> {
    await c.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-task-manager')
    ptyData.get('bg-alpha-task-manager')?.('\x1b[?2004h') // 终端就绪（I1）后注入才写出
    await c.checkTaskReviews(Date.now()) // 第一次：开始计时，不触发
  }

  it('间隔到了、期间看板有变化且存在未完成任务：向 task-manager 注入走查事件并记 task_review 事件', async () => {
    await open()
    await (await board())?.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await controller.checkTaskReviews(Date.now() + 10 * MIN) // 没到 30 分钟
    expect(reviewWrites()).toEqual([])
    await controller.checkTaskReviews(Date.now() + 31 * MIN)
    await waitFor(() => expect(reviewWrites()).toHaveLength(1))
    expect(reviewWrites()[0]).toContain('[flagship-event] 例行走查：请检查未完成任务是否存在冲突（上次走查后看板有 1 处变化）')
    const r = await reviews()
    expect(r).toHaveLength(1)
    expect(r[0]).toContain('alpha-task-manager')
    expect(r[0]).toContain('1 个未完成任务')
  })

  it('没有新的任务变化：下一个间隔不再发；有新变化才再发', async () => {
    await open()
    await (await board())?.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await controller.checkTaskReviews(Date.now() + 31 * MIN)
    await waitFor(() => expect(reviewWrites()).toHaveLength(1))
    await controller.checkTaskReviews(Date.now() + 70 * MIN) // 走查事件本身不算看板变化
    expect(reviewWrites()).toHaveLength(1)
    await (await board())?.createTask({ title: 'B', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await controller.checkTaskReviews(Date.now() + 90 * MIN)
    await waitFor(() => expect(reviewWrites()).toHaveLength(2))
  })

  it('重启后的第一次走查不带上次走查时间；之后的走查带上一次发出走查的时间', async () => {
    await open()
    await (await board())?.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    const t1 = Date.now() + 31 * MIN
    await controller.checkTaskReviews(t1)
    await waitFor(() => expect(reviewWrites()).toHaveLength(1))
    expect(reviewWrites()[0]).not.toContain('上次走查时间')
    await (await board())?.createTask({ title: 'B', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await controller.checkTaskReviews(t1 + 31 * MIN)
    await waitFor(() => expect(reviewWrites()).toHaveLength(2))
    expect(reviewWrites()[1]).toContain(`上次走查时间 ${new Date(t1).toISOString()}，之后看板有 1 处变化`)
  })

  it('没有未完成任务：不发', async () => {
    await open()
    const b = await board()
    const t = await b?.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await b?.updateTask(t?.id ?? '', 'x', { status: 'cancelled' })
    await controller.checkTaskReviews(Date.now() + 31 * MIN)
    expect(reviewWrites()).toEqual([])
    expect(await reviews()).toEqual([])
  })

  it('taskReviewIntervalMin=0 关闭；自定义间隔生效', async () => {
    controller.dispose()
    controller = makeController({ settings: { taskReviewIntervalMin: 0 } })
    await open()
    await (await board())?.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await controller.checkTaskReviews(Date.now() + 600 * MIN)
    expect(reviewWrites()).toEqual([])

    controller.dispose()
    ptyWrites = []
    ptyData = new Map()
    controller = makeController({ settings: { taskReviewIntervalMin: 5 } })
    controller.windowClosed(1)
    await open()
    await (await board())?.createTask({ title: 'B', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await controller.checkTaskReviews(Date.now() + 6 * MIN)
    await waitFor(() => expect(reviewWrites()).toHaveLength(1))
  })

  it('项目没有 task-manager 会话时不触发；关闭（停止）的项目不触发', async () => {
    await open()
    await (await board())?.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await controller.stopProjectAndClose(1, 'alpha')
    await controller.checkTaskReviews(Date.now() + 31 * MIN)
    expect(reviewWrites()).toEqual([])
  })

  it('settings.taskReviewIntervalMin 校验：非负整数', async () => {
    const { loadSettings } = await import('../../src/main/appController')
    const dir = join(tmp, 'settings')
    await mkdir(dir, { recursive: true })
    const load = async (json: string): Promise<ReturnType<typeof loadSettings>> => {
      await writeFile(join(dir, 'settings.json'), json)
      return loadSettings(dir)
    }
    expect((await load('{}')).taskReviewIntervalMin).toBeUndefined()
    expect((await load('{"taskReviewIntervalMin":0}')).taskReviewIntervalMin).toBe(0)
    expect((await load('{"taskReviewIntervalMin":45}')).taskReviewIntervalMin).toBe(45)
    await expect(load('{"taskReviewIntervalMin":-1}')).rejects.toThrow('taskReviewIntervalMin')
    await expect(load('{"taskReviewIntervalMin":1.5}')).rejects.toThrow('taskReviewIntervalMin')
    await expect(load('{"taskReviewIntervalMin":"30"}')).rejects.toThrow('taskReviewIntervalMin')
  })
})

describe('用户输入丢失检测与重发 (TK-31)', () => {
  const MIN = 60_000
  const triageWrites = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-triage:'))
  // 未转发输入的告警（本机看板 TK-27）：首次 error，重复经 issueKey 合并为 notice——两种都算"告警出现"
  const alerts = async (): Promise<{ seq: number; inputSeq?: number }[]> =>
    (await controller.listEvents(1)).filter((e) => (e.kind === 'error' || e.kind === 'notice') && e.inputSeq !== undefined)

  async function openWithInput(text = '@architect 回顾最初的需求'): Promise<number> {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    // attach 进入 bracketed paste 后 triage 才就绪（I1），之后注入的输入才会写入
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
    await controller.sendUserInput(1, text)
    return (await controller.listEvents(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
  }

  it('2 分钟内没有 routed：写一条带 inputSeq 的 error 事件（只告警一次）', async () => {
    const seq = await openWithInput()
    await controller.checkUndelivered(Date.now() + MIN) // 未到 2 分钟
    expect(await alerts()).toEqual([])
    await controller.checkUndelivered(Date.now() + 3 * MIN)
    await controller.checkUndelivered(Date.now() + 4 * MIN)
    const a = await alerts()
    expect(a).toHaveLength(1)
    expect(a[0].inputSeq).toBe(seq)
    expect((await controller.listEvents(1)).find((e) => e.inputSeq === seq && e.kind === 'error')?.text).toContain(`#${seq}`)
  })

  it('已有 routed（inputSeq 关联）的输入不告警', async () => {
    const seq = await openWithInput()
    const ctx = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    await ctx?.events.append({ actor: 'alpha-triage', kind: 'routed', inputSeq: seq, text: '→ alpha-architect: x' })
    await controller.checkUndelivered(Date.now() + 10 * MIN)
    expect(await alerts()).toEqual([])
  })

  it('重新发送：沿用原编号再次注入 triage，写 input_resent 事件；重发后仍无转发则再次告警', async () => {
    const seq = await openWithInput()
    await controller.checkUndelivered(Date.now() + 3 * MIN)
    await waitFor(() => expect(triageWrites().length).toBe(1))
    await controller.resendInput(1, seq)
    await waitFor(() => expect(triageWrites().length).toBe(2))
    expect(triageWrites()[1]).toContain(`[input #${seq}] [to: alpha-architect]`) // @ 指名同样保留
    expect((await controller.listEvents(1)).some((e) => e.kind === 'input_resent' && e.inputSeq === seq)).toBe(true)
    await controller.checkUndelivered(Date.now() + MIN) // 重发后重新计时：还没到 2 分钟
    expect(await alerts()).toHaveLength(1)
    await controller.checkUndelivered(Date.now() + 3 * MIN)
    expect(await alerts()).toHaveLength(2)
  })

  it('防重：已有转发记录的输入不允许重发；找不到输入时报错', async () => {
    const seq = await openWithInput()
    const ctx = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    await ctx?.events.append({ actor: 'alpha-triage', kind: 'routed', inputSeq: seq, text: '→ alpha-architect: x' })
    await expect(controller.resendInput(1, seq)).rejects.toThrow('已被转发')
    await expect(controller.resendInput(1, 9999)).rejects.toThrow('找不到用户输入')
    await expect(controller.resendInput(2, seq)).rejects.toThrow('此窗口尚未打开项目')
    expect(triageWrites()).toHaveLength(1)
  })

  it('关闭（停止）的项目不检查', async () => {
    const seq = await openWithInput()
    await controller.stopProjectAndClose(1, 'alpha')
    await controller.checkUndelivered(Date.now() + 10 * MIN)
    const ctx = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    expect((await ctx?.events.list())?.some((e) => e.inputSeq === seq && e.kind === 'error')).toBe(false)
  })
})

describe('用户输入注入 triage (TK-22)', () => {
  it('注入时带上 user_input 事件的 seq：[input #n]，route_note 可据此关联', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    // attach 进入 bracketed paste 后 triage 才就绪（I1），之后注入的输入才会写入
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
    await controller.sendUserInput(1, '把 TK-1 提为 P0')
    const events = await controller.listEvents(1)
    const input = events.find((e) => e.kind === 'user_input')
    expect(input).toBeDefined()
    await waitFor(() => expect(ptyWrites.some((w) => w.startsWith('bg-alpha-triage:'))).toBe(true))
    const write = ptyWrites.find((w) => w.includes('把 TK-1 提为 P0')) ?? ''
    expect(write).toContain(`[input #${input?.seq}]\n把 TK-1 提为 P0`)
    expect(input?.mentions).toBeUndefined()
  })

  it('@ 指名：user_input 记录 mentions，注入带 [to: ...]，不存在的角色忽略', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    // attach 进入 bracketed paste 后 triage 才就绪（I1），之后注入的输入才会写入
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
    await controller.sendUserInput(1, '@reviewer @nobody 看一下 a@reviewer.com')
    const input = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')
    expect(input?.mentions).toEqual(['alpha-reviewer'])
    await waitFor(() => expect(ptyWrites.some((w) => w.includes('看一下'))).toBe(true))
    expect(ptyWrites.find((w) => w.includes('看一下')) ?? '').toContain(`[input #${input?.seq}] [to: alpha-reviewer]\n`)
  })
})

describe('@ 讨论 / 任务 / 阶段后发送 (TK-230)', () => {
  async function ready(): Promise<NonNullable<Awaited<ReturnType<typeof controller.resolveMcp>>>> {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
    const ctx = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    if (!ctx) throw new Error('no ctx')
    return ctx
  }

  it('讨论：以用户身份回复（needs-user → answered），时间线记一条带 targetRef 的 user_input，不经 triage 分诊', async () => {
    const ctx = await ready()
    const d = await ctx.board.createDiscussion({ title: '问题', body: 'b', needsUser: true, createdBy: 'alpha-architect' })
    await controller.sendToObject(1, 'discussion', d.id, '我的回答')
    const after = await ctx.board.getDiscussion(d.id)
    expect(after.status).toBe('answered')
    expect(after.body).toContain('我的回答')
    const input = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')
    expect(input).toMatchObject({ targetRef: d.id, text: '我的回答' })
    expect(input?.mentions).toBeUndefined()
    expect(ptyWrites.some((w) => w.includes('[input #'))).toBe(false)
  })

  it('任务：留言交给负责人；留言已关闭（已取消）的任务被拒绝', async () => {
    const ctx = await ready()
    const t = await ctx.board.createTask({ title: '做按钮', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await controller.sendToObject(1, 'task', t.id, '颜色换成蓝色')
    const got = await ctx.board.getTask(t.id)
    expect(got.comments?.some((c) => c.author === 'user' && c.body.includes('颜色换成蓝色'))).toBe(true)
    await ctx.board.updateTask(t.id, 'alpha-architect', { status: 'cancelled' })
    await expect(controller.sendToObject(1, 'task', t.id, '再改一下')).rejects.toThrow('留言已关闭')
  })

  it('阶段：消息交 architect，首行 [关于阶段 P-n]；编号类型不符报错', async () => {
    const ctx = await ready()
    const p = await ctx.board.createPhase({ title: '稳定期', goal: 'g', actor: 'alpha-architect' })
    await controller.sendToObject(1, 'phase', p.id, '把目标改成稳定性优先')
    const input = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')
    expect(input).toMatchObject({ targetRef: p.id, mentions: ['alpha-architect'] })
    await waitFor(() => expect(ptyWrites.some((w) => w.includes('把目标改成稳定性优先'))).toBe(true))
    expect(ptyWrites.find((w) => w.includes('把目标改成稳定性优先')) ?? '').toContain(`[input #${input?.seq}] [to: alpha-architect]\n[关于阶段 ${p.id}]\n把目标改成稳定性优先`)
    await expect(controller.sendToObject(1, 'task', p.id, 'x')).rejects.toThrow('不符')
  })

  it('Roadmap 面板输入框（TK-233）：选了阶段首行 [关于阶段 P-n]，没选首行 [关于 Roadmap]，角标 targetRef 分别为 P-n / Roadmap', async () => {
    const ctx = await ready()
    const p = await ctx.board.createPhase({ title: '稳定期', goal: 'g', actor: 'alpha-architect' })
    await controller.sendToRoadmap(1, p.id, '给这个阶段加一个验证条件')
    await controller.sendToRoadmap(1, undefined, 'P-2 和 P-3 合并')
    const inputs = (await controller.listEvents(1)).filter((e) => e.kind === 'user_input')
    expect(inputs.map((e) => e.targetRef)).toEqual([p.id, 'Roadmap'])
    expect(inputs[1]).toMatchObject({ mentions: ['alpha-architect'] })
    await waitFor(() => expect(ptyWrites.some((w) => w.includes('P-2 和 P-3 合并'))).toBe(true))
    expect(ptyWrites.find((w) => w.includes('P-2 和 P-3 合并')) ?? '').toContain(`[input #${inputs[1].seq}] [to: alpha-architect]\n[关于 Roadmap]\nP-2 和 P-3 合并`)
    expect(ptyWrites.find((w) => w.includes('加一个验证条件')) ?? '').toContain(`[关于阶段 ${p.id}]\n给这个阶段加一个验证条件`)
    await expect(controller.sendToRoadmap(1, 'P-99', 'x')).rejects.toThrow()
  })
})

describe('推送路由', () => {
  it('事件与看板变化只发给绑定该项目的窗口', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    sent = []
    const alpha = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    await alpha?.board.createDiscussion({ title: 'T', body: 'body', needsUser: false, createdBy: 'flagship' })
    expect(sentTo(1, IPC_PUSH.event).length).toBeGreaterThan(0)
    expect(sentTo(1, IPC_PUSH.boardChanged).length).toBeGreaterThan(0)
    expect(sent.filter((s) => s.windowId === 2)).toEqual([])
  })

  it('终端输出按会话所属项目路由', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    // 只有被看的会话才挂载（TK-116）
    await controller.setTerminalViewed(1, 'alpha-triage')
    await controller.setTerminalViewed(2, 'beta-triage')
    await vi.waitFor(() => expect(ptyData.size).toBe(2))
    sent = []
    ptyData.get('bg-beta-triage')?.('hello')
    expect(sentTo(2, IPC_PUSH.ptyData).map((s) => s.args)).toEqual([['beta-triage', 'hello']])
    expect(sentTo(1, IPC_PUSH.ptyData)).toHaveLength(0)
  })

  it('appError 广播给全部窗口', () => {
    controller.reportAppError('boom')
    expect(broadcasts).toEqual([{ channel: IPC_PUSH.appError, args: ['boom'] }])
  })
})

describe('resolveMcp 不依赖窗口', () => {
  it('从未在窗口打开过的项目也能解析（按需构建上下文）', async () => {
    const ctx = await controller.resolveMcp('beta', 'beta-architect', 'tok-beta-architect')
    expect(ctx?.project.slug).toBe('beta')
    expect(ctx?.session).toBe('beta-architect')
  })

  it('令牌错误、会话不属于项目、项目不存在、slug 非法都返回 undefined', async () => {
    await expect(controller.resolveMcp('beta', 'beta-architect', 'wrong')).resolves.toBeUndefined()
    await expect(controller.resolveMcp('beta', 'alpha-triage', 'tok-alpha-triage')).resolves.toBeUndefined()
    await expect(controller.resolveMcp('nope', 'nope-triage', 'x')).resolves.toBeUndefined()
    await expect(controller.resolveMcp('../etc', 'x', 'x')).resolves.toBeUndefined()
  })

  it('关闭窗口后该项目的 MCP 仍可用，重新打开后状态正常', async () => {
    await controller.openProject(1, 'alpha')
    controller.windowClosed(1)
    const ctx = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    expect(ctx).toBeDefined()
    await ctx?.board.createDiscussion({ title: 'T', body: 'body', needsUser: false, createdBy: 'flagship' })

    sent = []
    await controller.openProject(3, 'alpha')
    expect((await controller.getCurrentProject(3))?.slug).toBe('alpha')
    expect((await controller.listDiscussions(3)).map((d) => d.title)).toContain('T')
    // 同一个上下文：重新打开后事件继续推送给新窗口，MCP 拿到的仍是同一份看板
    const again = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    expect(again?.board).toBe(ctx?.board)
    await again?.events.append({ actor: 'x', kind: 'user_input', text: 'hi' })
    expect(sentTo(3, IPC_PUSH.event)).toHaveLength(1)
  })
})

describe('讨论"已回答"状态 (TK-71)', () => {
  it('用户在等待回答的讨论里回复 → 已回答（不发通知）；显式状态优先；agent 回复不触发', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    const d = await ctx?.board.createDiscussion({ title: '问用户', body: 'b', needsUser: true, createdBy: 'alpha-architect' })
    const id = d?.id ?? ''
    await waitFor(() => expect(notifications).toHaveLength(1))
    await ctx?.board.replyDiscussion(id, 'alpha-architect', '追问')
    expect((await controller.listDiscussions(1)).find((x) => x.id === id)?.status).toBe('needs-user')
    await controller.replyDiscussion(1, id, '我的回答')
    expect((await controller.listDiscussions(1)).find((x) => x.id === id)?.status).toBe('answered')
    expect(notifications).toHaveLength(1)
    await ctx?.board.replyDiscussion(id, 'alpha-architect', '再问', 'needs-user')
    await controller.replyDiscussion(1, id, '定了', 'settled')
    expect((await controller.listDiscussions(1)).find((x) => x.id === id)?.status).toBe('settled')
  })
})

describe('系统通知 (D4)', () => {
  const mcpCtx = (): ReturnType<typeof controller.resolveMcp> => controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')

  it('讨论变为 needs-user、合并被驳回、会话失败各触发一次通知', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await mcpCtx()
    const d = await ctx?.board.createDiscussion({ title: '问用户', body: 'b', needsUser: false, createdBy: 'alpha-architect' })
    await ctx?.board.setDiscussionStatus(d?.id ?? '', 'alpha-architect', 'needs-user')
    await waitFor(() => expect(notifications).toHaveLength(1))
    expect(notifications[0].title).toContain(d?.id ?? '')

    await ctx?.events.append({ actor: 'alpha-reviewer', kind: 'merge_result', ref: 'TK-3', text: '合并 TK-3 被驳回，冲突文件：a.ts' })
    expect(notifications).toHaveLength(2)

    await ctx?.events.append({ actor: 'flagship', kind: 'session_status', ref: 'alpha-worker-1', text: '会话 alpha-worker-1 状态：busy → failed' })
    expect(notifications).toHaveLength(3)
    // 同一会话紧随其后的启动失败错误被去重
    await ctx?.events.append({ actor: 'flagship', kind: 'error', ref: 'alpha-worker-1', text: '会话 alpha-worker-1 启动失败：x' })
    expect(notifications).toHaveLength(3)
  })

  it('创建时即 needs-user 的讨论也通知；用户自己的操作不通知', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await mcpCtx()
    await ctx?.board.createDiscussion({ title: '直接问用户', body: 'b', needsUser: true, createdBy: 'alpha-architect' })
    await waitFor(() => expect(notifications).toHaveLength(1))
    await controller.setDiscussionStatus(1, 'D-1', 'needs-user')
    await new Promise((r) => setTimeout(r, 30))
    expect(notifications).toHaveLength(1)
  })

  it('窗口在前台显示该项目时不发；没有窗口时仍发', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await mcpCtx()
    focusedWindows.add(1)
    await ctx?.events.append({ actor: 'r', kind: 'merge_result', ref: 'TK-1', text: '合并 TK-1 被驳回，冲突文件：无' })
    expect(notifications).toHaveLength(0)
    focusedWindows.clear()
    controller.windowClosed(1)
    await ctx?.events.append({ actor: 'r', kind: 'merge_result', ref: 'TK-2', text: '合并 TK-2 被驳回，冲突文件：无' })
    expect(notifications).toHaveLength(1)
  })

  it('点击通知：聚焦已打开的项目窗口并推送 openDetail', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    const ctx = await mcpCtx()
    await ctx?.events.append({ actor: 'r', kind: 'merge_result', ref: 'TK-1', text: '合并 TK-1 被驳回，冲突文件：无' })
    notifications[0].onClick()
    await waitFor(() => expect(sentTo(1, IPC_PUSH.openDetail).map((x) => x.args[0])).toEqual(['TK-1']))
    expect(focused).toEqual([1])
    expect(sentTo(2, IPC_PUSH.openDetail)).toHaveLength(0)
  })

  it('点击通知：项目没有窗口时新建窗口打开项目，详情引用暂存供 renderer 取走', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await mcpCtx()
    controller.windowClosed(1)
    await ctx?.events.append({ actor: 'r', kind: 'merge_result', ref: 'TK-5', text: '合并 TK-5 被驳回，冲突文件：无' })
    notifications[0].onClick()
    await waitFor(async () => expect((await controller.getCurrentProject(10))?.slug).toBe('alpha'))
    expect(await controller.getPendingDetail(10)).toBe('TK-5')
    expect(await controller.getPendingDetail(10)).toBeNull()
  })
})

describe('新版本提示与自动更新 (A1)', () => {
  const HEAD = 'b'.repeat(40)
  const git = (args: string[]): Promise<string> => Promise.resolve(args[0] === 'rev-parse' ? HEAD : '4')
  const COUNTDOWN = 400 // 倒计时由手动时钟推进（TK-79），不依赖真实耗时
  let clock = manualClock()
  /** 等倒计时定时器已安排，再把时钟推过倒计时：到点复查并重启。 */
  const fireCountdown = async (): Promise<void> => {
    await waitFor(() => expect(clock.pending()).toBeGreaterThan(0))
    clock.advance(COUNTDOWN + 100)
  }
  const make = (enabled: boolean, settings: { autoUpdate?: boolean } = { autoUpdate: false }, update: Record<string, unknown> = {}): AppController => {
    clock = manualClock()
    return makeController({
      settings: { selfProject: 'alpha', ...settings },
      restartCountdownMs: COUNTDOWN,
      restartClock: clock,
      // 更新脚本从主工作目录读（本机看板 TK-48）：假 git 不会给出 worktree 列表，直接指定脚本目录
      update: { enabled, build: 'a'.repeat(40), git: (_cwd, args) => git(args), scriptDir: () => Promise.resolve('/repo'), ...update }
    })
  }
  const gateKinds = (): string[] => broadcasts.filter((b) => b.channel === IPC_PUSH.restartGate).map((b) => (b.args[0] as { gate: { kind: string } }).gate.kind)
  const fakeInstall = (code: number): SpawnFn => () => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', code))
    return child as never
  }

  it('autoUpdate=false：只有 app 自身项目的窗口收到 available 状态，其他项目窗口为 idle', async () => {
    controller.dispose()
    controller = make(true)
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    const available = { phase: 'available', behind: 4, branch: 'main', head: HEAD }
    await waitFor(async () => expect(await controller.getUpdateStatus(1)).toEqual(available))
    expect(await controller.getUpdateStatus(2)).toEqual({ phase: 'idle' })
    expect(sentTo(1, IPC_PUSH.updateStatus).at(-1)?.args[0]).toEqual(available)
    expect(sentTo(2, IPC_PUSH.updateStatus)).toHaveLength(0)
    await expect(controller.installUpdate(2)).rejects.toThrow('不是 app 自身项目')
  })

  it('app 自身项目出现 merge_result 事件时立即重新检查', async () => {
    controller.dispose()
    let head = 'a'.repeat(40)
    controller = makeController({
      settings: { selfProject: 'alpha', autoUpdate: false },
      update: { enabled: true, build: 'a'.repeat(40), git: (_c, args) => Promise.resolve(args[0] === 'rev-parse' ? head : '1') }
    })
    await controller.openProject(1, 'alpha')
    await waitFor(() => expect(sentTo(1, IPC_PUSH.updateStatus).length).toBeGreaterThan(0))
    expect(await controller.getUpdateStatus(1)).toEqual({ phase: 'idle' })
    head = 'b'.repeat(40)
    const ctx = await controller.resolveMcp('alpha', 'alpha-reviewer', 'tok-alpha-reviewer')
    await ctx?.events.append({ actor: 'alpha-reviewer', kind: 'merge_result', text: '已合并' })
    await waitFor(async () => expect(await controller.getUpdateStatus(1)).toMatchObject({ phase: 'available', behind: 1 }))
  })

  it('dev 模式（enabled=false）没有更新状态', async () => {
    controller.dispose()
    controller = make(false)
    await controller.openProject(1, 'alpha')
    expect(await controller.getUpdateStatus(1)).toEqual({ phase: 'idle' })
  })

  it('autoUpdate（默认）：自动构建安装并推送状态；有窗口输入未提交时等待，全部提交完才重启', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(0) })
    // 窗口 2（另一个项目）里有未提交的输入：任一窗口占用都会让自动重启等待
    await controller.reportRestartBlocked(2, true)
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await waitFor(async () => expect((await controller.getUpdateStatus(1)).phase).toBe('installed'))
    const phases = sentTo(1, IPC_PUSH.updateStatus).map((x) => (x.args[0] as { phase: string }).phase)
    expect(phases).toEqual(expect.arrayContaining(['building', 'installed']))
    expect(await controller.getUpdateStatus(1)).toMatchObject({ phase: 'installed', autoRestart: true })
    await new Promise((r) => setTimeout(r, 50))
    expect(relaunches).toBe(0)
    expect(gateKinds()).toEqual(['blocked'])
    // 窗口 2 提交完 → 开始倒计时（不立即重启），倒计时结束且仍无阻塞才重启
    await controller.reportRestartBlocked(2, false)
    expect(gateKinds()).toEqual(['blocked', 'countdown'])
    expect(relaunches).toBe(0)
    await fireCountdown()
    await waitFor(() => expect(relaunches).toBe(1))
    expect(gateKinds()).toEqual(['blocked', 'countdown', 'restart'])
  })

  it('没有阻塞时也先倒计时再重启（每次重启前都倒计时）', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(0) })
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect((await controller.getUpdateStatus(1)).phase).toBe('installed'))
    await waitFor(() => expect(gateKinds()).toContain('countdown'))
    expect(relaunches).toBe(0)
    await fireCountdown()
    await waitFor(() => expect(relaunches).toBe(1))
    expect(gateKinds()).toEqual(['countdown', 'restart'])
    const view = broadcasts.find((b) => b.channel === IPC_PUSH.restartGate)?.args[0] as { gate: { endsAt: number }; head?: string }
    expect(view.gate.endsAt).toBeGreaterThan(Date.now() - 5000)
    expect(view.head).toBeTruthy()
  })

  it('倒计时中再出现输入：回到 blocked，倒计时取消（不会重启）；清空后重新倒计时再重启', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(0) })
    await controller.reportRestartBlocked(1, true) // 先有输入：安装完成后进入 blocked
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect((await controller.getUpdateStatus(1)).phase).toBe('installed'))
    expect(gateKinds()).toEqual(['blocked'])
    await controller.reportRestartBlocked(1, false)
    expect(gateKinds()).toEqual(['blocked', 'countdown'])
    await controller.reportRestartBlocked(1, true) // 倒计时中又输入
    expect(gateKinds()).toEqual(['blocked', 'countdown', 'blocked'])
    clock.advance(COUNTDOWN + 100)
    expect(relaunches).toBe(0) // 原倒计时的定时器已取消
    await controller.reportRestartBlocked(1, false)
    await fireCountdown()
    await waitFor(() => expect(relaunches).toBe(1))
  })

  it('倒计时中取消（TK-444）：闸门回到 idle、不再重启，更新状态变为待手动重启；手动立即重启仍可用；写入时间线', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(0) })
    await controller.openProject(1, 'alpha')
    await waitFor(() => expect(gateKinds()).toContain('countdown'))
    await controller.cancelAutoRestart()
    expect(gateKinds().at(-1)).toBe('idle') // 所有窗口收到的闸门视图：提示框关闭
    expect((await controller.getRestartGate()).gate.kind).toBe('idle')
    expect(await controller.getUpdateStatus(1)).toMatchObject({ phase: 'installed', head: HEAD })
    expect(await controller.getUpdateStatus(1)).not.toHaveProperty('autoRestart')
    clock.advance(COUNTDOWN * 10)
    await new Promise((r) => setTimeout(r, 50))
    expect(relaunches).toBe(0) // 倒计时定时器已取消，之后也不会重新倒计时
    await controller.reportRestartBlocked(1, true)
    await controller.reportRestartBlocked(1, false)
    expect(gateKinds().at(-1)).toBe('idle')
    expect(relaunches).toBe(0)
    const ctx = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    expect((await ctx?.events.list())?.some((e) => e.text.includes('用户取消了本次自动重启'))).toBe(true)
    await controller.relaunchApp() // 手动立即重启照旧
    expect(relaunches).toBe(1)
  })

  it('getRestartGate：新开的窗口拉取当前闸门状态与新版本提交', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(0) })
    await controller.reportRestartBlocked(1, true)
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect((await controller.getRestartGate()).gate.kind).toBe('blocked'))
    expect((await controller.getRestartGate()).head).toBeTruthy()
  })

  it('占用中的窗口被关闭也算"干净"：关闭后开始倒计时，倒计时结束重启', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(0) })
    await controller.reportRestartBlocked(2, true)
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await waitFor(async () => expect((await controller.getUpdateStatus(1)).phase).toBe('installed'))
    expect(relaunches).toBe(0)
    controller.windowClosed(2)
    expect(gateKinds().at(-1)).toBe('countdown') // 关闭占用窗口后阻塞解除：开始倒计时
    await fireCountdown()
    await waitFor(() => expect(relaunches).toBe(1))
  })

  it('自动构建失败：发系统通知（notifications=false 时不发），状态为 failed', async () => {
    controller.dispose()
    controller = make(true, {}, { spawn: fakeInstall(1) })
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect((await controller.getUpdateStatus(1)).phase).toBe('failed'))
    expect(notifications.map((n) => n.title)).toEqual(['新版本构建失败'])

    controller.dispose()
    notifications = []
    controller = makeController({
      settings: { selfProject: 'alpha', notifications: false },
      update: { enabled: true, build: 'a'.repeat(40), git: (_c, args) => git(args), spawn: fakeInstall(1) }
    })
    await controller.openProject(3, 'alpha')
    await waitFor(async () => expect((await controller.getUpdateStatus(3)).phase).toBe('failed'))
    expect(notifications).toEqual([])
  })
})

describe('一键发布 (D-2)', () => {
  const git = (_cwd: string, args: string[]): Promise<string> => Promise.resolve(args[0] === 'rev-list' ? '3' : args[0] === 'show' ? '{"version":"0.3.0"}' : '')
  const fakeScript = (code: number): SpawnFn => () => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', code))
    return child as never
  }
  const make = (code = 0): AppController =>
    makeController({ settings: { selfProject: 'alpha' }, update: { enabled: false, git }, release: { spawn: fakeScript(code) } })

  it('只有 app 自身项目的窗口收到 available 状态；其他窗口 idle 且不能发布', async () => {
    controller.dispose()
    controller = make()
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await waitFor(async () => expect(await controller.getReleaseStatus(1)).toMatchObject({ phase: 'available', ahead: 3, releaseBranch: 'main' }))
    expect(await controller.getReleaseStatus(2)).toEqual({ phase: 'idle' })
    expect(sentTo(2, IPC_PUSH.releaseStatus)).toHaveLength(0)
    await expect(controller.startRelease(2, 'patch')).rejects.toThrow('不是 app 自身项目')
  })

  it('发布成功：写 release 事件（含版本号），状态 done', async () => {
    controller.dispose()
    controller = make()
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect((await controller.getReleaseStatus(1)).phase).toBe('available'))
    await controller.startRelease(1, 'minor')
    expect(await controller.getReleaseStatus(1)).toMatchObject({ phase: 'done', version: '0.3.0' })
    await waitFor(async () => {
      const rel = (await controller.listEvents(1)).find((e) => e.kind === 'release')
      expect(rel?.text).toContain('已发布 v0.3.0（minor，合入 3 个提交）')
    })
    expect(sentTo(1, IPC_PUSH.releaseStatus).map((x) => (x.args[0] as { phase: string }).phase)).toEqual(
      expect.arrayContaining(['available', 'releasing', 'done'])
    )
    expect(await controller.listUnreleased(1)).toEqual([])
  })

  it('发布失败：状态 failed，不写 release 事件', async () => {
    controller.dispose()
    controller = make(1)
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect((await controller.getReleaseStatus(1)).phase).toBe('available'))
    await controller.startRelease(1, 'patch')
    expect(await controller.getReleaseStatus(1)).toMatchObject({ phase: 'failed', error: '发布脚本退出码 1' })
    expect((await controller.listEvents(1)).some((e) => e.kind === 'release')).toBe(false)
  })
})

describe('release branch 项目配置（TK-66）', () => {
  const git = (_cwd: string, args: string[]): Promise<string> => Promise.resolve(args[0] === 'rev-list' ? '3' : '')
  const make = (settings: Record<string, unknown>): AppController =>
    makeController({ settings: { selfProject: 'alpha', ...settings }, update: { enabled: false, git } })
  const rb = async (slug: string): Promise<string | undefined> => (await new ProjectStore(paths).get(slug))?.releaseBranch
  const rb2 = async (slug: string): Promise<unknown> => (await new ProjectStore(paths).get(slug))?.icon

  it('迁移：app 自身项目没有 releaseBranch 而全局设置有时写入项目配置一次；其他项目不动', async () => {
    controller.dispose()
    controller = make({ releaseBranch: 'rel' })
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    expect(await rb('alpha')).toBe('rel')
    expect(await rb('beta')).toBeUndefined()
  })

  it('迁移后以项目配置为准：项目已有值不被全局设置覆盖；全局没有则不写入', async () => {
    controller.dispose()
    controller = make({ releaseBranch: 'rel' })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { releaseBranch: 'mine' })
    controller.dispose()
    controller = make({ releaseBranch: 'rel' })
    await controller.openProject(1, 'alpha')
    expect(await rb('alpha')).toBe('mine')
    await controller.updateProjectSettings(1, { releaseBranch: null })
    controller.dispose()
    controller = make({})
    await controller.openProject(1, 'alpha')
    expect(await rb('alpha')).toBeUndefined()
  })

  it('发布状态：项目未设置时回退全局设置', async () => {
    controller.dispose()
    controller = make({ releaseBranch: 'global' })
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect(await controller.getReleaseStatus(1)).toMatchObject({ phase: 'available', releaseBranch: 'global' }))
  })

  it('项目配置的 releaseBranch 优先于全局设置（迁移后再改项目值）', async () => {
    controller.dispose()
    controller = make({ releaseBranch: 'global' })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { releaseBranch: 'proj' })
    controller.dispose()
    controller = make({ releaseBranch: 'global' })
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect(await controller.getReleaseStatus(1)).toMatchObject({ phase: 'available', releaseBranch: 'proj' }))
  })

  it('updateProjectSettings：设置、清空 releaseBranch', async () => {
    await controller.openProject(1, 'beta')
    expect((await controller.updateProjectSettings(1, { releaseBranch: 'main' })).releaseBranch).toBe('main')
    expect(await rb('beta')).toBe('main')
    expect((await controller.updateProjectSettings(1, { releaseBranch: null })).releaseBranch).toBeUndefined()
    expect(await rb('beta')).toBeUndefined()
  })

  it('项目图标（TK-84）：updateProjectSettings 设置 / 清除 icon 并持久化，推送给该项目窗口', async () => {
    await controller.openProject(1, 'beta')
    sent = []
    const icon = { name: 'Rocket', color: '#3b6fd8' }
    expect((await controller.updateProjectSettings(1, { icon })).icon).toEqual(icon)
    expect(await rb2('beta')).toEqual(icon)
    expect((sentTo(1, IPC_PUSH.projectChanged).at(-1)?.args[0] as { icon?: unknown }).icon).toEqual(icon)
    expect((await controller.updateProjectSettings(1, { icon: null })).icon).toBeUndefined()
    expect(await rb2('beta')).toBeUndefined()
  })

  it('Git 快照：release branch 留空不比较；设置后出现 vsRelease', async () => {
    controller.dispose()
    const calls: string[] = []
    controller = makeController({
      gitDeps: {
        run: (cwd, args) => (calls.push(`${cwd}: ${args.join(' ')}`), Promise.resolve(args[0] === 'status' ? '# branch.head develop\n' : args[0] === 'rev-list' ? '1\t2\n' : '')),
        fs: { subdirs: () => Promise.resolve([]), exists: () => Promise.resolve(false), mtimeMs: () => Promise.resolve(undefined) }
      }
    })
    await controller.openProject(1, 'alpha')
    expect((await controller.getGitSnapshot(1)).vsRelease).toBeUndefined()
    await controller.updateProjectSettings(1, { releaseBranch: 'release' })
    const snap = await controller.getGitSnapshot(1)
    expect(snap.vsRelease).toMatchObject({ branch: 'release', diff: { ahead: 2, behind: 1 } })
    expect(snap.mainBranch).toBe((await new ProjectStore(paths).get('alpha'))?.mainBranch)
  })
})

describe('reviewer 迁到自己的 worktree（TK-514）', () => {
  it('打开 reviewer 仍在主工作目录的旧项目：配置改为 worktree 并写回，reviewer 以新会话在自己的 worktree 启动', async () => {
    await seedProject('gamma')
    const legacy = project('gamma')
    await new ProjectStore(paths).save({ ...legacy, sessions: legacy.sessions.map((s) => (s.role === 'reviewer' ? { ...s, cwd: 'integration' as const } : s)) })
    await controller.openProject(1, 'gamma')
    const cfg = await new ProjectStore(paths).get('gamma')
    expect(cfg?.sessions.find((s) => s.role === 'reviewer')?.cwd).toBe('worktree')
    // triage / task-manager 同时被迁到主工作目录（TK-49）；architect / worker-1 是用户自定义的 repo，不覆盖
    expect(cfg?.sessions.filter((s) => ['triage', 'task-manager'].includes(s.role)).every((s) => s.cwd === 'integration')).toBe(true)
    expect(cfg?.sessions.filter((s) => ['architect', 'worker-1'].includes(s.role)).every((s) => s.cwd === 'repo')).toBe(true)
    expect((await controller.getSessions(1)).find((s) => s.role === 'reviewer')?.cwd).toBe('/wt/reviewer')
    expect(ensureCalls.some((c) => c.dir === '/wt/reviewer')).toBe(true)
    const events = await controller.listEvents(1)
    expect(events.some((e) => e.text.includes('会话 gamma-reviewer 已启动（新会话：工作目录已迁移到 /wt/reviewer'))).toBe(true)
    const records = JSON.parse(await readFile(join(paths.projectDir('gamma'), 'sessions.json'), 'utf8')) as Record<string, { freshOnNextStart?: boolean }>
    expect(records['gamma-reviewer']?.freshOnNextStart).toBeUndefined()
    // 再次打开不重复迁移
    controller.windowClosed(1)
    await controller.openProject(2, 'gamma')
    // reviewer + triage + task-manager 各一条，第二次打开不再迁移
    expect((await controller.listEvents(2)).filter((e) => e.text.includes('工作目录已迁移'))).toHaveLength(3)
  })

  it('reviewer 已在旧目录运行：对账时不报工作目录不一致，标记需重启（空闲时自动重启到新目录）', async () => {
    const legacy = project('alpha')
    await new ProjectStore(paths).save({ ...legacy, sessions: legacy.sessions.map((s) => (s.role === 'reviewer' ? { ...s, cwd: 'integration' as const } : s)) })
    controller.dispose()
    controller = makeController({ settings: { autoRestartStaleSessions: false } })
    await controller.openProject(1, 'alpha')
    const events = await controller.listEvents(1)
    expect(events.some((e) => e.text.includes('不一致'))).toBe(false)
    expect(events.some((e) => e.text.includes('alpha-reviewer 的工作目录已迁移到 /wt/reviewer'))).toBe(true)
    const reviewer = (await controller.getSessions(1)).find((s) => s.role === 'reviewer')
    expect(reviewer).toMatchObject({ cwd: '/repo', promptStale: true })
    expect(reviewer?.error).toBeUndefined()
    expect(started.map((s) => s.name)).not.toContain('alpha-reviewer')
  })
})

describe('没有 worker 的项目 (TK-619)', () => {
  it('打开、关掉再打开：不会被补回 worker', async () => {
    const base = project('zeta')
    await new ProjectStore(paths).save({ ...base, sessions: base.sessions.filter((s) => !s.role.startsWith('worker-')) })
    await controller.openProject(1, 'zeta')
    controller.windowClosed(1)
    await controller.openProject(2, 'zeta')
    expect((await controller.getSessions(2)).filter((s) => s.role.startsWith('worker-'))).toEqual([])
    expect((await new ProjectStore(paths).get('zeta'))?.sessions.filter((s) => s.role.startsWith('worker-'))).toEqual([])
  })
})

describe('旧项目补齐 task-manager (TK-11)', () => {
  const legacyRoles = ['triage', 'architect', 'worker-1', 'reviewer']

  async function seedLegacy(slug: string): Promise<void> {
    const legacy = { ...project(slug), sessions: project(slug).sessions.filter((s) => legacyRoles.includes(s.role)) }
    await new ProjectStore(paths).save(legacy)
  }

  it('打开缺少 task-manager 的项目：补入配置、写回 project.json、刷新提示词、启动会话并记事件', async () => {
    await seedLegacy('gamma')
    await controller.openProject(1, 'gamma')
    const cfg = await new ProjectStore(paths).get('gamma')
    expect(cfg?.sessions.map((s) => s.role)).toEqual([...legacyRoles, 'task-manager'])
    expect(cfg?.sessions.at(-1)).toEqual({ role: 'task-manager', model: 'haiku', cwd: 'integration', modelProvider: 'claude-official' })
    expect((await controller.getSessions(1)).map((s) => s.role)).toContain('task-manager')
    expect(started.map((s) => s.name)).toContain('gamma-task-manager')
    const triagePrompt = await readFile(join(paths.projectDir('gamma'), 'prompts', 'triage.md'), 'utf8')
    // 提示词不内嵌会话名：按角色描述，会话名经 agent_list 现查
    expect(triagePrompt).toContain('task-manager（没有时给 architect）')
    expect(triagePrompt).not.toContain('gamma-task-manager')
    const events = await controller.listEvents(1)
    const note = events.find((e) => e.text.includes('补入 task-manager'))
    expect(note?.text).not.toContain('重启')
    expect(sentTo(1, IPC_PUSH.event).some((e) => (e.args[0] as { text: string }).text.includes('补入 task-manager'))).toBe(true)
  })

  it('已有上下文（先被 MCP 构建）的项目打开时同样补齐，且不重复补入', async () => {
    await seedLegacy('gamma')
    await new ProjectStore(paths).get('gamma')
    // 先走 MCP 路径构建只服务 MCP 的上下文（无令牌，解析失败但上下文已建）
    await controller.resolveMcp('gamma', 'gamma-triage', 'x')
    await controller.openProject(1, 'gamma')
    controller.windowClosed(1)
    await controller.openProject(2, 'gamma')
    const cfg = await new ProjectStore(paths).get('gamma')
    expect(cfg?.sessions.filter((s) => s.role === 'task-manager')).toHaveLength(1)
    expect((await controller.getSessions(2)).filter((s) => s.role === 'task-manager')).toHaveLength(1)
    expect((await controller.listEvents(2)).filter((e) => e.text.includes('补入 task-manager'))).toHaveLength(1)
  })

  it('已有 task-manager 的项目不会被改动', async () => {
    await controller.openProject(1, 'alpha')
    expect((await controller.listEvents(1)).some((e) => e.text.includes('补入'))).toBe(false)
  })
})

describe('agent 需要重新登录 (TK-63)', () => {
  const ERR = 'Not logged in · Please run /login'
  const feed = (role: string, text: string): void => ptyData.get(`bg-alpha-${role}`)?.(text)
  const loginView = async (): Promise<Awaited<ReturnType<typeof controller.getLoginState>>> => controller.getLoginState(1)
  const states = (): string[] => sentTo(1, IPC_PUSH.loginState).flatMap((x) => (x.args[0] as { profiles: Array<{ phase: string }> }).profiles.map((p) => p.phase))

  async function open(): Promise<void> {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    await watchTerminal('bg-alpha-architect')
    await watchTerminal('bg-alpha-worker-1')
  }

  it('会话输出认证失效：左栏标记需要登录、写事件、推送确认框状态（按 profile 分组，默认执行会话取空闲的）', async () => {
    await open()
    sent = []
    feed('triage', `\x1b[31m${ERR}\x1b[0m\n`)
    const v = await loginView()
    expect(v.profiles).toHaveLength(1)
    expect(v.profiles[0]).toMatchObject({ profile: 'claude-official', phase: 'prompt', sessions: ['alpha-triage'] })
    expect(v.profiles[0].defaultRunner).toBeTruthy()
    expect(states()).toContain('prompt')
    expect((await controller.getSessions(1)).find((s) => s.role === 'triage')?.authRequired).toBe(true)
    await waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.kind === 'error' && e.text.includes('登录：检测到会话 alpha-triage 需要重新登录'))).toBe(true))
  })

  it('确认登录后目标会话终端收到 /login；成功输出后探测凭据、通知需要登录的会话继续，恢复后清除标记', async () => {
    await open()
    feed('triage', ERR)
    feed('architect', ERR)
    // 终端就绪（I1）后注入才写出
    feed('triage', '\x1b[?2004h')
    feed('architect', '\x1b[?2004h')
    feed('worker-1', '\x1b[?2004h')
    await controller.loginAction(1, { action: 'start', profile: 'claude-official', runner: 'alpha-worker-1' })
    expect(ptyWrites).toContain('bg-alpha-worker-1:/login\r')
    expect((await loginView()).profiles[0]).toMatchObject({ phase: 'waiting', runner: 'alpha-worker-1' })
    feed('worker-1', 'Login successful')
    await waitFor(async () => expect((await loginView()).profiles[0]?.phase).toBe('recovering'))
    // 各需要登录的会话收到继续通知（经 SessionInjector，空闲且终端就绪时写出）
    await waitFor(() => expect(ptyWrites.filter((w) => w.includes('登录已恢复，请继续之前被中断的工作')).length).toBe(2))
    feed('triage', '好的，继续')
    feed('architect', '继续工作')
    // 恢复的判定（正常输出 + 忙→闲 / 2 分钟到点）由 loginFlow 单测覆盖；这里只验证接线：已进入 recovering，标记在观察期内保留
    expect((await controller.getSessions(1)).filter((s) => s.authRequired).map((s) => s.role).sort()).toEqual(['architect', 'triage'])
  })

  it('取消登录：结束流程；稍后：关闭确认框；未绑定项目的窗口不能操作', async () => {
    await open()
    feed('triage', ERR)
    await controller.loginAction(1, { action: 'start', profile: 'claude-official', runner: 'alpha-triage' })
    await controller.loginAction(1, { action: 'cancel', profile: 'claude-official' })
    expect((await loginView()).profiles).toEqual([])
    feed('architect', ERR)
    await controller.loginAction(1, { action: 'later', profile: 'claude-official' })
    expect((await loginView()).profiles).toEqual([])
    await expect(controller.loginAction(9, { action: 'later', profile: 'claude-official' })).rejects.toThrow('尚未打开项目')
  })

  it('正常输出不触发；其他项目窗口的状态互不影响', async () => {
    await open()
    feed('triage', '编译完成，401 个文件')
    expect((await loginView()).profiles).toEqual([])
    expect((await controller.getSessions(1)).some((s) => s.authRequired)).toBe(false)
  })
})

describe('游离会话（TK-70 接线）', () => {
  it('strayAction：角色不属于当前项目 / 窗口没有项目时报错；没有游离会话时为空操作', async () => {
    await expect(controller.strayAction(9, 'worker-1', 'stop')).rejects.toThrow('尚未打开项目')
    await controller.openProject(1, 'alpha')
    await expect(controller.strayAction(1, 'nobody', 'stop')).rejects.toThrow('不属于当前项目')
    await controller.strayAction(1, 'worker-1', 'stop')
    expect(stopped).toEqual([])
  })
})

describe('提示词落后的会话自动重启（TK-65 接线）', () => {
  it('窗口里的终端输入被记为用户键入（自动重启据此避开）；app 自己的注入不算', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    expect(controller.ptyHub.lastUserInputAt('alpha-worker-1')).toBeUndefined()
    await controller.ptyWrite(1, 'alpha-worker-1', 'ls\r') // 未进入干预：被拒绝，也不算用户键入
    expect(controller.ptyHub.lastUserInputAt('alpha-worker-1')).toBeUndefined()
    await controller.setIntervention(1, 'alpha-worker-1')
    await controller.ptyWrite(1, 'alpha-worker-1', 'ls\r')
    expect(controller.ptyHub.lastUserInputAt('alpha-worker-1')).toBeGreaterThan(Date.now() - 5000)
    expect(controller.ptyHub.lastUserInputAt('alpha-reviewer')).toBeUndefined()
  })

  it('settings.autoRestartStaleSessions=false 时 runStaleRestarts 不重启；没有落后会话时也不重启', async () => {
    controller.dispose()
    controller = makeController({ settings: { autoRestartStaleSessions: false } })
    await controller.openProject(1, 'alpha')
    await controller.runStaleRestarts()
    await controller.runStaleRestarts()
    expect(stopped).toEqual([])
    const view = await controller.updateSettings({ autoRestartStaleSessions: null })
    expect(view.settings.autoRestartStaleSessions).toBeUndefined()
    await controller.runStaleRestarts() // 没有落后的会话
    expect(stopped).toEqual([])
  })
})

describe('批量重启会话 (TK-61)', () => {
  const tmCtx = (): ReturnType<typeof controller.resolveMcp> => controller.resolveMcp('alpha', 'alpha-task-manager', 'tok-alpha-task-manager')
  const progress = (): Array<{ active: boolean; total: number; done: number; current?: string }> =>
    sentTo(1, IPC_PUSH.restartProgress).map((x) => x.args[0] as { active: boolean; total: number; done: number; current?: string })

  it('界面发起（范围：全部）：按会话串行重启并推送进度，写一条 session_restart 事件', async () => {
    await controller.openProject(1, 'alpha')
    sent = []
    const r = await controller.restartSessionsOfWindow(1, { scope: { kind: 'all' } })
    expect(r.restarted).toEqual(ROLES)
    expect(r.failed).toEqual([])
    expect(stopped).toEqual(ROLES.map((role) => `bg-alpha-${role}`)) // 逐个停止（串行；按 bgId 停止）
    const p = progress()
    expect(p[0]).toMatchObject({ active: true, total: ROLES.length, done: 0 })
    expect(p.map((x) => x.current).filter(Boolean)).toEqual(ROLES)
    expect(p.at(-1)).toMatchObject({ active: false, total: ROLES.length, done: ROLES.length })
    const ev = (await controller.listEvents(1)).find((e) => e.kind === 'session_restart')
    expect(ev?.actor).toBe('user')
    expect(ev?.text).toContain('批量重启会话')
  })

  it('范围：分组（infra / worker）与 onlyIdle（跳过忙碌的）', async () => {
    alive = alive.map((a) => (a.name === 'alpha-architect' || a.name === 'alpha-reviewer' ? { ...a, status: 'busy' as const } : a))
    controller.dispose()
    controller = makeController()
    await controller.openProject(1, 'alpha')
    const infra = await controller.restartSessionsOfWindow(1, { scope: { kind: 'group', group: 'infra' }, onlyIdle: true })
    expect(infra.restarted).toEqual(['triage', 'task-manager'])
    expect(infra.skippedBusy).toEqual(['reviewer'])
    stopped.length = 0
    const worker = await controller.restartSessionsOfWindow(1, { scope: { kind: 'group', group: 'worker' } })
    expect(worker.restarted).toEqual(['architect', 'worker-1'])
    expect(stopped.sort()).toEqual(['bg-alpha-architect', 'bg-alpha-worker-1'])
  })

  it('MCP 调用（task-manager）：调用者排最后且推迟到本次返回之后；onlyIdle 跳过忙碌；事件记在调用者名下', async () => {
    alive = alive.map((a) => (a.name === 'alpha-worker-1' ? { ...a, status: 'busy' as const } : a))
    controller.dispose()
    controller = makeController()
    await controller.openProject(1, 'alpha')
    const ctx = await tmCtx()
    const roles = ['task-manager', 'triage', 'worker-1']
    const r = await ctx?.restartSessions?.({ roles, onlyIdle: true, callerRole: 'task-manager' })
    expect(r?.skippedBusy).toEqual(['worker-1'])
    expect(r?.restarted).toEqual(['triage'])
    expect(r?.deferred).toBe('task-manager')
    // 调用者自己还没被重启（返回之后才重启）
    expect(stopped).toEqual(['bg-alpha-triage'])
    await waitFor(() => expect(stopped).toEqual(['bg-alpha-triage', 'bg-alpha-task-manager']), { timeout: 2000 })
    const ev = (await controller.listEvents(1)).find((e) => e.kind === 'session_restart')
    expect(ev?.actor).toBe('alpha-task-manager')
    expect(ev?.text).toContain('跳过忙碌的会话：worker-1')
  })

  it('某个会话重启失败：计入 failed，其余继续', async () => {
    stopImpl = (name) => (name.endsWith('reviewer') ? Promise.reject(new Error('permission denied')) : Promise.resolve())
    await controller.openProject(1, 'alpha')
    const r = await controller.restartSessionsOfWindow(1, { scope: { kind: 'all' } })
    expect(r.failed).toEqual([{ role: 'reviewer', error: 'permission denied' }])
    expect(r.restarted).toEqual(ROLES.filter((x) => x !== 'reviewer'))
  })
})

describe('图片附件 (TK-57)', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  const attachDir = (): string => join(paths.projectDir('alpha'), 'attachments')

  it('saveAttachment：校验类型与大小，保存到项目 attachments 目录（时间-短id.扩展名）', async () => {
    await controller.openProject(1, 'alpha')
    const a = await controller.saveAttachment(1, png, 'image/png')
    expect(a.mime).toBe('image/png')
    expect(a.path.startsWith(`${attachDir()}/`)).toBe(true)
    expect(a.path).toMatch(/\/\d{8}-\d{6}-[0-9a-f]{6}\.png$/)
    expect(new Uint8Array(await readFile(a.path))).toEqual(png)
    expect((await controller.saveAttachment(1, png, 'image/jpeg')).path).toMatch(/\.jpg$/)
    await expect(controller.saveAttachment(1, png, 'application/pdf')).rejects.toThrow('不支持的图片类型')
    await expect(controller.saveAttachment(1, new Uint8Array(0), 'image/png')).rejects.toThrow('为空')
    await expect(controller.saveAttachment(1, new Uint8Array(10 * 1024 * 1024 + 1), 'image/png')).rejects.toThrow('超过 10MB')
    await expect(controller.saveAttachment(9, png, 'image/png')).rejects.toThrow('尚未打开项目')
  })

  it('sendUserInput 带附件：user_input 事件记录 attachments，注入 triage 的文本在正文后追加附件小节', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h') // 终端就绪（I1）后注入才写出
    const a = await controller.saveAttachment(1, png, 'image/png')
    await controller.sendUserInput(1, '看这张图 [Image #1]', [{ n: 1, path: a.path, mime: a.mime }])
    const input = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')
    expect(input?.attachments).toEqual([{ n: 1, path: a.path, mime: 'image/png' }])
    await waitFor(() => expect(ptyWrites.some((w) => w.includes('看这张图'))).toBe(true))
    expect(ptyWrites.find((w) => w.includes('看这张图')) ?? '').toContain(`看这张图 [Image #1]\n\n附件：\n[Image #1] ${a.path}`)
  })

  it('重发沿用原消息的附件；没有附件的消息事件上没有 attachments 字段', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h') // 终端就绪（I1）后注入才写出
    await controller.sendUserInput(1, '普通消息')
    expect((await controller.listEvents(1)).find((e) => e.text === '普通消息')).not.toHaveProperty('attachments')
    const a = await controller.saveAttachment(1, png, 'image/png')
    await controller.sendUserInput(1, '带图 [Image #1]', [{ n: 1, path: a.path, mime: a.mime }])
    const input = (await controller.listEvents(1)).find((e) => e.text.startsWith('带图'))
    await waitFor(() => expect(ptyWrites.filter((w) => w.includes('带图')).length).toBe(1))
    await controller.resendInput(1, input?.seq ?? 0)
    await waitFor(() => expect(ptyWrites.filter((w) => w.includes('带图')).length).toBe(2))
    expect(ptyWrites.filter((w) => w.includes('带图')).every((w) => w.includes(`[Image #1] ${a.path}`))).toBe(true)
  })

  it('附件校验：路径必须在本项目附件目录内、类型合法、编号唯一且为正整数、数量有上限', async () => {
    await controller.openProject(1, 'alpha')
    const a = await controller.saveAttachment(1, png, 'image/png')
    await expect(controller.sendUserInput(1, 'x', [{ n: 1, path: '/etc/passwd', mime: 'image/png' }])).rejects.toThrow('不在本项目的附件目录内')
    await expect(controller.sendUserInput(1, 'x', [{ n: 1, path: `${attachDir()}/../../secret.png`, mime: 'image/png' }])).rejects.toThrow('不在本项目的附件目录内')
    await expect(controller.sendUserInput(1, 'x', [{ n: 1, path: a.path, mime: 'application/pdf' }])).rejects.toThrow('不支持的图片类型')
    await expect(controller.sendUserInput(1, 'x', [{ n: 0, path: a.path, mime: 'image/png' }])).rejects.toThrow('附件编号不合法')
    await expect(
      controller.sendUserInput(1, 'x', [
        { n: 1, path: a.path, mime: 'image/png' },
        { n: 1, path: a.path, mime: 'image/png' }
      ])
    ).rejects.toThrow('附件编号不合法')
    await expect(controller.sendUserInput(1, 'x', Array.from({ length: 21 }, (_v, i) => ({ n: i + 1, path: a.path, mime: 'image/png' })))).rejects.toThrow('最多 20 张')
    // 校验失败时不产生 user_input 事件
    expect((await controller.listEvents(1)).filter((e) => e.kind === 'user_input')).toHaveLength(0)
  })

  it('readAttachment：返回 data URL；只允许读项目附件目录内的图片', async () => {
    await controller.openProject(1, 'alpha')
    const a = await controller.saveAttachment(1, png, 'image/png')
    const url = await controller.readAttachment(1, a.path)
    expect(url).toBe(`data:image/png;base64,${Buffer.from(png).toString('base64')}`)
    await expect(controller.readAttachment(1, '/etc/hosts')).rejects.toThrow('只能读取本项目附件目录内的图片')
    await mkdir(attachDir(), { recursive: true })
    await writeFile(join(attachDir(), 'notes.txt'), 'x')
    await expect(controller.readAttachment(1, join(attachDir(), 'notes.txt'))).rejects.toThrow('只能读取')
    await expect(controller.readAttachment(1, `${attachDir()}/../../projects/alpha/project.json`)).rejects.toThrow('只能读取')
    // 正文里的相对引用 attachments/<文件名>（TK-225）解析到本项目附件目录；目录穿越与非图片被拒绝
    await writeFile(join(attachDir(), 'agent.svg'), '<svg/>')
    expect(await controller.readAttachment(1, 'attachments/agent.svg')).toBe(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`)
    await expect(controller.readAttachment(1, 'attachments/../project.json')).rejects.toThrow('只能读取')
    await expect(controller.readAttachment(1, 'attachments/notes.txt')).rejects.toThrow('只能读取')
  })
})

describe('关闭 / 停止项目 (TK-46)', () => {
  const board = async () => (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect'))?.board
  const setBusy = (...names: string[]): void => {
    alive = alive.map((a) => (names.includes(a.name ?? "") ? { ...a, status: 'busy' as const } : a))
  }

  it('closeInfo：空窗口为 null；列出忙碌会话及其当前任务；没有忙碌时 busy 为空', async () => {
    expect(await controller.closeInfo(1)).toBeNull()
    await controller.openProject(1, 'alpha')
    expect(await controller.closeInfo(1)).toMatchObject({ slug: 'alpha', projectName: 'Project alpha', busy: [] })
    controller.dispose()
    controller = makeController()
    setBusy('alpha-worker-1', 'alpha-reviewer')
    await controller.openProject(1, 'alpha')
    const b = await board()
    const t = await b?.createTask({ title: '做按钮', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    if (t) {
      await dispatchSettled(b, t.id)
      await b?.claimTask(t.id, 'alpha-worker-1', 'task/x')
    }
    const info = await controller.closeInfo(1)
    expect(info?.busy).toEqual([{ session: 'alpha-worker-1', task: 'TK-1 做按钮' }, { session: 'alpha-reviewer' }])
  })

  it('stopProject：停止该项目的全部会话（不碰其他项目），worktree 不受影响', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    const r = await controller.stopProject(1)
    expect(r).toEqual({ failed: [] })
    expect([...stopped].sort()).toEqual(ROLES.map((role) => `bg-alpha-${role}`).sort()) // 按存活条目的 id 停止（I3）
    expect((await controller.getSessions(1)).every((s) => s.status === 'offline')).toBe(true)
    expect((await controller.getSessions(2)).every((s) => s.status !== 'offline')).toBe(true)
  })

  it('stopProject："No job matching" 视为已停止；其他错误计入 failed', async () => {
    stopImpl = (name) => {
      if (name.endsWith('reviewer')) return Promise.reject(new Error('No job matching "alpha-reviewer"'))
      if (name.endsWith('triage')) return Promise.reject(new Error('permission denied'))
      return Promise.resolve()
    }
    await controller.openProject(1, 'alpha')
    const r = await controller.stopProject(1)
    expect(r.failed).toEqual(['alpha-triage'])
    expect(stopped).toHaveLength(ROLES.length)
  })

  it('stopProject：超时后不再等待，未完成的会话计入 failed', async () => {
    stopImpl = (name) => (name.endsWith('architect') ? new Promise<void>(() => undefined) : Promise.resolve())
    await controller.openProject(1, 'alpha')
    // 其余会话的 stop 要走真实的文件锁与写入，全量并行测试满载时可能超过 50ms 而被误计入 failed；
    // 超时取 2 秒，足以让它们完成，又能验证"永不返回的 stop 不会被一直等待"。
    const r = await controller.stopProject(1, 2000)
    expect(r.failed).toEqual(['alpha-architect'])
  })

  it('窗口没有项目时 stopProject 为空操作', async () => {
    expect(await controller.stopProject(9)).toEqual({ failed: [] })
    expect(stopped).toEqual([])
  })
})

describe('项目的关闭、归档与删除 (TK-209)', () => {
  const setBusy = (...names: string[]): void => {
    alive = alive.map((a) => (names.includes(a.name ?? '') ? { ...a, status: 'busy' as const } : a))
  }

  it('关闭：只停该项目的会话，窗口回到未打开项目并移出已打开项目；重新打开能恢复', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    const r = await controller.stopProjectAndClose(1, 'alpha')
    expect(r).toEqual({ ok: true, failed: [] })
    expect([...stopped].sort()).toEqual(ROLES.map((role) => `bg-alpha-${role}`).sort())
    expect(sentTo(1, IPC_PUSH.projectClosed).map((s) => s.args[0])).toEqual(['alpha'])
    expect(sentTo(2, IPC_PUSH.projectClosed)).toEqual([])
    expect(titles.get(1)).toBeNull()
    expect(await controller.getCurrentProject(1)).toBeNull()
    expect(broadcasts.filter((b) => b.channel === IPC_PUSH.startedProjects).at(-1)?.args[0]).toEqual(['beta'])
    expect(broadcasts.some((b) => b.channel === IPC_PUSH.projectsChanged)).toBe(true)
    await waitFor(async () => expect(await readState()).toEqual({ openProjects: ['beta'], lastProject: 'beta' }))
    // 数据保留，重新打开时 infra 会话被重新拉起；worker 按需拉起（D-40，TK-245），没有进行中任务就保持休眠
    expect(existsSync(join(paths.projectDir('alpha'), 'project.json'))).toBe(true)
    started = []
    await controller.openProject(1, 'alpha')
    expect(started.map((s) => s.name).sort()).toEqual(ROLES.filter((r) => r !== 'worker-1').map((role) => `alpha-${role}`).sort())
    expect((await controller.getSessions(1)).find((s) => s.role === 'worker-1')?.status).toBe('dormant')
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
  })

  it('有忙碌会话时先确认：取消则什么都不做', async () => {
    setBusy('alpha-worker-1')
    await controller.openProject(1, 'alpha')
    confirmAnswer = false
    expect(await controller.stopProjectAndClose(1, 'alpha')).toEqual({ ok: false, cancelled: true })
    expect(confirms).toHaveLength(1)
    expect(confirms[0]).toContain('停止项目 Project alpha')
    expect(stopped).toEqual([])
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
  })

  it('归档（D-69）：先关闭、打包数据目录后只留 project.json + archive.json；恢复还原数据并清标记；打开已归档项目即恢复', async () => {
    controller.dispose()
    controller = makeController({ archiveIo: fakeArchiveIo() })
    await controller.openProject(1, 'alpha')
    const progress: string[] = []
    expect(await controller.setProjectArchived(1, 'alpha', true)).toEqual({ ok: true, failed: [] })
    for (const b of broadcasts) if (b.channel === IPC_PUSH.archiveProgress) progress.push((b.args[0] as { phase: string }).phase)
    expect(progress).toEqual(expect.arrayContaining(['closing', 'packing', 'verifying', 'cleaning', 'done']))
    expect(stopped).toHaveLength(ROLES.length)
    expect(await controller.getCurrentProject(1)).toBeNull()
    expect((await new ProjectStore(paths).get('alpha'))?.archived).toBe(true)
    expect((await readdir(paths.projectDir('alpha'))).filter((f) => !f.endsWith('.lock')).sort()).toEqual(['archive.json', 'project.json'])
    const info = JSON.parse(await readFile(join(paths.projectDir('alpha'), 'archive.json'), 'utf8')) as { archivePath: string }
    expect(info.archivePath.startsWith(join(paths.dataDir, 'archives'))).toBe(true)
    await expect(controller.archivePreview('alpha')).rejects.toThrow('已经归档')

    const u = await controller.unarchiveProject('alpha')
    expect(u.restoredArchivePath).toContain('.restored.tar.gz')
    expect((await new ProjectStore(paths).get('alpha'))?.archived).toBeUndefined()
    expect(existsSync(join(paths.projectDir('alpha'), 'sessions.json'))).toBe(true)
    expect(existsSync(join(paths.projectDir('alpha'), 'archive.json'))).toBe(false)

    await controller.setProjectArchived(1, 'alpha', true)
    await controller.openProject(1, 'alpha')
    expect((await new ProjectStore(paths).get('alpha'))?.archived).toBeUndefined()
    expect((await controller.getCurrentProject(1))?.archived).toBeUndefined()
    const events = await controller.listEvents(1)
    expect(events.some((e) => e.text.startsWith('项目已从归档恢复'))).toBe(true)
  })

  it('总览（TK-523）：已归档项目带轻量字段（归档时间、压缩包大小）出现在 archived，不进 projects、不影响其他项目的统计；恢复后回到 projects', async () => {
    controller.dispose()
    controller = makeController({ archiveIo: fakeArchiveIo() })
    await controller.openProject(1, 'alpha')
    const before = await controller.getOverview()
    expect(before.archived).toEqual([])
    await controller.setProjectArchived(1, 'alpha', true)
    const snap = await controller.getOverview()
    expect(snap.projects.map((p) => p.slug)).not.toContain('alpha')
    expect(snap.projects.map((p) => p.slug)).toContain('beta') // 其他项目不受影响
    expect(snap.archived).toHaveLength(1)
    const info = JSON.parse(await readFile(join(paths.projectDir('alpha'), 'archive.json'), 'utf8')) as { archivePath: string; archivedAt: string }
    expect(snap.archived?.[0]).toEqual({ slug: 'alpha', name: expect.any(String), archivedAt: info.archivedAt, archiveBytes: (await stat(info.archivePath)).size })
    await controller.unarchiveProject('alpha')
    const after = await controller.getOverview()
    expect(after.archived).toEqual([])
    expect(after.projects.map((p) => p.slug)).toContain('alpha')
  })

  it('旧式归档（没有 archive.json）在总览里只带名称', async () => {
    await new ProjectStore(paths).update('alpha', (c) => ({ ...c, archived: true }))
    expect((await controller.getOverview()).archived).toEqual([{ slug: 'alpha', name: expect.any(String) }])
  })

  it('恢复并打开（TK-523）：恢复成功后打开项目（reopen 新开窗口 / switch 在本窗口切换）；恢复失败不打开、项目保持已归档', async () => {
    controller.dispose()
    controller = makeController({ archiveIo: fakeArchiveIo() })
    await controller.openProject(1, 'alpha')
    await controller.setProjectArchived(1, 'alpha', true)
    expect(await controller.getCurrentProject(1)).toBeNull()
    const r = await controller.restoreAndOpen(1, 'alpha', 'switch')
    expect(r).toMatchObject({ opened: true })
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    expect((await new ProjectStore(paths).get('alpha'))?.archived).toBeUndefined()

    // 总览入口：窗口都关了 → 新开窗口打开
    await controller.setProjectArchived(1, 'alpha', true)
    const r2 = await controller.restoreAndOpen(99, 'alpha', 'reopen')
    expect(r2).toMatchObject({ opened: true })
    expect(controller.windowsOf('alpha').length).toBe(1)

    // 恢复失败（压缩包丢了）：抛出原因，不打开，仍是已归档
    await controller.setProjectArchived(1, 'alpha', true)
    const archivePath = (JSON.parse(await readFile(join(paths.projectDir('alpha'), 'archive.json'), 'utf8')) as { archivePath: string }).archivePath
    await rm(archivePath)
    await expect(controller.restoreAndOpen(1, 'alpha', 'switch')).rejects.toThrow('压缩包不存在')
    expect(await controller.getCurrentProject(1)).toBeNull()
    expect((await new ProjectStore(paths).get('alpha'))?.archived).toBe(true)
  })

  it('旧式归档（没有 archive.json）：取消归档只清标记', async () => {
    await new ProjectStore(paths).update('alpha', (c) => ({ ...c, archived: true }))
    await controller.setProjectArchived(1, 'alpha', false)
    expect((await new ProjectStore(paths).get('alpha'))?.archived).toBeUndefined()
    expect(existsSync(join(paths.projectDir('alpha'), 'sessions.json'))).toBe(true)
  })

  it('启动恢复：启动日志记录 restoring 与 ready 之间的各阶段（TK-24）', async () => {
    const marks: string[] = []
    controller = makeController({ startup: { mark: (l) => void marks.push(l), span: () => undefined } })
    await controller.lifecycle.restoreProject(1, 'alpha')
    expect(marks[0]).toBe('alpha: 开始恢复项目')
    expect(marks).toEqual(expect.arrayContaining([expect.stringContaining('alpha: restoring')]))
    // store.get（在 restoring 之前）、buildContext、writePromptFiles 都可见
    expect(marks.some((m) => m.includes('store.get'))).toBe(true)
    // restoring 与 loading-board 之间：buildContext 与 writePromptFiles 可见（卡住时最后一行就是那一步）
    const i0 = marks.findIndex((m) => m.includes('restoring'))
    const i1 = marks.findIndex((m) => m.includes('loading-board'))
    const between = marks.slice(i0 + 1, i1)
    expect(between.some((m) => m.includes('buildContext'))).toBe(true)
    expect(between.some((m) => m.includes('writePromptFiles'))).toBe(true)
    expect(marks.at(-1)).toContain('ready（界面可用）')
  })

  it('恢复卡住时看门狗写出现场并上报一次，不中断恢复（TK-24）', async () => {
    let block = false
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const inner = fakeArchiveIo()
    const innerTar = inner.tar!
    const notes: string[] = []
    const scenes: string[] = []
    // 看门狗只报一次：用真实的短时限时，机器一慢就会在更早的阶段先报掉，等不到要验证的那一步
    const clock = manualClock()
    controller = makeController({
      archiveIo: {
        ...inner,
        tar: {
          ...innerTar,
          extract: async (file, dest) => {
            if (block) {
              scenes.push('extract 被卡住')
              await gate
            }
            return innerTar.extract(file, dest)
          }
        }
      },
      startup: { mark: () => undefined, span: () => undefined, note: (l) => void notes.push(l) },
      restoreWatchdog: {
        timeoutMs: 20,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        collect: async (stage) => ({ stage, locks: [`${join(paths.dataDir, 'demo.lock')}（持有进程：123 git status）`], processes: ['456 claude -p --input-format stream-json'] })
      }
    })
    // 先正常归档，再让恢复过程里的 tar.extract 卡住
    await controller.openProject(1, 'alpha')
    expect(await controller.setProjectArchived(1, 'alpha', true)).toEqual({ ok: true, failed: [] })
    block = true
    const restoring = controller.lifecycle.restoreProject(1, 'alpha')
    await waitFor(() => expect(scenes).toHaveLength(1))
    clock.advance(20)
    await waitFor(() => expect(broadcasts.some((b) => b.channel === IPC_PUSH.appError && String(b.args[0]).includes('卡住'))).toBe(true))
    release()
    await restoring
    // 现场写进了启动日志：阶段与锁、进程都在
    expect(notes.some((l) => l.includes('停留超过') && l.includes('restoreNow（归档恢复）'))).toBe(true)
    expect(notes.some((l) => l.includes('demo.lock'))).toBe(true)
    expect(notes.some((l) => l.includes('claude -p'))).toBe(true)
    // 不中断恢复：项目照常打开
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    expect(scenes).toEqual(['extract 被卡住'])
  })

  it('删除：名称不一致拒绝；一致时关闭项目并只删除该项目的数据目录', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.deleteProject(1, 'alpha', 'alpha', { worktrees: false, branches: false })).rejects.toThrow('项目名不一致')
    expect(stopped).toEqual([])
    const r = await controller.deleteProject(1, 'alpha', 'Project alpha', { worktrees: false, branches: false })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.report.items).toEqual([{ kind: 'data', target: expect.stringContaining(join('projects', 'alpha')), ok: true }])
    expect(stopped).toHaveLength(ROLES.length)
    expect(existsSync(paths.projectDir('alpha'))).toBe(false)
    expect(existsSync(join(paths.projectDir('beta'), 'project.json'))).toBe(true)
    expect((await controller.listProjects()).map((p) => p.slug)).toEqual(['beta'])
  })

  it('删除：等后台还没写完的内容写完再删目录，不会删到一半又被建出来（TK-576）', async () => {
    await controller.openProject(1, 'alpha')
    const dir = paths.projectDir('alpha')
    let finish!: () => void
    const gate = new Promise<void>((r) => (finish = r))
    let existedAtWrite = false
    const late = withLock(join(dir, 'late.lock'), async () => {
      await gate
      existedAtWrite = existsSync(join(dir, 'project.json'))
      await writeFile(join(dir, 'late.txt'), 'x')
    })
    const deleting = controller.deleteProject(1, 'alpha', 'Project alpha', { worktrees: false, branches: false })
    await waitFor(() => expect(stopped).toHaveLength(ROLES.length))
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    finish()
    await late
    expect(await deleting).toMatchObject({ ok: true, report: { items: [{ kind: 'data', ok: true }] } })
    expect(existedAtWrite).toBe(true)
    expect(existsSync(dir)).toBe(false)
  })

  it('关闭本次运行未打开过的项目：也会停止残留的后台会话', async () => {
    const r = await controller.stopProjectAndClose(1, 'beta')
    expect(r).toEqual({ ok: true, failed: [] })
    expect([...stopped].sort()).toEqual(ROLES.map((role) => `bg-beta-${role}`).sort())
  })
})

describe('跨项目总览 (TK-211)', () => {
  const boardOf = async (slug: string) => (await controller.resolveMcp(slug, `${slug}-architect`, `tok-${slug}-architect`))?.board

  it('额度（TK-266）：未接入时总览快照 source=none、注入 provider 后带数字', async () => {
    await seedProject('gamma')
    const snap = await controller.getOverview()
    expect(snap.quota.source).toBe('none')
    expect(snap.quota.fiveHour).toBeUndefined()
    const withProvider = makeController({ quotaUsageProvider: { name: 'stub', read: async () => ({ fiveHour: { usedPct: 30 }, weekly: { usedPct: 55 } }) } })
    await withProvider.getOverview() // 触发一次后台读取
    await waitFor(async () => (await withProvider.getOverview()).quota.source === 'stub')
    expect((await withProvider.getOverview()).quota).toMatchObject({ fiveHour: { usedPct: 30 }, weekly: { usedPct: 55 }, source: 'stub' })
  })

  it('roadmap（TK-258）：已打开与已关闭的项目都带阶段进度；阶段 / 任务变化后推送 overviewChanged', async () => {
    await seedProject('gamma')
    await controller.openProject(1, 'alpha')
    const a = await boardOf('alpha')
    const p1 = await a?.createPhase({ title: '打底', goal: 'g', actor: 'alpha-architect', status: 'active' })
    await a?.createTask({ title: '阶段内任务', body: 'b', priority: 'P2', createdBy: 'alpha-architect', phase: p1?.id })
    const g = new BoardStore(paths.projectDir('gamma'), new EventLog(paths.projectDir('gamma')))
    await g.createPhase({ title: '未开始', goal: 'g', actor: 'gamma-architect' })
    const by = Object.fromEntries((await controller.getOverview()).projects.map((p) => [p.slug, p]))
    expect(by.alpha.roadmap).toEqual([{ id: p1?.id, title: '打底', status: 'active', finished: 0, total: 1 }])
    expect(by.gamma.state).toBe('closed')
    expect(by.gamma.roadmap).toEqual([expect.objectContaining({ title: '未开始', status: 'planned', total: 0 })])
    expect(by.beta.roadmap).toEqual([])
    const before = broadcasts.filter((x) => x.channel === IPC_PUSH.overviewChanged).length
    await a?.createPhase({ title: '后来的阶段', goal: 'g', actor: 'alpha-architect' })
    await waitFor(() => expect(broadcasts.filter((x) => x.channel === IPC_PUSH.overviewChanged).length).toBeGreaterThan(before))
    expect((await controller.getOverview()).projects.find((p) => p.slug === 'alpha')?.roadmap.map((p) => p.title)).toEqual(['打底', '后来的阶段'])
  })

  it('三个项目：列出等你回答、执行中、待派单与异常；未打开的项目为已关闭', async () => {
    await seedProject('gamma')
    // gamma 的会话不存活：本次不打开，状态应为已关闭
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    const a = await boardOf('alpha')
    await a?.createDiscussion({ title: '要不要上线', body: 'q', needsUser: true, createdBy: 'alpha-architect' })
    const t = await a?.createTask({ title: '做按钮', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    if (t) {
      await dispatchSettled(a, t.id)
      await a?.claimTask(t.id, 'alpha-worker-1', 'task/x')
    }
    const b = await boardOf('beta')
    // 1 级：只有 H 档 worker 能接，beta 只有 M 档 worker → 留在待派单，并带派单引擎的等待原因
    await b?.createTask({ title: '待派的活', body: 'b', priority: 'P2', createdBy: 'beta-architect', level: 1 })
    const g = new BoardStore(paths.projectDir('gamma'), new EventLog(paths.projectDir('gamma')))
    await g.createDiscussion({ title: 'gamma 的问题', body: 'q', needsUser: true, createdBy: 'gamma-architect' })

    const snap = await controller.getOverview()
    const by = Object.fromEntries(snap.projects.map((p) => [p.slug, p]))
    expect(Object.keys(by).sort()).toEqual(['alpha', 'beta', 'gamma'])
    expect(by.alpha.state).toBe('running')
    expect(by.alpha.needsUser.map((d) => d.title)).toEqual(['要不要上线'])
    expect(by.alpha.active).toEqual([expect.objectContaining({ title: '做按钮', status: 'in_progress', assignee: 'alpha-worker-1' })])
    expect(by.beta.pending.map((p) => p.title)).toEqual(['待派的活'])
    // 派单引擎（注入的固定时钟 FIXED_NOW，白天）跑一轮后，待派单带上 D-32 的等待原因
    await controller.taskCycle.checkDispatch()
    expect((await controller.getOverview()).projects.find((p) => p.slug === 'beta')?.pending[0]?.reason).toBeTruthy()
    expect(by.gamma.state).toBe('closed')
    expect(by.gamma.needsUser.map((d) => d.title)).toEqual(['gamma 的问题'])
    expect(by.gamma.sessions).toEqual([])
  })

  it('已归档的项目不出现在总览', async () => {
    await new ProjectStore(paths).update('beta', (c) => ({ ...c, archived: true }))
    const snap = await controller.getOverview()
    expect(snap.projects.map((p) => p.slug)).toEqual(['alpha'])
  })

  it('讨论变成 needs-user 后推送 overviewChanged（合并推送，不轮询）', async () => {
    await controller.openProject(1, 'alpha')
    const a = await boardOf('alpha')
    broadcasts = []
    await a?.createDiscussion({ title: '新问题', body: 'q', needsUser: true, createdBy: 'alpha-architect' })
    await waitFor(() => expect(broadcasts.filter((x) => x.channel === IPC_PUSH.overviewChanged).length).toBeGreaterThan(0))
    expect((await controller.getOverview()).projects.find((p) => p.slug === 'alpha')?.needsUser.map((d) => d.title)).toEqual(['新问题'])
  })

  it('跳转（TK-252，从总览窗口）：项目已在主窗口打开 → 聚焦并打开详情，不新开窗口；没有打开 → 新开该项目的主窗口并暂存详情，不切换已有窗口', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    const before = nextWindow
    expect(await controller.overviewJump('alpha', 'D-1')).toBe('focused')
    expect(focused.at(-1)).toBe(1)
    expect(sentTo(1, IPC_PUSH.openDetail).at(-1)?.args[0]).toBe('D-1')
    expect(await controller.overviewJump('beta', 'TK-2')).toBe('focused')
    expect(focused.at(-1)).toBe(2)
    expect(sentTo(2, IPC_PUSH.openDetail).at(-1)?.args[0]).toBe('TK-2')
    expect(nextWindow).toBe(before) // 没有新开窗口
    await seedProject('gamma')
    expect(await controller.overviewJump('gamma', 'session:gamma-triage')).toBe('opened')
    expect(nextWindow).toBe(before + 1)
    expect((await controller.getCurrentProject(before))?.slug).toBe('gamma')
    expect(await controller.getPendingDetail(before)).toBe('session:gamma-triage')
    // 别的窗口当前的项目没有被切换
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    expect((await controller.getCurrentProject(2))?.slug).toBe('beta')
    await expect(controller.overviewJump('Bad Slug', 'D-1')).rejects.toThrow()
  })

  it('新建项目窗口（TK-299）：openNewProjectWindow 交给宿主新开窗口（与 ⇧⌘N 同一路径）；宿主未提供时不抛错', () => {
    const opened: number[] = []
    host.openNewProjectWindow = () => void opened.push(1)
    controller.openNewProjectWindow()
    delete host.openNewProjectWindow
    expect(() => controller.openNewProjectWindow()).not.toThrow()
    expect(opened).toEqual([1])
  })

  it('总览窗口（TK-252）：openOverviewWindow 交给宿主（单实例由宿主保证）；位置 / 大小单独存入 state.json，重启后可读回', async () => {
    const opened: number[] = []
    host.openOverviewWindow = () => void opened.push(1)
    controller.openOverviewWindow()
    controller.openOverviewWindow()
    delete host.openOverviewWindow
    expect(opened).toEqual([1, 1])
    const geo = { bounds: { x: 5, y: 6, width: 1200, height: 800 }, isMaximized: false, isFullScreen: false, displayId: 1 }
    controller.setOverviewWindowGeometry(geo)
    await controller.saveWindowStateNow()
    const state = (await readState()) as { overviewWindow?: unknown; costWindow?: unknown; windows?: unknown }
    expect(state.overviewWindow).toEqual(geo)
    expect(state.costWindow).toBeUndefined()
    expect(state.windows).toBeUndefined()
    controller.dispose()
    controller = makeController()
    await expect(controller.overviewWindowToRestore()).resolves.toEqual(geo)
    await expect(controller.windowsToRestore()).resolves.toEqual([])
    await writeFile(stateFile(), '{oops')
    await expect(controller.overviewWindowToRestore()).resolves.toBeUndefined()
  })
})

describe('关窗后项目在后台继续运行（D-57 / TK-303）', () => {
  const bgPushes = (): unknown[] => broadcasts.filter((b) => b.channel === IPC_PUSH.backgroundProjects).map((b) => b.args[0])

  it('关窗：不停 agent、不停用项目，项目转入后台运行并广播', async () => {
    await controller.openProject(1, 'alpha')
    expect(controller.backgroundProjects()).toEqual([])
    expect(controller.backgroundProjects(1)).toEqual(['alpha']) // 关窗过程中（closed 之前）把正在关的窗口视为已关闭
    controller.windowClosed(1)
    expect(stopped).toEqual([])
    expect(controller.backgroundProjects()).toEqual(['alpha'])
    expect(controller.listStartedProjects()).toEqual(['alpha']) // 仍是已启动项目（派单、scheduler、Monitor 照常）
    expect(bgPushes().at(-1)).toEqual(['alpha'])
    // MCP 与看板照常服务，事件不推给已关闭的窗口也不报错
    const ctx = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    await expect(ctx?.board.createDiscussion({ title: 'T', body: 'b', needsUser: false, createdBy: 'flagship' })).resolves.toBeDefined()
  })

  it('重新打开后台项目：直接挂回窗口，不重新对账、不启动会话', async () => {
    await controller.openProject(1, 'alpha')
    controller.windowClosed(1)
    alive = [] // 若重新对账，会把会话当作离线重新启动
    const before = started.length
    await controller.reopenProject('alpha')
    expect(started.length).toBe(before)
    expect((await controller.getCurrentProject(10))?.slug).toBe('alpha') // 新开窗口 10
    expect(controller.backgroundProjects()).toEqual([])
    expect(bgPushes().at(-1)).toEqual([])
  })

  it('总览：关窗后项目显示为后台运行，带后台在跑的会话明细；有窗口的照常是运行中', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    controller.windowClosed(1)
    const snap = await controller.getOverview()
    const alpha = snap.projects.find((p) => p.slug === 'alpha')
    expect(alpha?.state).toBe('background')
    expect(alpha?.backgroundRun?.sessions.length).toBeGreaterThan(0)
    expect(snap.projects.find((p) => p.slug === 'beta')?.state).toBe('running')
  })

  it('reopenProject：项目已有窗口时只聚焦', async () => {
    await controller.openProject(1, 'alpha')
    await controller.reopenProject('alpha')
    expect(focused).toContain(1)
    expect(nextWindow).toBe(10)
  })

  it('reopenProject：同一项目有多个窗口时聚焦最近聚焦的那个，不新开窗口（TK-311）', async () => {
    await controller.openProject(1, 'alpha')
    controller.bindings.set(2, 'alpha') // 同一项目的第二个窗口（模拟：窗口恢复 / 绑定到已打开项目）
    expect(controller.windowsOf('alpha')).toEqual([1, 2])
    controller.noteWindowFocus(2)
    controller.noteWindowFocus(1) // 1 最近获得焦点
    focused = []
    await controller.reopenProject('alpha')
    expect(focused).toEqual([1])
    expect(nextWindow).toBe(10)
  })

  describe('后台项目无事可做自动关闭（TK-331）', () => {
    let idleClock = manualClock()
    const makeIdle = (): AppController => {
      idleClock = manualClock()
      return makeController({ backgroundIdleClock: { setTimer: idleClock.setTimer, clearTimer: idleClock.clearTimer, graceMs: 60_000 } })
    }

    it('关窗后无任务 / scheduler / Monitor、会话都不忙：宽限期后自动关闭，时间线留事件', async () => {
      controller.dispose()
      controller = makeIdle()
      await controller.openProject(1, 'alpha')
      const ctx = controller.contexts.get('alpha')
      controller.windowClosed(1)
      await waitFor(() => expect(idleClock.pending()).toBeGreaterThan(0))
      expect(controller.backgroundProjects()).toEqual(['alpha'])
      idleClock.advance(60_000)
      await waitFor(() => expect(controller.contexts.has('alpha')).toBe(false))
      expect(stopped.length).toBeGreaterThan(0)
      const events = await ctx?.events.list()
      expect(events?.some((e) => e.text.includes('在后台已无任务、scheduler、Monitor，已自动关闭'))).toBe(true)
    })

    it('宽限期内出现新任务：不关闭', async () => {
      controller.dispose()
      controller = makeIdle()
      await controller.openProject(1, 'alpha')
      const ctx = controller.contexts.get('alpha')
      controller.windowClosed(1)
      await waitFor(() => expect(idleClock.pending()).toBeGreaterThan(0))
      await ctx?.board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
      idleClock.advance(60_000)
      await new Promise((r) => setImmediate(r))
      expect(controller.contexts.has('alpha')).toBe(true)
      expect(stopped).toEqual([])
    })
  })

  it('停止项目：有忙碌 agent 时确认；确认后停止全部 agent、停用项目、关闭窗口', async () => {
    const closed: number[] = []
    host.closeWindow = (id) => void closed.push(id)
    try {
      alive = alive.map((a) => (a.name === 'alpha-worker-1' ? { ...a, status: 'busy' as const } : a))
      await controller.openProject(1, 'alpha')
      confirmAnswer = false
      expect(await controller.stopProjectAndClose(1, 'alpha')).toEqual({ ok: false, cancelled: true })
      expect(stopped).toEqual([])
      expect(closed).toEqual([])
      confirmAnswer = true
      const r = await controller.stopProjectAndClose(1, 'alpha')
      expect(r.ok).toBe(true)
      expect(confirms.at(-1)).toContain('alpha')
      expect(stopped.length).toBeGreaterThan(0)
      expect(closed).toEqual([1])
      expect(controller.listStartedProjects()).toEqual([])
      expect(controller.backgroundProjects()).toEqual([])
    } finally {
      delete host.closeWindow
    }
  })

  it('后台项目也能停止项目（总览 / 菜单，没有窗口）：停止后从后台列表消失', async () => {
    await controller.openProject(1, 'alpha')
    controller.windowClosed(1)
    const r = await controller.stopProjectAndClose(undefined, 'alpha')
    expect(r.ok).toBe(true)
    expect(stopped.length).toBeGreaterThan(0)
    expect(controller.backgroundProjects()).toEqual([])
    expect(bgPushes().at(-1)).toEqual([])
  })

  it('退出时后台项目计入关闭信息（Cmd+Q 确认框）', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    controller.windowClosed(1)
    const infos = await controller.backgroundCloseInfos()
    expect(infos.map((i) => [i.slug, i.windowId])).toEqual([['alpha', undefined]])
    await controller.stopProjectBySlug('alpha')
    expect(stopped.some((id) => id.includes('alpha'))).toBe(true)
  })
})

describe('state.json 持久化与恢复', () => {
  it('记录各窗口打开的项目', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await waitFor(async () => expect(await readState()).toEqual({ openProjects: ['alpha', 'beta'], lastProject: 'beta' }))
    controller.windowClosed(1)
    // 关窗后 alpha 在后台继续运行（D-57），记入 backgroundProjects
    await waitFor(async () => expect(await readState()).toEqual({ openProjects: ['beta'], lastProject: 'beta', backgroundProjects: ['alpha'] }))
  })

  it('全部窗口关闭后恢复最后一个项目', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await controller.stopProjectAndClose(2, 'beta')
    await controller.stopProjectAndClose(1, 'alpha')
    await waitFor(async () => expect(await readState()).toEqual({ openProjects: [], lastProject: undefined }))
    await controller.openProject(1, 'beta')
    controller.windowClosed(1)
    await waitFor(async () => expect(await readState()).toMatchObject({ openProjects: [], lastProject: 'beta' }))
    await expect(makeController().projectsToRestore()).resolves.toEqual(['beta'])
  })

  it('后台运行的项目（D-57）重启后以后台方式恢复：不为它开窗口，backgroundToRestore 返回它', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    controller.windowClosed(1)
    controller.windowClosed(2)
    await waitFor(async () => expect(await readState()).toEqual({ openProjects: [], lastProject: 'beta', backgroundProjects: ['alpha', 'beta'] }))
    const next = makeController()
    await expect(next.windowsToRestore()).resolves.toEqual([]) // lastProject 在后台恢复，不再为它开窗口
    await expect(next.backgroundToRestore()).resolves.toEqual(['alpha', 'beta'])
    await next.startInBackground('alpha')
    expect(next.backgroundProjects()).toEqual(['alpha'])
    expect(next.listStartedProjects()).toEqual(['alpha'])
    next.dispose()
  })

  it('退出过程中窗口逐个关闭不会改写 state.json', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await waitFor(async () => expect(await readState()).toEqual({ openProjects: ['alpha', 'beta'], lastProject: 'beta' }))
    controller.prepareQuit()
    controller.windowClosed(1)
    controller.windowClosed(2)
    await new Promise((r) => setTimeout(r, 50))
    expect(await readState()).toEqual({ openProjects: ['alpha', 'beta'], lastProject: 'beta' })
    await expect(makeController().projectsToRestore()).resolves.toEqual(['alpha', 'beta'])
  })

  const geo = (x: number) => ({ bounds: { x, y: 40, width: 1000, height: 700 }, isMaximized: false, isFullScreen: false, displayId: 1 })

  it('窗口几何信息写入 state.json 的 windows（按前后顺序，最后一个在最前），关闭的项目窗口被移除；没有上报几何时不写 windows', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await waitFor(async () => expect(await readState()).not.toHaveProperty('windows'))
    controller.setWindowGeometry(1, geo(10))
    controller.setWindowGeometry(2, geo(20))
    controller.setWindowGeometry(3, geo(30)) // 没有项目的空窗口
    controller.noteWindowFocus(2)
    controller.noteWindowFocus(3)
    controller.noteWindowFocus(1) // 窗口 1 在最前
    controller.setWindowGeometry(1, geo(11))
    await waitFor(async () =>
      expect((await readState() as { windows: Array<{ slug: string | null; bounds: { x: number } }> }).windows.map((w) => [w.slug, w.bounds.x])).toEqual([
        ['beta', 20],
        [null, 30],
        ['alpha', 11]
      ])
    )
    controller.forgetWindow(1)
    controller.windowClosed(1)
    await waitFor(async () =>
      expect((await readState() as { windows: Array<{ slug: string | null }> }).windows.map((w) => w.slug)).toEqual(['beta', null])
    )
  })

  it('状态窗口（TK-73）：位置 / 大小单独存入 state.json，不混进项目窗口；重启后可读回', async () => {
    const geo = { bounds: { x: 10, y: 20, width: 1000, height: 700 }, isMaximized: false, isFullScreen: false, displayId: 2 }
    controller.setCostWindowGeometry(geo)
    await controller.saveWindowStateNow()
    const state = (await readState()) as { costWindow?: unknown; windows?: unknown }
    expect(state.costWindow).toEqual(geo)
    expect(state.windows).toBeUndefined()
    controller.dispose()
    controller = makeController()
    await expect(controller.costWindowToRestore()).resolves.toEqual(geo)
    await expect(controller.windowsToRestore()).resolves.toEqual([])
    await writeFile(stateFile(), '{oops')
    await expect(controller.costWindowToRestore()).resolves.toBeUndefined()
  })

  it('状态窗口：openCostWindow 交给宿主；点击任务号在对应项目窗口打开详情（已打开则聚焦，未打开则新建窗口并暂存引用）', async () => {
    const opened: number[] = []
    host.openCostWindow = () => void opened.push(1)
    controller.openCostWindow()
    delete host.openCostWindow
    expect(opened).toEqual([1])
    await controller.openProject(1, 'alpha')
    sent = []
    focused.length = 0
    await controller.openTaskInProject('alpha', 'TK-5')
    expect(focused).toContain(1)
    expect(sentTo(1, IPC_PUSH.openDetail)[0].args).toEqual(['TK-5'])
    await expect(controller.openTaskInProject('Bad Slug', 'TK-1')).rejects.toThrow()
  })

  it('windowsToRestore：按 state.json 的 windows 恢复位置与项目；旧格式按项目各开一个窗口；没有文件时为空', async () => {
    await expect(controller.windowsToRestore()).resolves.toEqual([])
    await writeFile(stateFile(), JSON.stringify({ openProjects: ['alpha', 'beta'], lastProject: 'beta' }))
    await expect(controller.windowsToRestore()).resolves.toEqual([{ slug: 'alpha' }, { slug: 'beta' }])
    await writeFile(stateFile(), JSON.stringify({ lastProject: 'alpha' }))
    await expect(controller.windowsToRestore()).resolves.toEqual([{ slug: 'alpha' }])
    const w = { slug: 'beta', bounds: { x: 1, y: 2, width: 800, height: 600 }, isMaximized: true, isFullScreen: false, displayId: 7 }
    await writeFile(stateFile(), JSON.stringify({ openProjects: ['beta'], windows: [w, { ...w, slug: null }] }))
    await expect(controller.windowsToRestore()).resolves.toEqual([
      { slug: 'beta', geometry: { bounds: w.bounds, isMaximized: true, isFullScreen: false, displayId: 7 } },
      { slug: null, geometry: { bounds: w.bounds, isMaximized: true, isFullScreen: false, displayId: 7 } }
    ])
  })

  it('重启保存：saveWindowStateNow 等待写盘完成；退出标记后不再改写', async () => {
    await controller.openProject(1, 'alpha')
    controller.setWindowGeometry(1, geo(5))
    await controller.saveWindowStateNow()
    expect(((await readState()) as { windows: unknown[] }).windows).toHaveLength(1)
  })

  it('未能停止的会话：recordUnstopped 写入 state.json，下次启动提示一次并清除', async () => {
    await controller.recordUnstopped(['alpha-worker-1', 'alpha-reviewer'])
    expect(((await readState()) as { unstopped: string[] }).unstopped).toEqual(['alpha-worker-1', 'alpha-reviewer'])
    const next = makeController()
    broadcasts = []
    await next.windowsToRestore()
    expect(broadcasts.some((b) => String(b.args[0]).includes('未能停止') && String(b.args[0]).includes('alpha-worker-1'))).toBe(true)
    await waitFor(async () => expect(await readState()).not.toHaveProperty('unstopped'))
    next.dispose()
  })

  it('兼容旧的 { lastProject } 格式；没有 state.json 时不恢复任何项目', async () => {
    await expect(controller.projectsToRestore()).resolves.toEqual([])
    await writeFile(stateFile(), JSON.stringify({ lastProject: 'alpha' }))
    await expect(controller.projectsToRestore()).resolves.toEqual(['alpha'])
  })

  it('启动恢复不等会话拉起（TK-227）：离线会话在后台启动，ready 先到；休眠 / 手动停止的会话不拉起', async () => {
    // 让 alpha 的 worker-1 / reviewer 不在线：worker-1 记录为休眠，reviewer 记录为手动停止，architect 普通离线
    const own = (role: string): string => `alpha-${role}`
    alive = alive.filter((a) => ![own('worker-1'), own('reviewer'), own('architect')].includes(a.name ?? ''))
    const file = join(paths.projectDir('alpha'), 'sessions.json')
    const recs = JSON.parse(await readFile(file, 'utf8')) as Record<string, { restState?: string }>
    recs[own('worker-1')] = { ...recs[own('worker-1')], restState: 'dormant' }
    recs[own('reviewer')] = { ...recs[own('reviewer')], restState: 'stopped' }
    await writeFile(file, JSON.stringify(recs))
    let release: () => void = () => undefined
    startGate = new Promise<void>((r) => {
      release = r
    })
    started.length = 0
    await controller.restoreProject(1, 'alpha') // 不等 startGate：能返回就说明 ready 没被阻塞
    expect(started).toEqual([])
    expect(sent.some((m) => m.windowId === 1 && m.channel === IPC_PUSH.loadingStage && (m.args[0] as { stage?: string }).stage === 'ready')).toBe(true)
    release()
    await waitFor(() => expect(started.map((s) => s.name)).toEqual([own('architect')]))
    const roles = (await controller.getSessions(1)).map((s) => [s.role, s.status])
    expect(roles).toContainEqual(['worker-1', 'dormant'])
    expect(roles).toContainEqual(['reviewer', 'offline'])
  })

  it('restoreProject 在指定窗口打开项目，失败只上报', async () => {
    await controller.restoreProject(1, 'alpha')
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    await controller.restoreProject(2, 'nope')
    expect(broadcasts.some((b) => String(b.args[0]).includes('恢复项目 nope 失败'))).toBe(true)
  })
})

describe('worker 配置：新增 / 修改 / 删除 (C3)', () => {
  const store = (): ProjectStore => new ProjectStore(paths)
  const mcp = (slug: string, role: string) => controller.resolveMcp(slug, `${slug}-${role}`, `tok-${slug}-${role}`)

  it('未绑定项目的窗口不能增删改 worker', async () => {
    await expect(controller.addWorker(1, { model: 'sonnet', modelProvider: 'claude-official' })).rejects.toThrow('此窗口尚未打开项目')
    await expect(controller.removeWorker(1, 'worker-1')).rejects.toThrow('此窗口尚未打开项目')
  })

  it('addWorker 分配下一个编号 w-2（D-56）：写配置（编号、自动显示名、nextWorkerId）、刷新全部提示词、创建 worktree、启动会话', async () => {
    await controller.openProject(1, 'alpha')
    sent = []
    const r = await controller.addWorker(1, { model: 'haiku', modelProvider: 'claude-official' })
    expect(r).toEqual({ role: 'w-2' })
    // 配置
    const cfg = await store().get('alpha')
    expect(cfg?.sessions.map((s) => s.role)).toEqual([...ROLES, 'w-2'])
    expect(cfg?.sessions.at(-1)).toEqual({ role: 'w-2', model: 'haiku', cwd: 'worktree', modelProvider: 'claude-official', kind: 'worker', workerId: 2, displayName: 'W-HAIKU-1' })
    expect(cfg?.nextWorkerId).toBe(3)
    // worktree 与会话启动
    expect(worktrees).toContain('/wt/w-2')
    expect(started).toEqual([{ name: 'alpha-w-2', model: 'haiku' }])
    // 其他会话的提示词不内嵌名单（不含新 worker 的名字），新 worker 有自己的提示词
    const reviewerPrompt = await readFile(join(paths.projectDir('alpha'), 'prompts', 'reviewer.md'), 'utf8')
    expect(reviewerPrompt).not.toContain('alpha-w-2')
    const workerPrompt = await readFile(join(paths.projectDir('alpha'), 'prompts', 'w-2.md'), 'utf8')
    expect(workerPrompt).toContain('`alpha-w-2`')
    // 本窗口看到新会话与新配置；另一个项目的窗口不受影响
    expect((await controller.getSessions(1)).map((s) => s.role)).toContain('w-2')
    expect((sentTo(1, IPC_PUSH.projectChanged).at(-1)?.args[0] as ProjectConfig).sessions).toHaveLength(ROLES.length + 1)
    expect((await controller.getCurrentProject(1))?.sessions).toHaveLength(ROLES.length + 1)
    // 再加一个继续递增
    expect((await controller.addWorker(1, { model: 'opus', modelProvider: 'claude-official' })).role).toBe('w-3')
    // 删除后编号不复用
    await controller.removeWorker(1, 'w-3')
    expect((await controller.addWorker(1, { model: 'opus', modelProvider: 'claude-official' })).role).toBe('w-4')
  })

  it('TK-217：新增 / 修改会话用非预设模型时记入"用过的自定义模型"，预设不记；首次补齐从已有项目收集', async () => {
    const savedModels = async (): Promise<string[] | undefined> =>
      (JSON.parse(await readFile(join(paths.dataDir, 'settings.json'), 'utf8')) as { recentCustomModels?: string[] }).recentCustomModels
    // 首次补齐：已有项目（seedProject）的模型全是预设 → 落盘空数组（标记已初始化）
    await controller.settingsOps.backfillRecentCustomModels()
    expect(await savedModels()).toEqual([])
    // addWorker 自定义模型 → 记录（fire-and-forget，waitFor 落盘）
    await controller.openProject(1, 'alpha')
    await controller.addWorker(1, { model: 'glm-4.7', modelProvider: 'claude-official' })
    await waitFor(async () => expect(await savedModels()).toEqual(['glm-4.7']))
    // 预设不记
    await controller.addWorker(1, { model: 'haiku', modelProvider: 'claude-official' })
    expect(await savedModels()).toEqual(['glm-4.7'])
    // updateSession 改模型 → 记录，最近使用的在前
    await controller.updateSession(1, 'w-2', { model: 'glm-5.3-flash[1m]' })
    await waitFor(async () => expect(await savedModels()).toEqual(['glm-5.3-flash[1m]', 'glm-4.7']))
  })

  it('addWorker 新增的 worker 与内置会话一样：登录 shell 环境注入、按版本区分的分支名、worktree 不锁分支、首启用初始提示 (C2/I4/C1)', async () => {
    controller.dispose()
    controller = makeController({
      baseEnv: { HOME: '/h', PATH: '/login/bin:/usr/bin', LANG: 'zh_CN.UTF-8', HTTPS_PROXY: 'http://proxy:8080' }
    })
    await controller.openProject(1, 'alpha')
    await controller.addWorker(1, { model: 'haiku', modelProvider: 'claude-official', name: 'ui-worker' })
    // name 是显示名（D-56）：内部角色名仍为 w-<编号>
    // 分支名来自 AppPaths.worktreeBranch（dev 版为 <slug>-dev/<role>），新增 worker 与删除时一致
    expect(worktreeCalls.filter((c) => c.role === 'w-2').map((c) => c.branch)).toEqual([
      paths.worktreeBranch('alpha', 'w-2'),
      paths.worktreeBranch('alpha', 'w-2')
    ])
    // agent 的 worktree 可能已切到任务分支：不要求检出指定分支
    expect(ensureCalls.filter((c) => c.dir === '/wt/w-2').every((c) => c.requireBranch === false)).toBe(true)
    const spec = startSpecs.find((x) => x.name === 'alpha-w-2')
    expect(spec?.sessionEnv).toEqual({ PATH: '/login/bin:/usr/bin', LANG: 'zh_CN.UTF-8', HTTPS_PROXY: 'http://proxy:8080' })
    expect(spec?.initialPrompt).toContain('session_hello')
    expect(spec?.initialPrompt).not.toContain('会话已恢复')
    await controller.removeWorker(1, 'w-2')
  })

  it('addWorker + worktreeSetup：新建 worktree 后执行钩子；失败不阻止启动，会话标"初始化失败"并写 error 事件；可手动重跑', async () => {
    const calls: Array<{ cwd: string; command: string }> = []
    let fail = true
    controller = makeController({
      worktreeSetup: async (o) => {
        calls.push({ cwd: o.cwd, command: o.command })
        return fail ? { ok: false, logFile: '/logs/x.log', error: '退出码 1', timedOut: false } : { ok: true, logFile: '/logs/y.log' }
      }
    })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { worktreeSetup: { command: './scripts/bootstrap.sh' } })
    await controller.addWorker(1, { model: 'haiku', modelProvider: 'claude-official' })
    expect(calls).toEqual([{ cwd: '/wt/w-2', command: './scripts/bootstrap.sh' }])
    // 会话照常启动，但标记初始化失败
    expect(started).toEqual([{ name: 'alpha-w-2', model: 'haiku' }])
    expect((await controller.getSessions(1)).find((s) => s.role === 'w-2')?.setupError).toBe('退出码 1')
    const evs = await controller.listEvents(1)
    expect(evs.some((e) => e.kind === 'error' && e.ref === 'alpha-w-2' && e.text.includes('worktree 初始化失败'))).toBe(true)
    // 手动重跑成功后清除标记
    fail = false
    expect(await controller.rerunWorktreeSetup(1, 'w-2')).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
    expect((await controller.getSessions(1)).find((s) => s.role === 'w-2')?.setupError).toBeUndefined()
    // triage 现在的工作目录是主工作目录（TK-49）：可以重跑初始化
    expect(await controller.rerunWorktreeSetup(1, 'triage')).toEqual({ ok: true })
    // 使用仓库目录的会话没有 worktree 可初始化
    await expect(controller.rerunWorktreeSetup(1, 'architect')).rejects.toThrow('没有 worktree')
  })

  it('updateProjectSettings：改名称 / 目标 / 初始化命令并持久化，null 清除命令；非法命令被拒绝', async () => {
    await controller.openProject(1, 'alpha')
    const saved = await controller.updateProjectSettings(1, { name: '新名字', goal: '新目标', worktreeSetup: { command: './b.sh', timeoutSec: 60 } })
    expect(saved).toMatchObject({ name: '新名字', goal: '新目标', worktreeSetup: { command: './b.sh', timeoutSec: 60 } })
    expect((await store().get('alpha'))?.worktreeSetup).toEqual({ command: './b.sh', timeoutSec: 60 })
    expect((sentTo(1, IPC_PUSH.projectChanged).at(-1)?.args[0] as ProjectConfig).name).toBe('新名字')
    // 提示词里的目标随之更新
    expect(await readFile(join(paths.projectDir('alpha'), 'prompts', 'architect.md'), 'utf8')).toContain('新目标')
    await expect(controller.updateProjectSettings(1, { worktreeSetup: { command: 'a\nb' } })).rejects.toThrow('单行')
    expect((await controller.updateProjectSettings(1, { worktreeSetup: null })).worktreeSetup).toBeUndefined()
    expect((await store().get('alpha'))?.worktreeSetup).toBeUndefined()
  })

  it('updateProjectSettings：附加提示词写入配置并刷新提示词文件；非法键被拒绝；空值清除', async () => {
    await controller.openProject(1, 'alpha')
    const saved = await controller.updateProjectSettings(1, { extraPrompts: { reviewer: '合并按子仓库分别 merge --no-ff', common: '  ' } })
    expect(saved.extraPrompts).toEqual({ reviewer: '合并按子仓库分别 merge --no-ff' })
    expect((await store().get('alpha'))?.extraPrompts).toEqual({ reviewer: '合并按子仓库分别 merge --no-ff' })
    const reviewer = await readFile(join(paths.projectDir('alpha'), 'prompts', 'reviewer.md'), 'utf8')
    expect(reviewer).toContain('## 本项目约定')
    expect(reviewer).toContain('合并按子仓库分别 merge --no-ff')
    expect(await readFile(join(paths.projectDir('alpha'), 'prompts', 'architect.md'), 'utf8')).not.toContain('## 本项目约定')
    await expect(controller.updateProjectSettings(1, { extraPrompts: { 'Bad Key': 'x' } })).rejects.toThrow('不合法')
    expect((await controller.updateProjectSettings(1, { extraPrompts: null })).extraPrompts).toBeUndefined()
    expect(await readFile(join(paths.projectDir('alpha'), 'prompts', 'reviewer.md'), 'utf8')).not.toContain('## 本项目约定')
  })

  it('新会话不能用合并目录的名字 merge，配置不变', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = controller.contexts.get('alpha')
    if (!ctx) throw new Error('no ctx')
    const before = ctx.cfg.sessions.length
    await expect(controller.createMonitorSession(ctx, 'merge')).rejects.toThrow('merge 是保留名')
    expect(ctx.cfg.sessions).toHaveLength(before)
  })

  it('addWorker 拒绝未知 Model Provider，且不改配置', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.addWorker(1, { model: 'sonnet', modelProvider: 'nope' })).rejects.toThrow('未知的 Model Provider')
    expect((await store().get('alpha'))?.sessions).toHaveLength(ROLES.length)
  })

  it('addWorker 创建 worktree 失败时不写配置', async () => {
    await controller.openProject(1, 'alpha')
    const c2 = new AppController({
      paths,
      settings: { claudePath: '/bin/claude' },
      host,
      spawnPty: () => {
        throw new Error('no pty')
      },
      cli: { start: () => Promise.reject(new Error('x')), stop: () => Promise.resolve(), listAlive: () => Promise.resolve([...alive]) },
      session: {
        pollMs: 3_600_000,
        git: {
          resolveSessionCwd: () => Promise.resolve({ dir: '/wt/x' }),
          ensureWorktree: () => Promise.reject(new Error('worktree 创建失败'))
        },
        ensureTrusted: () => Promise.resolve()
      }
    })
    existing.add(9)
    await c2.openProject(9, 'beta')
    await expect(c2.addWorker(9, { model: 'sonnet', modelProvider: 'claude-official' })).rejects.toThrow('worktree 创建失败')
    expect((await store().get('beta'))?.sessions).toHaveLength(ROLES.length)
    c2.dispose()
  })

  it('updateSession 写配置；会话运行中提示重启后生效，重启后用新模型', async () => {
    await controller.openProject(1, 'alpha')
    const r = await controller.updateSession(1, 'worker-1', { model: 'opus' })
    expect(r).toEqual({ running: true })
    expect((await store().get('alpha'))?.sessions.find((s) => s.role === 'worker-1')?.model).toBe('opus')
    expect((await controller.getSessions(1)).find((s) => s.role === 'worker-1')?.model).toBe('opus')
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started).toEqual([{ name: 'alpha-worker-1', model: 'opus' }])
    await expect(controller.updateSession(1, 'ghost', { model: 'x' })).rejects.toThrow('不属于当前项目')
  })

  it('改模型 / Model Provider 置位 freshOnNextStart 并写时间线事件；改档位 / context 上限不置位（TK-218）', async () => {
    await controller.openProject(1, 'alpha')
    const flagged = async (): Promise<boolean | undefined> => {
      const all = JSON.parse(await readFile(join(paths.projectDir('alpha'), 'sessions.json'), 'utf8')) as Record<string, { freshOnNextStart?: boolean }>
      return all['alpha-worker-1']?.freshOnNextStart
    }
    await controller.updateSession(1, 'worker-1', { tier: 'H' })
    await controller.updateSession(1, 'worker-1', { contextLimit: 300_000 })
    expect(await flagged()).toBeUndefined()
    await controller.updateSession(1, 'worker-1', { model: 'haiku' })
    expect(await flagged()).toBe(true)
    expect((await controller.listEvents(1)).some((e) => e.kind === 'session_status' && e.text.includes('alpha-worker-1 模型已改为 haiku，下次启动以新会话启动'))).toBe(true)
  })

  it('会话 contextLimit（TK-95）：校验范围与模型窗口、写配置、重启后带入启动参数；null 清除', async () => {
    await controller.openProject(1, 'alpha')
    const cfgOf = async () => (await store().get('alpha'))?.sessions.find((s) => s.role === 'worker-1')
    await expect(controller.updateSession(1, 'worker-1', { contextLimit: 50_000 })).rejects.toThrow('不能低于 100k')
    await expect(controller.updateSession(1, 'worker-1', { contextLimit: 2_000_000 })).rejects.toThrow('模型窗口')
    expect((await cfgOf())?.contextLimit).toBeUndefined()
    // 官方模型窗口 1M：400k 合法
    expect(await controller.updateSession(1, 'worker-1', { contextLimit: 400_000 })).toEqual({ running: true })
    expect((await cfgOf())?.contextLimit).toBe(400_000)
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(startSpecs.at(-1)).toMatchObject({ name: 'alpha-worker-1', contextLimit: 400_000 })
    // 改模型时已有上限要按新模型窗口校验：第三方模型（200k）下 400k 不合法
    await expect(controller.updateSession(1, 'worker-1', { model: 'glm-5.3' })).rejects.toThrow('模型窗口')
    await controller.updateSession(1, 'worker-1', { contextLimit: null })
    expect((await cfgOf())?.contextLimit).toBeUndefined()
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(startSpecs.at(-1)?.contextLimit).toBeUndefined()
  })

  it('removeWorker 有未完成任务时拒绝并列出任务', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = await mcp('alpha', 'worker-1')
    const t = await ctx?.board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'x' })
    await dispatchSettled(ctx?.board, t?.id ?? '')
    await ctx?.board.claimTask(t?.id ?? '', 'alpha-worker-1', 'task/x')
    await expect(controller.removeWorker(1, 'worker-1')).rejects.toThrow(`${t?.id}（in_progress）`)
    expect((await store().get('alpha'))?.sessions.map((s) => s.role)).toContain('worker-1')
    expect(stopped).toEqual([])
  })

  it('removeWorker 无任务：停止会话、删配置与提示词、保留 worktree，令牌失效', async () => {
    await controller.openProject(1, 'alpha')
    await controller.addWorker(1, { model: 'sonnet', modelProvider: 'claude-official' })
    // 新会话的令牌由启动流程生成并写入 sessions.json
    const records = JSON.parse(await readFile(join(paths.projectDir('alpha'), 'sessions.json'), 'utf8')) as Record<string, { token: string }>
    const token = records['alpha-w-2']?.token ?? ''
    expect(token).not.toBe('')
    expect(await controller.resolveMcp('alpha', 'alpha-w-2', token)).toBeDefined()
    const r = await controller.removeWorker(1, 'w-2')
    expect(r).toEqual({ worktree: '/wt/w-2' })
    expect(stopped).toEqual(['bg-alpha-w-2'])
    expect((await store().get('alpha'))?.sessions.map((s) => s.role)).toEqual(ROLES)
    expect((await controller.getSessions(1)).map((s) => s.role)).not.toContain('w-2')
    const reviewerPrompt = await readFile(join(paths.projectDir('alpha'), 'prompts', 'reviewer.md'), 'utf8')
    expect(reviewerPrompt).not.toContain('alpha-w-2')
    await expect(readFile(join(paths.projectDir('alpha'), 'prompts', 'w-2.md'), 'utf8')).rejects.toThrow()
    expect(await controller.resolveMcp('alpha', 'alpha-w-2', token)).toBeUndefined()
  })

  it('removeWorker 只能删除 worker-N', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.removeWorker(1, 'reviewer')).rejects.toThrow('只能删除 worker，不能删除 reviewer')
    await expect(controller.removeWorker(1, 'worker-9')).rejects.toThrow('不属于当前项目')
  })

  it('显示名 + 档位（D-56）：name 作为显示名，内部角色 / 会话 / worktree 用 w-<编号>，配置记录档位', async () => {
    await controller.openProject(1, 'alpha')
    const r = await controller.addWorker(1, { model: 'sonnet', modelProvider: 'claude-official', name: '前端小王', tier: 'H' })
    expect(r).toEqual({ role: 'w-2' })
    expect(worktrees).toContain('/wt/w-2')
    expect(started).toEqual([{ name: 'alpha-w-2', model: 'sonnet' }])
    const cfg = await store().get('alpha')
    expect(cfg?.sessions.at(-1)).toEqual({ role: 'w-2', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', kind: 'worker', workerId: 2, displayName: '前端小王', tier: 'H' })
    const own = await readFile(join(paths.projectDir('alpha'), 'prompts', 'w-2.md'), 'utf8')
    expect(own).toContain('# 角色：worker')
    expect(own).toContain('**W-2（前端小王）**')
    // 改名：唯一性校验、写事件；编号与会话名不变
    await expect(controller.updateSession(1, 'w-2', { displayName: 'w-h-1' })).rejects.toThrow('已被')
    await controller.updateSession(1, 'w-2', { displayName: 'UI' })
    expect((await store().get('alpha'))?.sessions.at(-1)).toMatchObject({ role: 'w-2', workerId: 2, displayName: 'UI' })
    expect((await controller.listEvents(1)).some((e) => e.text.includes('W-2 显示名：前端小王 → UI'))).toBe(true)
    await expect(controller.updateSession(1, 'reviewer', { displayName: 'R' })).rejects.toThrow('没有编号')
    expect(await controller.removeWorker(1, 'w-2')).toEqual({ worktree: '/wt/w-2' })
  })

  it('显示名校验：重名（大小写不敏感）、W-n 形式、控制字符都拒绝且不改配置；中文与特殊字符允许', async () => {
    await controller.openProject(1, 'alpha')
    for (const [name, msg] of [
      ['w-h-1', '已被'],
      ['architect', '已被'],
      ['W-7', '编号引用'],
      ['a\nb', '控制字符']
    ] as const) {
      await expect(controller.addWorker(1, { model: 'sonnet', modelProvider: 'claude-official', name })).rejects.toThrow(msg)
    }
    expect((await store().get('alpha'))?.sessions).toHaveLength(ROLES.length)
    await controller.addWorker(1, { model: 'sonnet', modelProvider: 'claude-official', name: '前端 (小王)|#1' })
    expect((await store().get('alpha'))?.sessions.at(-1)?.displayName).toBe('前端 (小王)|#1')
  })

  it('updateSession 可改档位；非 worker 不能设置', async () => {
    await controller.openProject(1, 'alpha')
    const r = await controller.updateSession(1, 'worker-1', { tier: 'L' })
    expect(r).toEqual({ running: true })
    expect((await store().get('alpha'))?.sessions.find((s) => s.role === 'worker-1')?.tier).toBe('L')
    await expect(controller.updateSession(1, 'reviewer', { tier: 'H' })).rejects.toThrow('不是 worker')
  })

  it('restartAllSessions 逐个重启全部会话', async () => {
    await controller.openProject(1, 'alpha')
    await controller.restartAllSessions(1)
    expect(started.map((s) => s.name).sort()).toEqual(ROLES.map((r) => `alpha-${r}`).sort())
  })
})

describe('任务每天时段（TK-103）', () => {
  const MIN = 60_000
  const tm = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-worker-1:'))
  const board = async () => (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect'))?.board
  /** 一个本机时区 12:00 的时刻（窗口 18:00-09:00 之外）与 19:00（窗口之内） */
  const noon = new Date(2026, 10, 17, 12, 0, 0).getTime()
  const evening = new Date(2026, 10, 17, 19, 0, 0).getTime()
  // 固定系统日期为 noon（窗口之外）：否则在真实时间落进 18:00-09:00 时，后台调度会用真实时钟自动派单，与用例抢跑
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(noon)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  async function setup(): Promise<string> {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    ptyData.get('bg-alpha-worker-1')?.('\x1b[?2004h')
    const b = await board()
    const t = await b?.createTask({ title: '压测', body: 'b', priority: 'P2', createdBy: 'alpha-architect', schedule: { window: '18:00-09:00' } })
    await dispatchSettled(b, t?.id ?? '')
    await b?.claimTask(t?.id ?? '', 'alpha-worker-1', 'task/x')
    return t?.id ?? ''
  }

  it('窗口结束时注入暂停通知给负责人一次；窗口内不打扰；review 状态不处理', async () => {
    const id = await setup()
    await controller.checkSchedules(evening) // 窗口内
    expect(tm().some((w) => w.includes('每天时段已结束'))).toBe(false)
    await controller.checkSchedules(noon) // 窗口已结束
    await vi.waitFor(() => expect(tm().filter((w) => w.includes(`${id} 的每天时段已结束（18:00–09:00）`))).toHaveLength(1))
    await controller.checkSchedules(noon + MIN) // 不重复
    expect(tm().filter((w) => w.includes('每天时段已结束'))).toHaveLength(1)
    await vi.waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.ref === id && e.text.includes('每天时段已结束'))).toBe(true))

    // review 中的任务：不处理
    const b = await board()
    await b?.updateTask(id, 'alpha-worker-1', { status: 'review' })
    ptyWrites = []
    await controller.checkSchedules(noon + 30 * MIN)
    expect(tm()).toEqual([])
  })

  it('通知 10 分钟后仍是 in_progress：写一条告警事件（不强制终止），只告警一次；释放后清除记录', async () => {
    const id = await setup()
    await controller.checkSchedules(noon)
    await controller.checkSchedules(noon + 9 * MIN)
    const warns = async (): Promise<string[]> => (await controller.listEvents(1)).filter((e) => (e.kind === 'error' || e.kind === 'notice') && e.text.includes('每天时段已结束仍在执行')).map((e) => e.text)
    expect(await warns()).toEqual([])
    await controller.checkSchedules(noon + 11 * MIN)
    await vi.waitFor(async () => expect(await warns()).toHaveLength(1))
    expect((await warns())[0]).toContain(id)
    await controller.checkSchedules(noon + 40 * MIN)
    expect(await warns()).toHaveLength(1)
    // 释放后记录清除：下个窗口结束时重新通知
    const b = await board()
    await b?.updateTask(id, 'alpha-worker-1', { status: 'todo', note: '窗口结束，释放' })
    await controller.checkSchedules(noon + 50 * MIN)
    await dispatchSettled(b, id)
    await b?.claimTask(id, 'alpha-worker-1', 'task/x')
    ptyWrites = []
    await controller.checkSchedules(noon + 60 * MIN)
    await vi.waitFor(() => expect(tm().some((w) => w.includes('每天时段已结束'))).toBe(true))
  })
})

describe('会话版本含 MCP 工具定义版本（TK-106）', () => {
  const recordVersion = async (): Promise<string | undefined> => {
    const rec = JSON.parse(await readFile(join(paths.projectDir('alpha'), 'sessions.json'), 'utf8')) as Record<string, { promptVersion?: string }>
    return rec['alpha-worker-1']?.promptVersion
  }

  it('启动时记录的版本 = 提示词哈希 + 工具版本；工具版本变化后重启记录随之变化（落后的会话会被标为需重启）', async () => {
    controller.dispose()
    controller = makeController({ toolsVersion: async () => 'tools-v1' })
    controller.windowClosed(1)
    await controller.openProject(1, 'alpha')
    await controller.restartAllSessions(1)
    expect(await recordVersion()).toMatch(/^[0-9a-f]+\+tools-v1$/)

    controller.dispose()
    controller = makeController({ toolsVersion: async () => 'tools-v2' })
    controller.windowClosed(1)
    await controller.openProject(1, 'alpha')
    await controller.restartAllSessions(1)
    expect(await recordVersion()).toMatch(/^[0-9a-f]+\+tools-v2$/)
  })
})

describe('每天时段用例不依赖真实时钟（TK-234）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // 系统时间落在窗口边界两侧：派单引擎读的是注入的时钟，不会抢在测试之前把窗口内的任务派走
  it.each(['08:59', '09:00', '17:59', '18:00', '23:00'])('系统时间 %s：带 18:00–09:00 时段的任务保持 todo，可手动派单并认领', async (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 17, h, m, 0))
    await controller.openProject(1, 'alpha')
    const b = (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect'))?.board
    const t = await b?.createTask({ title: '压测', body: 'b', priority: 'P2', createdBy: 'alpha-architect', schedule: { window: '18:00-09:00' } })
    await controller.checkDispatch() // 用注入的时钟（窗口外）：任务被时段挡住，不会被派走
    expect((await b?.getTask(t?.id ?? ''))?.status).toBe('todo')
    // 派单时间（dispatchedAt）取系统时钟，而派单引擎的“2 分钟未确认则收回”比较的是注入的时钟（FIXED_NOW，12:00）：
    // 系统时间早于 12:00（08:59 / 09:00）时，引擎一轮就会把刚派出的任务当成超时收回，认领随即失败（TK-274）。
    // 所以手动派单与认领前把系统时钟对齐到注入时钟，两者之差恒为 0。
    vi.setSystemTime(FIXED_NOW)
    await dispatchSettled(b, t?.id ?? '')
    await b?.claimTask(t?.id ?? '', 'alpha-worker-1', 'task/x')
    expect((await b?.getTask(t?.id ?? ''))?.status).toBe('in_progress')
  })
})

describe('任务详情修改每天时段 / notBefore（TK-106）', () => {
  const board = async () => (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect'))?.board
  // 同 TK-103：固定系统日期，避免真实时间落进 18:00-09:00 窗口时被后台自动派单
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 17, 12, 0, 0))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('现在就做（TK-613 / D-150）：每天时段保留、只跳过到下一个窗口开始、写进展；重新设置时段后失效', async () => {
    await controller.openProject(1, 'alpha')
    const b = await board()
    const t = await b?.createTask({ title: 'TK 压测', body: 'b', priority: 'P2', createdBy: 'alpha-architect', schedule: { window: '18:00-09:00' } })
    const id = t?.id ?? ''
    await controller.updateTaskTiming(1, id, { notBefore: new Date(2026, 10, 17, 15, 0).toISOString() })
    await controller.startTaskNow(1, id, [])
    let cur = await b?.getTask(id)
    expect(cur?.notBefore).toBeUndefined()
    expect(cur?.schedule).toEqual({ window: '18:00-09:00', skipUntil: new Date(2026, 10, 17, 18, 0).toISOString() })
    expect(cur?.body).toContain('用户要求现在就做，跳过了：')
    expect(cur?.body).toContain('只跳过这一次：到 2026-11-17 18:00')
    await b?.updateTask(id, 'alpha-architect', { schedule: { window: '18:00-09:00' } })
    cur = await b?.getTask(id)
    expect(cur?.schedule).toEqual({ window: '18:00-09:00' })
  })

  it('设置 / 清除每天时段与 notBefore，写进展与事件（actor=user）；非法窗口报错；非 todo 不能改 notBefore', async () => {
    await controller.openProject(1, 'alpha')
    const b = await board()
    const t = await b?.createTask({ title: 'TK 压测', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    const id = t?.id ?? ''
    const nb = new Date(2026, 10, 17, 18, 0).toISOString()
    await controller.updateTaskTiming(1, id, { schedule: { window: '18:00-09:00' }, notBefore: nb })
    let cur = await b?.getTask(id)
    expect(cur).toMatchObject({ schedule: { window: '18:00-09:00' }, notBefore: nb })
    expect(cur?.body).toContain('user：每天时段 无 → 18:00–09:00')
    expect((await controller.listEvents(1)).some((e) => e.ref === id && e.actor === 'user' && e.text.includes('更新任务'))).toBe(true)
    await controller.updateTaskTiming(1, id, { schedule: null, notBefore: null })
    cur = await b?.getTask(id)
    expect(cur?.schedule).toBeUndefined()
    expect(cur?.notBefore).toBeUndefined()
    expect(cur?.body).toContain('用户解除了定时限制') // D-146
    await expect(controller.updateTaskTiming(1, id, { schedule: { window: 'bad' } })).rejects.toThrow('HH:MM-HH:MM')
    // D-32：app 可能已自动派单；没派就手动派给 worker-1，再由被派的 worker 确认
    await dispatchSettled(b, id)
    await b?.claimTask(id, (await b?.getTask(id))?.assignee ?? 'alpha-worker-1', 'task/x')
    await expect(controller.updateTaskTiming(1, id, { notBefore: nb })).rejects.toThrow('只有 todo')
    await controller.updateTaskTiming(1, id, { schedule: { window: '20:00-06:00' } }) // 执行中的任务仍可改每天时段
    expect((await b?.getTask(id))?.schedule).toEqual({ window: '20:00-06:00' })
  })
})

describe('终端 attach 按需建立（TK-116）', () => {
  const MIN = 60_000
  const attached = (): string[] => controller.ptyHub.attachedNames().sort()
  const roles = ['triage', 'architect', 'worker-1', 'reviewer', 'task-manager']

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('打开项目后没有终端被看：不挂载任何 attach，会话状态识别不受影响', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await new Promise((r) => setTimeout(r, 50))
    expect(attached()).toEqual([])
    expect(ptyData.size).toBe(0)
    // 状态来自 claude agents 轮询，与 attach 无关
    expect((await controller.getSessions(1)).every((x) => x.status === 'idle')).toBe(true)
  })

  it('依次看 5 个会话：除正在看的外最多保留 3 个（LRU），最早的被断开', async () => {
    await controller.openProject(1, 'alpha')
    for (const r of roles) {
      await controller.setTerminalViewed(1, `alpha-${r}`)
      vi.setSystemTime(Date.now() + 1000) // 使用顺序可区分
    }
    await controller.setTerminalViewed(1, 'alpha-task-manager')
    expect(attached()).toHaveLength(4)
    expect(attached()).toContain('alpha-task-manager') // 正在看的
    expect(attached()).not.toContain('alpha-triage') // 最早看的被淘汰
  })

  it('离开后超过 5 分钟断开；重新选中先显示缓存的内容，attach 重新建立后继续接收输出', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('第一屏')
    await controller.setTerminalViewed(1, null)
    vi.setSystemTime(Date.now() + 4 * MIN)
    await controller.setTerminalViewed(1, null)
    expect(attached()).toEqual(['alpha-triage']) // 5 分钟内仍保留（切回来秒开）
    vi.setSystemTime(Date.now() + 2 * MIN)
    await controller.setTerminalViewed(1, null)
    expect(attached()).toEqual([]) // 断开（bg 会话本身不受影响）
    expect((await controller.getSessions(1)).find((x) => x.role === 'triage')?.status).toBe('idle')
    expect(await screenText('alpha-triage')).toContain('第一屏') // 缓存的最后画面还在

    ptyData.delete('bg-alpha-triage')
    await watchTerminal('bg-alpha-triage')
    expect(attached()).toEqual(['alpha-triage'])
    ptyData.get('bg-alpha-triage')?.('重绘')
    expect(await screenText('alpha-triage')).toContain('重绘')
  })

  it('设置 terminalAttach.idleMin / maxResident 生效', async () => {
    controller.dispose()
    controller = makeController({ settings: { terminalAttach: { idleMin: 1, maxResident: 1 } } })
    await controller.openProject(1, 'alpha')
    for (const r of ['triage', 'architect', 'worker-1']) {
      await controller.setTerminalViewed(1, `alpha-${r}`)
      vi.setSystemTime(Date.now() + 1000)
    }
    await controller.setTerminalViewed(1, 'alpha-worker-1')
    expect(attached()).toEqual(['alpha-architect', 'alpha-worker-1'])
    vi.setSystemTime(Date.now() + 2 * MIN)
    await controller.setTerminalViewed(1, null)
    expect(attached()).toEqual([])
  })

  it('已断开的 triage 收到用户输入：按需重新挂载，就绪后写出（不丢消息）', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    await controller.setTerminalViewed(1, null)
    vi.setSystemTime(Date.now() + 10 * MIN)
    await controller.setTerminalViewed(1, null)
    expect(attached()).toEqual([])
    ptyData.delete('bg-alpha-triage')
    await controller.sendUserInput(1, '请看一下 TK-9')
    await vi.waitFor(() => expect(ptyData.has('bg-alpha-triage')).toBe(true)) // 待注入 → 挂载
    expect(ptyWrites.some((w) => w.includes('请看一下 TK-9'))).toBe(false) // 就绪（I1）前不写
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
    await vi.waitFor(() => expect(ptyWrites.some((w) => w.startsWith('bg-alpha-triage:') && w.includes('请看一下 TK-9'))).toBe(true))
  })

  it('attach 在执行统计里带来源标签（pty:attach:<原因>），便于观察是否频繁重连', async () => {
    resetExecStats()
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    expect(execSnapshot().bySource.find((x) => x.source === 'pty:attach:view')?.count).toBe(1)
  })

  it('窗口关闭后不再算"正在看"', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    controller.windowClosed(1)
    vi.setSystemTime(Date.now() + 10 * MIN)
    await controller.openProject(2, 'alpha')
    await controller.setTerminalViewed(2, null)
    expect(attached()).toEqual([])
  })
})

describe('移到其他项目的目标列表 (TK-137 / TK-392)', () => {
  it('列出当前项目与其他已打开项目（只含名称与 slug）；没打开的项目不在列表里', async () => {
    await controller.openProject(1, 'alpha')
    expect((await controller.listOpenProjects(1)).others).toEqual([]) // beta 没打开
    await controller.openProject(2, 'beta')
    expect(await controller.listOpenProjects(1)).toEqual({ current: { slug: 'alpha', name: 'Project alpha' }, others: [{ slug: 'beta', name: 'Project beta' }] })
  })

  it('移走的目标必须是另一个已打开的项目', async () => {
    await controller.openProject(1, 'alpha')
    await controller.sendUserInput(1, 'x')
    const seq = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    await expect(controller.moveUserInput(1, seq, 'beta')).rejects.toThrow('当前没有打开')
    await expect(controller.moveUserInput(1, seq, 'alpha')).rejects.toThrow('就是当前项目')
    await expect(controller.moveUserInput(3, seq, 'beta')).rejects.toThrow('此窗口尚未打开项目')
  })

  it('发送时提到其他已打开项目的名称：不检查、不确认，直接发到本项目', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await controller.sendUserInput(1, '去看看 Project beta 的卡片')
    const inputs = (await controller.listEvents(1)).filter((e) => e.kind === 'user_input')
    expect(inputs.map((e) => e.text)).toEqual(['去看看 Project beta 的卡片'])
    expect((await controller.listEvents(2)).filter((e) => e.kind === 'user_input')).toEqual([])
  })
})

describe('用户消息移到其他项目 (TK-137)', () => {
  const events = (win: number): Promise<FlagshipEvent[]> => controller.listEvents(win)
  const triageWrites = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-architect:'))

  it('未转发时移动：目标收到带"移来"标注的 user_input，原项目记 input_moved 且不能重发', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await controller.sendUserInput(1, '卡片停靠有问题')
    const seq = (await events(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    await controller.moveUserInput(1, seq, 'beta')
    const beta = (await events(2)).filter((e) => e.kind === 'user_input')
    expect(beta).toHaveLength(1)
    expect(beta[0]).toMatchObject({ text: '卡片停靠有问题', movedFrom: 'Project alpha' })
    expect((await events(1)).find((e) => e.kind === 'input_moved')).toMatchObject({ inputSeq: seq, movedTo: 'Project beta' })
    await expect(controller.resendInput(1, seq)).rejects.toThrow('已移到其他项目')
    await expect(controller.moveUserInput(1, seq, 'beta')).rejects.toThrow('已经移走')
    expect(focused).toContain(2)
  })

  it('目标项目没有打开：失败且原项目不留标记', async () => {
    await controller.openProject(1, 'alpha')
    await controller.sendUserInput(1, 'x')
    const seq = (await events(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    await expect(controller.moveUserInput(1, seq, 'beta')).rejects.toThrow('当前没有打开')
    expect((await events(1)).some((e) => e.kind === 'input_moved')).toBe(false)
  })

  it('已转发时移动：向原收件人注入作废通知', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await watchTerminal('bg-alpha-worker-1')
    ptyData.get('bg-alpha-worker-1')?.('\x1b[?2004h')
    await controller.sendUserInput(1, '改一下卡片')
    const seq = (await events(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    const { events: log } = (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')) ?? {}
    await log?.append({ actor: 'alpha-triage', kind: 'routed', inputSeq: seq, text: '→ alpha-worker-1: 改卡片' })
    await controller.moveUserInput(1, seq, 'beta')
    await waitFor(() => expect(ptyWrites.some((w) => w.startsWith('bg-alpha-worker-1:') && w.includes(`用户消息 #${seq} 发错了项目，已移到 Project beta`))).toBe(true))
    expect(triageWrites().some((w) => w.includes('发错了项目'))).toBe(false)
  })

  it('发出超过 24 小时的消息不能移动', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await controller.sendUserInput(1, '旧消息')
    const seq = (await events(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
      await expect(controller.moveUserInput(1, seq, 'beta')).rejects.toThrow('超过 24 小时')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('triage 的 project_peers / input_move（TK-138）', () => {
  it('peers 只含其他已打开项目；input_move 复用移动逻辑把消息送到目标项目', async () => {
    await controller.openProject(1, 'alpha')
    const mcp = await controller.resolveMcp('alpha', 'alpha-triage', 'tok-alpha-triage')
    expect(mcp?.projectPeers?.()).toEqual([])
    await controller.openProject(2, 'beta')
    expect(mcp?.projectPeers?.().map((p) => p.slug)).toEqual(['beta'])
    await controller.sendUserInput(1, '回测报错')
    const seq = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    await mcp?.moveInput?.(seq, 'beta')
    expect((await controller.listEvents(2)).find((e) => e.kind === 'user_input')).toMatchObject({ text: '回测报错', movedFrom: 'Project alpha' })
    expect((await controller.listEvents(1)).some((e) => e.kind === 'input_moved' && e.inputSeq === seq)).toBe(true)
  })
})

describe('@ monitor / scheduler 交给 architect 调整（TK-149）', () => {
  const triageWrites = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-triage:'))
  const inputs = async (): Promise<FlagshipEvent[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'user_input')

  async function open(): Promise<NonNullable<Awaited<ReturnType<typeof controller.resolveMcp>>>> {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
    const ctx = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    if (!ctx) throw new Error('resolveMcp 失败')
    return ctx
  }
  const task = { title: '合并', body: 'b', priority: 'P2' as const }

  it('@ scheduler 名：收件人只有 architect，事件带 configTargets，triage 头部带 [调整 scheduler <名>]', async () => {
    const ctx = await open()
    await ctx.schedulers.create({ title: '每日合并', name: 'daily-merge', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })
    await controller.sendUserInput(1, '@daily-merge 改成 10 点')
    const e = (await inputs())[0]
    expect(e.mentions).toEqual(['alpha-architect'])
    expect(e.configTargets).toEqual([{ kind: 'scheduler', name: 'daily-merge' }])
    await waitFor(() => expect(triageWrites().some((w) => w.includes('[to: alpha-architect] [调整 scheduler daily-merge]'))).toBe(true))
  })

  it('同时 @ 会话和 scheduler：会话照常收，architect 不重复；未知名字不产生 configTargets；archived 的不识别', async () => {
    const ctx = await open()
    const s = await ctx.schedulers.create({ title: '每日合并', name: 'daily-merge', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })
    await controller.sendUserInput(1, '@worker-1 看下 @daily-merge')
    await controller.sendUserInput(1, '@nobody 你好')
    await ctx.schedulers.archive(s.id, 'alpha-architect')
    await controller.sendUserInput(1, '@daily-merge 还在吗')
    const [a, b, c] = await inputs()
    expect(a.mentions).toEqual(['alpha-worker-1', 'alpha-architect'])
    expect(a.configTargets).toEqual([{ kind: 'scheduler', name: 'daily-merge' }])
    expect(b.configTargets).toBeUndefined()
    expect(c.configTargets).toBeUndefined()
  })

  it('消息归属（TK-560）：@ 的算 mention，在详情里发的算 posted；都交 architect，读取工具里看得到', async () => {
    const ctx = await open()
    const s = await ctx.schedulers.create({ title: '每日合并', name: 'daily-merge', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })
    await ctx.monitors.create('alpha-architect', { name: '健康监视', script: 'tail -F x.log', instructions: '出现 ERROR 就建任务' })
    enableTimeline(paths.projectDir('alpha'))
    await controller.sendUserInput(1, '@daily-merge 改成 10 点')
    await controller.sendToObject(1, 'scheduler', s.id, '周末不跑')
    await controller.sendToObject(1, 'monitor', 'M-1', '阈值调高')
    await expect(controller.sendToObject(1, 'scheduler', 'S-99', 'x')).rejects.toThrow('不存在')
    // 发到讨论、任务里：用 @ 选中的算 mention，点「回复」发的算 posted
    const d = await ctx.board.createDiscussion({ title: '问题', body: 'b', needsUser: false, createdBy: 'alpha-architect' })
    const t = await ctx.board.createTask({ title: '做按钮', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    for (const [kind, id] of [['discussion', d.id], ['task', t.id]] as const) {
      await controller.sendToObject(1, kind, id, '选中后发的', [], true)
      await controller.sendToObject(1, kind, id, '点回复发的')
      const [picked, replied] = (await inputs()).slice(-2)
      expect([picked?.viaMention, replied?.viaMention]).toEqual([true, undefined])
      expect([picked, replied].map((e) => ctx.events.timeline()?.objectsOf(e?.seq ?? 0)[0]?.role)).toEqual(['mention', 'posted'])
    }
    const db = ctx.events.timeline()
    const got = (await inputs()).filter((e) => e.configTargets !== undefined).slice(-3)
    expect(got.map((e) => db?.objectsOf(e.seq))).toEqual([[{ object: s.id, role: 'mention' }], [{ object: s.id, role: 'posted' }], [{ object: 'M-1', role: 'posted' }]])
    expect(got.every((e) => e.mentions?.join() === 'alpha-architect')).toBe(true)
    await waitFor(() => expect(triageWrites().some((w) => w.includes('[to: alpha-architect] [调整 Monitor m-1]') && w.includes('阈值调高'))).toBe(true))
    // 答复跟着问题走
    const reply = await ctx.events.append({ actor: 'alpha-architect', kind: 'message_to_user', text: '改好了', inputSeq: got[1]?.seq })
    expect(db?.relatedMessages(s.id).at(-1)).toMatchObject({ seq: reply.seq, role: 'reply' })
  })

  it('@ Monitor 名：只送 architect，不送 Monitor 会话；Monitor 会话不出现在会话收件人里', async () => {
    const ctx = await open()
    await ctx.monitors.create('alpha-architect', { name: '健康监视', script: 'tail -F x.log', instructions: '出现 ERROR 就建任务' })
    await controller.sendUserInput(1, '@M-1 把阈值调高一点')
    const e = (await inputs())[0]
    expect(e.mentions).toEqual(['alpha-architect'])
    expect(e.configTargets).toEqual([{ kind: 'monitor', name: 'm-1' }])
    await waitFor(() => expect(triageWrites().some((w) => w.includes('[to: alpha-architect] [调整 Monitor m-1]'))).toBe(true))
    expect(ptyWrites.some((w) => w.startsWith('bg-alpha-m-1:'))).toBe(false)
    // 显示名 worker / Monitor / scheduler 合起来不能重名（大小写不敏感）
    await expect(ctx.schedulers.create({ title: 'x', name: '健康监视', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })).rejects.toThrow('已被')
  })

  it('回复（TK-147）与 @ scheduler 并存：回复对象在前，architect 去重，configTargets 保留', async () => {
    const ctx = await open()
    await ctx.schedulers.create({ title: '每日合并', name: 'daily-merge', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })
    const msg = await ctx.events.append({ actor: 'alpha-worker-1', kind: 'message_to_user', text: '做完了' })
    await controller.sendUserInput(1, '@daily-merge 改成 10 点', [], msg.seq)
    const e = (await inputs())[0]
    expect(e.mentions).toEqual(['alpha-worker-1', 'alpha-architect'])
    expect(e.configTargets).toEqual([{ kind: 'scheduler', name: 'daily-merge' }])
    expect(e.replyTo).toMatchObject({ seq: msg.seq, actor: 'alpha-worker-1' })
    await waitFor(() => expect(triageWrites().some((w) => w.includes('[调整 scheduler daily-merge]') && w.includes('[回复 #'))).toBe(true))
  })

  it('重发沿用 configTargets 头部', async () => {
    const ctx = await open()
    await ctx.schedulers.create({ title: '每日合并', name: 'daily-merge', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })
    await controller.sendUserInput(1, '@daily-merge 改一下')
    const seq = (await inputs())[0].seq
    await waitFor(() => expect(triageWrites().length).toBeGreaterThan(0))
    ptyWrites.length = 0
    await controller.resendInput(1, seq)
    await waitFor(() => expect(triageWrites().some((w) => w.includes('[调整 scheduler daily-merge]'))).toBe(true))
  })

  it('renameScheduler：改名后新名字可被 @，与 worker 显示名重名被拒绝；@S-n 也能引用', async () => {
    const ctx = await open()
    const s = await ctx.schedulers.create({ title: '每日合并', cron: '0 9 * * *', task, createdBy: 'alpha-architect' })
    expect(s.name).toBe('s-1')
    await expect(controller.renameScheduler(1, s.id, 'architect')).rejects.toThrow('已被')
    expect((await controller.renameScheduler(1, s.id, 'nightly')).name).toBe('nightly')
    await controller.sendUserInput(1, '@nightly 停一下')
    expect((await inputs())[0].configTargets).toEqual([{ kind: 'scheduler', name: 'nightly' }])
  })
})

describe('回复主入口消息 (TK-147)', () => {
  const events = (win: number): Promise<FlagshipEvent[]> => controller.listEvents(win)
  const triageText = (): string => ptyWrites.filter((w) => w.startsWith('bg-alpha-triage:')).join('\n')
  const lastInput = async (): Promise<FlagshipEvent | undefined> => (await events(1)).filter((e) => e.kind === 'user_input').pop()
  const agentMessage = async (actor: string, kind: FlagshipEvent['kind'], text: string): Promise<number> => {
    const mcpCtx = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    const e = await mcpCtx?.events.append({ actor, kind, text })
    return e?.seq ?? 0
  }
  beforeEach(async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-triage')
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
  })

  it('回复 agent 的消息：默认送给发送者（并入 mentions），转发文本带引用前缀，replyTo 记快照', async () => {
    const seq = await agentMessage('alpha-architect', 'message_to_user', '汇报：TK-1 已完成\n细节……')
    await watchTerminal('bg-alpha-architect')
    ptyData.get('bg-alpha-architect')?.('\x1b[?2004h')
    await controller.sendUserInput(1, '这个改成 P2', [], seq)
    const input = await lastInput()
    expect(input?.mentions).toEqual(['alpha-architect'])
    expect(input?.replyTo).toMatchObject({ seq, actor: 'alpha-architect', excerpt: '汇报：TK-1 已完成\n细节……' })
    // 追问直达（D-96 M4）：不再经 triage，app 直接投递，写出后记「回复直达」
    await vi.waitFor(async () => expect(buildRouting(await events(1)).routes.get(input?.seq as number)).toMatchObject([{ target: 'alpha-architect', summary: '回复直达' }]))
    expect(triageText()).not.toContain('这个改成 P2')
  })


  it('回复 app 事件或用户自己的消息：没有默认收件人，交给 triage 分诊', async () => {
    const seq = await agentMessage('flagship-app', 'error', '某某告警')
    await controller.sendUserInput(1, '看一下这个', [], seq)
    expect((await lastInput())?.mentions).toBeUndefined()
    expect((await lastInput())?.replyTo?.actor).toBe('flagship-app')
    await vi.waitFor(() => expect(triageText()).toContain('[回复 #'))
  })

  it('回复时另外 @ 了别人：发送者和被 @ 的都送，发送者在前', async () => {
    const seq = await agentMessage('alpha-architect', 'message_to_user', '汇报')
    await controller.sendUserInput(1, '@reviewer 也看下', [], seq)
    expect((await lastInput())?.mentions).toEqual(['alpha-architect', 'alpha-reviewer'])
    await controller.sendUserInput(1, '@architect 再确认', [], seq)
    expect((await lastInput())?.mentions).toEqual(['alpha-architect']) // 重复的 @ 不重复送
  })

  it('不能回复不存在 / 不可回复的事件', async () => {
    await expect(controller.sendUserInput(1, 'x', [], 9999)).rejects.toThrow('不存在或不能回复')
    const seq = await agentMessage('alpha-architect', 'task_updated', '流水')
    await expect(controller.sendUserInput(1, 'x', [], seq)).rejects.toThrow('不存在或不能回复')
  })

  it('resend 带上引用前缀与收件人；move 把 replyTo 带到目标项目', async () => {
    await controller.openProject(2, 'beta')
    const seq = await agentMessage('alpha-architect', 'message_to_user', '汇报')
    // 另外 @ 一个会话：只发给原发送者的追问会直达并记为已转发，那种不能重发
    await controller.sendUserInput(1, '@reviewer 追问', [], seq)
    const input = await lastInput()
    expect(input).toBeDefined()
    ptyWrites.length = 0
    await controller.resendInput(1, input?.seq ?? 0)
    await vi.waitFor(() => expect(triageText()).toContain(`[回复 #${seq} alpha-architect`))
    expect(triageText()).toContain('[to: alpha-architect, alpha-reviewer]')
    await controller.moveUserInput(1, input?.seq ?? 0, 'beta')
    const moved = (await events(2)).find((e) => e.kind === 'user_input')
    expect(moved?.replyTo).toMatchObject({ seq, actor: 'alpha-architect' })
    expect(moved?.movedFrom).toBe('Project alpha')
  })
})

describe('挂起等 architect：通知与不休眠（TK-563）', () => {
  const MIN = 60_000
  const architectText = (): string => ptyWrites.filter((w) => w.startsWith('bg-alpha-architect:')).join('\n')
  const allDormant = async (): Promise<boolean> => (await controller.getSessions(1)).every((s) => s.status === 'dormant')

  async function setup(): Promise<{ id: string; call: (role: string, args: Record<string, unknown>) => Promise<void> }> {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-architect')
    ptyData.get('bg-alpha-architect')?.('\x1b[?2004h')
    const ctx = controller.contexts.get('alpha')
    if (!ctx) throw new Error('项目未加载')
    const t = await ctx.board.createTask({ title: '示例任务', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    await ctx.board.dispatchTask(t.id, 'alpha-worker-1')
    await ctx.board.claimTask(t.id, 'alpha-worker-1', 'task/demo')
    const call = async (role: string, args: Record<string, unknown>): Promise<void> => {
      const mcp = await controller.resolveMcp('alpha', `alpha-${role}`, `tok-alpha-${role}`)
      if (!mcp) throw new Error('resolveMcp 失败')
      const server = new McpServer({ name: 't', version: '0' })
      registerTools(server, mcp)
      const [a, b] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'c', version: '0' })
      await Promise.all([server.connect(a), client.connect(b)])
      const r = (await client.callTool({ name: 'task_update', arguments: { id: t.id, ...args } })) as { content: Array<{ text: string }>; isError?: boolean }
      await client.close()
      await server.close()
      if (r.isError) throw new Error(r.content[0].text)
    }
    return { id: t.id, call }
  }

  it('worker 带原因挂起：architect 收到通知，12 分钟后项目没有休眠；处理过后恢复休眠', async () => {
    const { id, call } = await setup()
    await call('worker-1', { status: 'blocked', waitFor: { reason: '等决定接口' }, note: '做到一半' })
    await waitFor(() => expect(architectText()).toContain(`${id}《示例任务》`))
    await call('worker-1', { note: '补充一句' }) // 同一次挂起的重复更新：不重复通知
    expect(architectText().split(`${id}《示例任务》`)).toHaveLength(2)
    const t0 = Date.now()
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 12 * MIN)
    expect(await allDormant()).toBe(false)
    await call('architect', { note: '接口按方案一，等外部环境' })
    await controller.checkHibernate(t0 + 13 * MIN)
    await controller.checkHibernate(t0 + 24 * MIN)
    expect(await allDormant()).toBe(true)
  })

  it('architect 自己挂起、只等讨论或依赖：不通知，照常休眠', async () => {
    const { id, call } = await setup()
    await call('architect', { status: 'blocked', waitFor: { reason: '全局暂停' } })
    const ctx = controller.contexts.get('alpha')
    const dep = await ctx?.board.createTask({ title: '前置', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await ctx?.board.updateTask(dep?.id ?? '', 'alpha-architect', { status: 'blocked', waitFor: { reason: '外部' } })
    const t0 = Date.now()
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 12 * MIN)
    expect(await allDormant()).toBe(true)
    expect(architectText()).not.toContain(`${id}《示例任务》`)
  })

  it('worker 只等依赖：不通知', async () => {
    const { id, call } = await setup()
    const dep = await controller.contexts.get('alpha')?.board.createTask({ title: '前置', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await call('worker-1', { status: 'blocked', dependsOn: [dep?.id], note: '等前置' })
    expect(await controller.contexts.get('alpha')?.architectWaits.pendingIds(await controller.contexts.get('alpha')!.board.listTasks())).toEqual([])
    expect(architectText()).not.toContain(`${id}《`)
  })
})

describe('先回一句 ack（TK-567）', () => {
  it('message_to_user / task_comment 记下 ack；discussion_reply 带 ack 不能改状态；只有 ack 的任务留言仍拦合并', async () => {
    await controller.openProject(1, 'alpha')
    const mcp = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    const ctx = controller.contexts.get('alpha')
    if (!mcp || !ctx) throw new Error('项目未加载')
    const server = new McpServer({ name: 't', version: '0' })
    registerTools(server, mcp)
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'c', version: '0' })
    await Promise.all([server.connect(a), client.connect(b)])
    const call = async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
      return { text: r.content[0]!.text, isError: r.isError === true }
    }
    const last = async (kind: string): Promise<FlagshipEvent | undefined> => (await ctx.events.list()).findLast((e) => e.kind === kind)

    await call('message_to_user', { markdown: '我先查一下', inputSeq: 1, ack: true })
    expect(await last('message_to_user')).toMatchObject({ ack: true, inputSeq: 1 })
    await call('message_to_user', { markdown: '查到了', inputSeq: 1 })
    expect((await last('message_to_user'))?.ack).toBeUndefined()

    const d = await ctx.board.createDiscussion({ title: '示例', body: '正文', needsUser: false, createdBy: 'alpha-architect' })
    const rejected = await call('discussion_reply', { id: d.id, body: '先看看', ack: true, status: 'settled' })
    expect(rejected.isError).toBe(true)
    expect(rejected.text).toContain('ack=true')
    await call('discussion_reply', { id: d.id, body: '先看看', ack: true })
    expect(await last('discussion_replied')).toMatchObject({ ack: true, ref: d.id })

    const t = await ctx.board.createTask({ title: '任务', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    await ctx.board.addComment(t.id, 'user', '这里怎么处理？')
    await call('task_comment', { id: t.id, body: '我看一下', replyTo: 1, ack: true })
    expect(await last('task_commented')).toMatchObject({ ack: true })
    const merge = await call('merge_request', { taskId: t.id })
    expect(merge.isError).toBe(true)
    expect(merge.text).toContain('留言')
    await client.close()
    await server.close()
  })
})

describe('项目空闲自动休眠（TK-133）', () => {
  const MIN = 60_000
  const statusOf = async (role: string): Promise<string | undefined> => (await controller.getSessions(1)).find((s) => s.role === role)?.status
  const mcp = async (): Promise<NonNullable<Awaited<ReturnType<typeof controller.resolveMcp>>>> => {
    const r = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    if (!r) throw new Error('resolveMcp 失败')
    return r
  }

  it('条件持续满足 idleMin 分钟后停止全部空闲会话并标记休眠、记时间线事件；有新消息只唤醒收件人与 triage', async () => {
    await controller.openProject(1, 'alpha')
    const t0 = Date.now()
    await controller.checkHibernate(t0) // 开始计时
    expect(stopped).toEqual([])
    await controller.checkHibernate(t0 + 9 * MIN)
    expect(stopped).toEqual([])
    await controller.checkHibernate(t0 + 11 * MIN)
    const sessions = await controller.getSessions(1)
    expect(sessions.length).toBeGreaterThan(0)
    expect(sessions.every((s) => s.status === 'dormant')).toBe(true)
    expect(stopped).toHaveLength(sessions.length)
    const texts = (await controller.listEvents(1)).map((e) => e.text)
    expect(texts.some((t) => t.includes(`项目空闲 10 分钟，已休眠 ${sessions.length} 个会话，有新消息时自动唤醒`))).toBe(true)
    // 用户 @ reviewer：只唤醒 triage（用户输入）与 reviewer
    started.length = 0
    await controller.sendUserInput(1, '@reviewer 看下合并')
    await waitFor(async () => expect(started.map((s) => s.name).sort()).toEqual(['alpha-reviewer', 'alpha-triage']))
    expect(await statusOf('worker-1')).toBe('dormant')
    expect(await statusOf('task-manager')).toBe('dormant')
  })

  it('用户发消息要重置空闲计时（TK-353）：项目已空闲接近 idleMin 时发的消息，不会在下一次检查被休眠而丢失；之后重新计满 idleMin 才休眠', async () => {
    await controller.openProject(1, 'alpha')
    const t0 = Date.now()
    await controller.checkHibernate(t0 - 9 * MIN) // 已空闲计时 9 分钟
    controller.hibernate.noteUserMessage('alpha', t0) // 用户现在发了一条消息
    await controller.checkHibernate(t0 + 2 * MIN) // 没有这次修复：空闲已满 11 分钟，所有会话立刻被休眠
    expect(stopped).toEqual([])
    await controller.checkHibernate(t0 + 9 * MIN) // 消息之后 9 分钟：仍不休眠
    expect(stopped).toEqual([])
    await controller.checkHibernate(t0 + 11 * MIN) // 消息已满 10 分钟：重新开始计时
    expect(stopped).toEqual([])
    await controller.checkHibernate(t0 + 22 * MIN)
    expect((await controller.getSessions(1)).every((s) => s.status === 'dormant')).toBe(true)
  })

  it('清扫逐个休眠的过程中用户发了消息：之后的会话不再被休眠，消息正常转发（TK-406）', async () => {
    await controller.openProject(1, 'alpha')
    const ctx = controller.contexts.get('alpha')
    if (!ctx) throw new Error('项目未加载')
    const t0 = Date.now()
    await controller.checkHibernate(t0 - 11 * MIN) // 空闲计时已满，下一次检查会通过阻断检查并开始逐个休眠
    const original = ctx.sessions.hibernate.bind(ctx.sessions)
    let calls = 0
    const spy = vi.spyOn(ctx.sessions, 'hibernate').mockImplementation(async (role, reason) => {
      calls++
      const ok = await original(role, reason)
      // 休眠第一个会话时，用户在主入口发了消息（检查之后、执行过程中）
      if (calls === 1) controller.hibernate.noteUserMessage('alpha', t0)
      return ok
    })
    await controller.checkHibernate(t0)
    spy.mockRestore()
    expect(calls).toBe(1) // 第一个之后检测到用户消息，中止清扫
    const statuses = (await controller.getSessions(1)).map((s) => s.status)
    expect(statuses.filter((st) => st === 'dormant')).toHaveLength(1)
    expect(statuses.length).toBeGreaterThan(1)
    // 事件里写明中止原因；休眠原因带检查时间与最近用户消息时间
    const texts = (await controller.listEvents(1)).map((e) => e.text)
    expect(texts.some((t) => t.includes('用户刚发了消息中止'))).toBe(true)
    expect(texts.some((t) => /项目空闲自动休眠（检查于 .+，最近用户消息 无）/.test(t))).toBe(true)
    // 用户消息正常转发给 triage（triage 没被休眠，或休眠后被唤醒）
    await controller.sendUserInput(1, '你好')
    await waitFor(async () => expect((await controller.listEvents(1)).some((e) => e.kind === 'user_input' && e.text.includes('你好'))).toBe(true))
  })

  it('主入口发消息（含 @ 对象 / Roadmap / 重发）都会通知休眠服务重置空闲计时（TK-353）', async () => {
    await controller.openProject(1, 'alpha')
    const note = vi.spyOn(controller.hibernate, 'noteUserMessage')
    await controller.sendUserInput(1, '你好')
    expect(note).toHaveBeenCalledWith('alpha')
    note.mockClear()
    const input = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')
    await controller.resendInput(1, input?.seq ?? 0).catch(() => undefined) // 已转发 / 未转发都只关心有没有通知
    expect(note).toHaveBeenCalledWith('alpha')
  })

  it('有可派的 todo 否决休眠，直到它被取消', async () => {
    await controller.openProject(1, 'alpha')
    const { board } = await mcp()
    const t = await board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    const t0 = Date.now()
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 20 * MIN)
    expect(stopped).toEqual([])
    await board.updateTask(t.id, 'alpha-architect', { status: 'cancelled' })
    await controller.checkHibernate(t0 + 21 * MIN) // 条件刚恢复：重新计时
    await controller.checkHibernate(t0 + 25 * MIN)
    expect(stopped).toEqual([])
    await controller.checkHibernate(t0 + 32 * MIN)
    expect((await controller.getSessions(1)).every((s) => s.status === 'dormant')).toBe(true)
  })

  it('用户正在干预否决休眠；关闭开关后不休眠', async () => {
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    await controller.setIntervention(1, 'alpha-worker-1')
    const t0 = Date.now()
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 20 * MIN)
    expect(stopped).toEqual([])
    await controller.setIntervention(1, null)
    await controller.updateProjectSettings(1, { autoHibernate: { enabled: false } })
    await controller.checkHibernate(t0 + 40 * MIN)
    await controller.checkHibernate(t0 + 80 * MIN)
    expect(stopped).toEqual([])
  })

  it('自定义 idleMin 生效；休眠后例行走查不唤醒任何会话', async () => {
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { autoHibernate: { idleMin: 3 } })
    const t0 = Date.now()
    await controller.checkTaskReviews(t0) // 走查开始计时
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 4 * MIN)
    expect((await controller.getSessions(1)).every((s) => s.status === 'dormant')).toBe(true)
    await (await mcp()).board.createTask({ title: 'B', body: 'b', priority: 'P2', createdBy: 'alpha-architect' })
    started.length = 0
    await controller.checkTaskReviews(t0 + 40 * MIN)
    expect(started).toEqual([])
    expect((await controller.listEvents(1)).some((e) => e.kind === 'task_review')).toBe(false)
  })

  it('session_wake：唤醒休眠会话并返回就绪', async () => {
    await controller.openProject(1, 'alpha')
    const t0 = Date.now()
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 11 * MIN)
    expect(await statusOf('reviewer')).toBe('dormant')
    const r = await mcp()
    const text = await r.wakeSessions?.(['reviewer'], 100)
    expect(text).toContain('alpha-reviewer')
    expect(text).toContain('仍在唤醒中') // 测试里没有轮询，starting 不会转 idle
    expect(await statusOf('reviewer')).not.toBe('dormant')
  })
  it('额度期间被跳过的唤醒（TK-275）：reviewer 限额前已空闲休眠，合并请求的唤醒被跳过；额度重置后 reviewer 被唤醒', async () => {
    await controller.disposeAsync()
    const q = manualClock(Date.parse('2026-11-20T04:00:00Z'))
    controller = makeController({
      quotaClock: { now: q.now, setTimer: q.setTimer, clearTimer: q.clearTimer },
      // 只有 architect 报出 5 小时限额（上海 12:00 之前撞到，14:10 重置）
      readApiError: async (_cwd, sessionId) =>
        sessionId.includes('architect') ? { text: "You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)", at: new Date(q.now() - 60_000).toISOString(), error: 'rate_limit' } : undefined
    })
    await controller.openProject(1, 'alpha')
    const ctx = controller.contexts.get('alpha')
    if (!ctx) throw new Error('项目未加载')
    // reviewer 在限额之前就因空闲休眠了
    expect(await ctx.sessions.hibernate('reviewer', '空闲休眠')).toBe(true)
    expect(await statusOf('reviewer')).toBe('dormant')
    await controller.quota.scan()
    expect(controller.quota.engine.limitOf('official')).toBeDefined()
    started.length = 0
    // 合并请求发出：限额期间唤醒被跳过（不启动），但登记为重置后唤醒
    expect(controller.wakeSession(ctx, 'alpha-reviewer')).toBe(false)
    expect(controller.wakeSession(ctx, 'alpha-reviewer')).toBe(false) // 重复登记不产生重复项
    expect(started).toEqual([])
    expect(controller.quota.engine.limitOf('official')?.wakeLater).toEqual([{ slug: 'alpha', role: 'reviewer' }])
    // 重置前不唤醒；重置后（到 resumeAt）reviewer 被唤醒
    const lim = controller.quota.engine.limitOf('official')
    if (!lim) throw new Error('没有限额')
    q.advance(lim.resumeAt - q.now() - 1000)
    expect(started).toEqual([])
    q.advance(2000)
    await waitFor(() => expect(started.map((x) => x.name)).toContain('alpha-reviewer'))
    expect(controller.quota.engine.limitOf('official')).toBeUndefined()
  })
})

describe('开始输入预唤醒（TK-295）', () => {
  const MIN = 60_000
  const statusOf = async (role: string): Promise<string | undefined> => (await controller.getSessions(1)).find((s) => s.role === role)?.status
  const hibernateAll = async (): Promise<void> => {
    await controller.openProject(1, 'alpha')
    const t0 = Date.now()
    await controller.checkHibernate(t0)
    await controller.checkHibernate(t0 + 11 * MIN)
    expect(await statusOf('triage')).toBe('dormant')
  }

  it('全部休眠时开始输入：只唤醒 triage / architect / task-manager，worker 与 reviewer 保持休眠；时间线记一条事件', async () => {
    await hibernateAll()
    started.length = 0
    const woken = await controller.preWakeOnTyping(1)
    expect(woken.sort()).toEqual(['alpha-architect', 'alpha-task-manager', 'alpha-triage'])
    await waitFor(() => expect(started.map((s) => s.name).sort()).toEqual(['alpha-architect', 'alpha-task-manager', 'alpha-triage']))
    expect(await statusOf('reviewer')).toBe('dormant')
    expect(await statusOf('worker-1')).toBe('dormant')
    const texts = (await controller.listEvents(1)).map((e) => e.text)
    expect(texts).toContain('用户开始输入，预唤醒 triage / architect / task-manager')
  })

  it('同一项目 2 分钟内只触发一次；已在运行的会话不处理', async () => {
    await hibernateAll()
    const ctx = controller.contexts.get('alpha')
    if (!ctx) throw new Error('项目未加载')
    const t = Date.now()
    // 唤醒调用本身打桩成"没唤醒"：会话保持休眠，才能观察节流
    const spy = vi.spyOn(controller.injection, 'wakeSession').mockReturnValue(false)
    try {
      await controller.hibernate.preWakeProject(ctx, t)
      expect(spy).toHaveBeenCalledTimes(3) // triage / architect / task-manager
      await controller.hibernate.preWakeProject(ctx, t + 119_000)
      expect(spy).toHaveBeenCalledTimes(3) // 节流期内不再触发
      await controller.hibernate.preWakeProject(ctx, t + 121_000)
      expect(spy).toHaveBeenCalledTimes(6)
    } finally {
      spy.mockRestore()
    }
    // 已经醒着的会话不处理
    started.length = 0
    expect(await controller.hibernate.preWakeProject(ctx, t + 300_000)).toHaveLength(3)
    await waitFor(async () => {
      for (const r of ['triage', 'architect', 'task-manager']) expect(await statusOf(r)).not.toBe('dormant')
    })
    expect(await controller.hibernate.preWakeProject(ctx, t + 600_000)).toEqual([])
  })

  it('被临时禁用的会话与额度限制中的会话不唤醒；禁用到期后恢复', async () => {
    await hibernateAll()
    const ctx = controller.contexts.get('alpha')
    if (!ctx) throw new Error('项目未加载')
    const t = Date.now()
    const tm = ctx.cfg.sessions.find((c) => c.role === 'task-manager')
    if (!tm) throw new Error('没有 task-manager')
    tm.disabled = { since: new Date(t - MIN).toISOString(), until: new Date(t + 10 * MIN).toISOString() }
    const spy = vi.spyOn(controller.quota, 'limitOf').mockImplementation((_c, role) => (role === 'architect' ? ({} as never) : undefined))
    try {
      started.length = 0
      expect(await controller.hibernate.preWakeProject(ctx, t)).toEqual(['alpha-triage'])
      await waitFor(async () => expect(await statusOf('triage')).not.toBe('dormant'))
      expect(await statusOf('architect')).toBe('dormant')
      expect(await statusOf('task-manager')).toBe('dormant')
      // 禁用到期（until 已过）：不再算禁用
      spy.mockImplementation(() => undefined)
      expect(await controller.hibernate.preWakeProject(ctx, t + 11 * MIN)).toEqual(['alpha-architect', 'alpha-task-manager'])
    } finally {
      spy.mockRestore()
    }
  })
})

describe('意外离线的会话：session_wake 立即拉起（TK-193）', () => {
  const statusOf = async (role: string): Promise<string | undefined> => (await controller.getSessions(1)).find((s) => s.role === role)?.status
  const mcp = async (): Promise<NonNullable<Awaited<ReturnType<typeof controller.resolveMcp>>>> => {
    const r = await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')
    if (!r) throw new Error('resolveMcp 失败')
    return r
  }

  it('会话意外离线（被外部杀掉，不是用户手动停止）：session_wake 重新启动它', async () => {
    await controller.openProject(1, 'alpha')
    // 直接经会话管理器停止：不经界面的 sessionAction，所以不在 manuallyStopped 里，等同"意外离线"
    await controller.contexts.get('alpha')?.sessions.stop('task-manager')
    expect(await statusOf('task-manager')).toBe('offline')
    started.length = 0
    const text = await (await mcp()).wakeSessions?.(['task-manager'], 100)
    expect(started.map((s) => s.name)).toEqual(['alpha-task-manager'])
    expect(text).toContain('alpha-task-manager')
  })

  it('用户手动停止的会话：session_wake 不会拉起，并说明原因', async () => {
    await controller.openProject(1, 'alpha')
    await controller.sessionAction(1, 'task-manager', 'stop')
    expect(await statusOf('task-manager')).toBe('offline')
    started.length = 0
    const text = await (await mcp()).wakeSessions?.(['task-manager'], 100)
    expect(started).toEqual([])
    expect(text).toContain('手动停止或需要登录的会话不会自动拉起')
  })
})

describe('待投递注入持久化 (TK-140)', () => {
  const pendingFile = (): string => join(paths.projectDir('alpha'), 'pending-injections.json')
  const pendingKeys = async (): Promise<string[]> => {
    try {
      return (JSON.parse(await readFile(pendingFile(), 'utf8')) as { key: string }[]).map((e) => e.key).filter((k) => !k.startsWith('bridge:')) // triage 桥队列（TK-296）不在本组关心范围
    } catch {
      return []
    }
  }
  const noticeWrites = (seq: number): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-worker-1:') && w.includes(`用户消息 #${seq} 发错了项目`))

  async function moveRoutedInput(): Promise<number> {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await controller.sendUserInput(1, '改一下卡片')
    const seq = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')?.seq ?? 0
    const { events: log } = (await controller.resolveMcp('alpha', 'alpha-architect', 'tok-alpha-architect')) ?? {}
    await log?.append({ actor: 'alpha-triage', kind: 'routed', inputSeq: seq, text: '→ alpha-worker-1: 改卡片' })
    await controller.moveUserInput(1, seq, 'beta')
    return seq
  }

  it('收件人暂时收不到（终端未就绪）：通知落盘；app 重启后取回，收件人就绪后只收到一次并清掉落盘条目', async () => {
    const seq = await moveRoutedInput()
    const key = `input-moved:${seq}:alpha-worker-1`
    await waitFor(async () => expect(await pendingKeys()).toEqual([key])) // 终端没就绪，还没投递；落盘是异步的
    expect(noticeWrites(seq)).toEqual([])

    // 模拟 app 重启：重建 controller，重新打开项目
    controller.dispose()
    ptyWrites = []
    ptyData = new Map()
    controller = makeController()
    await controller.openProject(1, 'alpha')
    await watchTerminal('bg-alpha-worker-1')
    ptyData.get('bg-alpha-worker-1')?.('\x1b[?2004h') // 就绪
    await waitFor(() => expect(noticeWrites(seq)).toHaveLength(1))
    await waitFor(async () => expect(await pendingKeys()).toEqual([]))
    // 再 attach / 轮询也不会重复投递
    ptyData.get('bg-alpha-worker-1')?.('\x1b[?2004h')
    await controller.getSessions(1)
    expect(noticeWrites(seq)).toHaveLength(1)
  })

  it('启动时丢弃过期条目与收件人已不存在的条目', async () => {
    await mkdir(paths.projectDir('alpha'), { recursive: true })
    const now = Date.now()
    await writeFile(
      pendingFile(),
      JSON.stringify([
        { session: 'alpha-worker-1', key: 'stale', text: 'x', createdAt: now - 8 * 24 * 60 * 60_000 },
        { session: 'alpha-ghost', key: 'ghost', text: 'x', createdAt: now },
        { session: 'alpha-worker-1', key: 'fresh', text: 'fresh-notice', createdAt: now }
      ])
    )
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect(await pendingKeys()).toEqual(['fresh']))
  })
})

describe('临时禁用 worker（TK-215）', () => {
  const ctx = (): NonNullable<ReturnType<typeof controller.contexts.get>> => {
    const c = controller.contexts.get('alpha')
    if (!c) throw new Error('项目未打开')
    return c
  }
  const status = (role: string): string | undefined => ctx().sessions.list().find((s) => s.role === role)?.status
  const disabledOf = async (): Promise<unknown> => (await ctx().cfg.sessions.find((s) => s.role === 'worker-1'))?.disabled
  const mcp = async (role: string) => {
    const r = await controller.resolveMcp('alpha', `alpha-${role}`, `tok-alpha-${role}`)
    if (!r) throw new Error('resolveMcp 失败')
    return r
  }

  it('没有任务的 worker：禁用后立即下线、标记手动停止；不会被自动拉起；配置持久化', async () => {
    await controller.openProject(1, 'alpha')
    await controller.setWorkerDisabled(1, 'worker-1', { disabled: true, reason: '换模型调试' })
    expect(status('worker-1')).toBe('offline')
    expect(ctx().manuallyStopped.has('alpha-worker-1')).toBe(true)
    expect(await disabledOf()).toMatchObject({ reason: '换模型调试' })
    expect(((await new ProjectStore(paths).get('alpha'))?.sessions.find((s) => s.role === 'worker-1'))?.disabled?.reason).toBe('换模型调试')
    // 意外离线自动拉起不碰它
    started.length = 0
    expect(await ctx().recover.tick()).toBeUndefined()
    expect(await ctx().recover.recoverNow({ name: 'alpha-worker-1', role: 'worker-1', status: 'offline' })).toBe(false)
    expect(started).toEqual([])
  })

  it('派单排除被禁用的 worker', async () => {
    await controller.openProject(1, 'alpha')
    await controller.setWorkerDisabled(1, 'worker-1', { disabled: true })
    const r = await mcp('architect')
    const t = await r.board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect', level: 3 })
    await controller.checkDispatch(Date.now() + 60_000)
    expect((await r.board.getTask(t.id)).status).toBe('todo')
    expect(controller.taskCycle.allWaits().alpha?.[t.id]).toEqual({ text: '够格的 worker 都已禁用', kind: 'queue' })
  })

  it('有进行中任务：禁用后继续运行，任务进入 review 后自动下线', async () => {
    await controller.openProject(1, 'alpha')
    const r = await mcp('architect')
    const t = await r.board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect', level: 3 })
    await dispatchSettled(r.board, t.id)
    await r.board.claimTask(t.id, 'alpha-worker-1', 'task/x')
    await controller.setWorkerDisabled(1, 'worker-1', { disabled: true })
    expect(status('worker-1')).not.toBe('offline')
    expect(ctx().manuallyStopped.has('alpha-worker-1')).toBe(false)
    await r.board.updateTask(t.id, 'alpha-worker-1', { status: 'review' })
    await controller.workers.enforceDisabled(ctx())
    expect(status('worker-1')).toBe('offline')
    expect(ctx().manuallyStopped.has('alpha-worker-1')).toBe(true)
  })

  it('到恢复时间自动启用并启动会话（注入时钟）；手动启用同样生效', async () => {
    await controller.openProject(1, 'alpha')
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await controller.setWorkerDisabled(1, 'worker-1', { disabled: true, until })
    expect(status('worker-1')).toBe('offline')
    started.length = 0
    await controller.workers.enforceDisabled(ctx(), Date.now() + 30 * 60_000) // 未到时间
    expect(started).toEqual([])
    await controller.workers.enforceDisabled(ctx(), Date.now() + 61 * 60_000)
    expect(await disabledOf()).toBeUndefined()
    expect(started.map((s) => s.name)).toEqual(['alpha-worker-1'])
    expect((await controller.listEvents(1)).some((e) => e.text.includes('已启用，重新参与派单'))).toBe(true)
    // 手动
    await controller.setWorkerDisabled(1, 'worker-1', { disabled: true })
    started.length = 0
    await controller.setWorkerDisabled(1, 'worker-1', { disabled: false })
    expect(await disabledOf()).toBeUndefined()
    expect(ctx().manuallyStopped.has('alpha-worker-1')).toBe(false)
    expect(started.map((s) => s.name)).toEqual(['alpha-worker-1'])
  })

  it('校验：非 worker 不能禁用；恢复时间必须是未来时间', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.setWorkerDisabled(1, 'reviewer', { disabled: true })).rejects.toThrow('不是 worker')
    await expect(controller.setWorkerDisabled(1, 'worker-1', { disabled: true, until: '2020-01-01T00:00:00Z' })).rejects.toThrow('未来')
    await expect(controller.setWorkerDisabled(1, 'worker-1', { disabled: true, until: 'soon' })).rejects.toThrow('未来')
  })

  it('MCP worker_set_disabled：只有 architect / task-manager 能用（回调存在）；agent_list 显示禁用', async () => {
    await controller.openProject(1, 'alpha')
    const r = await mcp('task-manager')
    const text = await r.setWorkerDisabled?.('worker-1', { disabled: true, reason: '测试' })
    expect(text).toContain('alpha-worker-1 已临时禁用')
    expect(await disabledOf()).toMatchObject({ reason: '测试' })
  })
})

describe('模型 Profile（TK-278）', () => {
  const cfgOf = async (): Promise<ProjectConfig | undefined> => new ProjectStore(paths).get('alpha')
  /** 6 槽位齐全的 Profile（worker-middle 用完整 id，triage 带 modelProvider 覆盖）。 */
  const slots = (triageEnv?: string): ModelProfiles[string] => ({
    plan: { model: 'opus', modelProvider: 'claude-official' },
    triage: { model: 'sonnet', modelProvider: triageEnv ?? 'claude-official' },
    reviewer: { model: 'opus', modelProvider: 'claude-official' },
    'worker-high': { model: 'opus', modelProvider: 'claude-official' },
    'worker-middle': { model: 'glm-5.3-flash', modelProvider: 'claude-official' },
    'worker-low': { model: 'haiku', modelProvider: 'claude-official' }
  })

  it('写入校验：缺槽位 / 未知槽位拒绝；合法的持久化并可读回', async () => {
    await expect(controller.updateSettings({ modelProfiles: { 组: { plan: { model: 'opus', modelProvider: 'claude-official' } } } as never })).rejects.toThrow(/triage/)
    await expect(controller.updateSettings({ modelProfiles: { 组: { ...slots(), extra: { model: 'x', modelProvider: 'claude-official' } } } as never })).rejects.toThrow(/未知槽位/)
    await expect(controller.updateSettings({ modelProfiles: { 组: { ...slots(), plan: { model: 'opus' } } } as never })).rejects.toThrow(/plan.modelProvider 必填/)
    await controller.updateSettings({ modelProfiles: { 性能组: slots() } })
    expect((await controller.getSettings()).settings.modelProfiles?.['性能组']?.['worker-middle']).toEqual({ model: 'glm-5.3-flash', modelProvider: 'claude-official' })
    expect(JSON.parse(await readFile(join(paths.dataDir, 'settings.json'), 'utf8'))['modelProfiles']['性能组']['plan']).toEqual({ model: 'opus', modelProvider: 'claude-official' })
  })

  it('槽位 contextLimit（TK-59）：保存时超过该槽位模型的窗口被拒绝；上限变化时绑定槽位的运行中会话标记重启并写事件', async () => {
    await controller.updateSettings({ modelProfiles: { 性能组: slots() } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '性能组' })
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' })
    // worker-middle 的模型 glm-5.3-flash 窗口 200k：400k 拒绝
    await expect(controller.updateSettings({ modelProfiles: { 性能组: { ...slots(), 'worker-middle': { model: 'glm-5.3-flash', modelProvider: 'claude-official', contextLimit: 400_000 } } } })).rejects.toThrow(/worker-middle 的 context 上限超过模型窗口/)
    // 150k 合法：模型与 provider 没变，只有上限变了 → 仍标记重启并写事件
    await controller.updateSettings({ modelProfiles: { 性能组: { ...slots(), 'worker-middle': { model: 'glm-5.3-flash', modelProvider: 'claude-official', contextLimit: 150_000 } } } })
    expect((await controller.listEvents(1)).some((e) => e.kind === 'session_status' && e.text.includes('alpha-worker-1 引用的模型 Profile 内容已变更') && e.text.includes('context 上限 400k → 150k'))).toBe(true)
    expect((await cfgOf())?.sessions.find((s) => s.role === 'worker-1')?.profileSlot).toBe('worker-middle')
  })

  it('项目引用 + 会话绑定槽位：运行中会话标记重启并写事件；重启后用槽位模型；写死模型不受影响', async () => {
    await controller.updateSettings({ modelProfiles: { 性能组: slots() } })
    await controller.openProject(1, 'alpha')
    await expect(controller.updateProjectSettings(1, { modelProfile: '不存在' })).rejects.toThrow('未知的模型 Profile')
    await controller.updateProjectSettings(1, { modelProfile: '性能组' })
    expect((await cfgOf())?.modelProfile).toBe('性能组')
    // 绑定槽位：有效模型变化 → freshOnNextStart + 事件
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' })
    expect((await cfgOf())?.sessions.find((s) => s.role === 'worker-1')?.profileSlot).toBe('worker-middle')
    expect((await controller.listEvents(1)).some((e) => e.kind === 'session_status' && e.text.includes('alpha-worker-1 模型已改为 glm-5.3-flash'))).toBe(true)
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'glm-5.3-flash' })
    // 写死模型的会话（architect 没绑槽位）：重启仍用自己的模型
    await controller.sessionAction(1, 'architect', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-architect', model: 'opus' })
    // 档位由槽位直接决定：worker-1 配置模型是 opus（推断 H），绑 worker-middle 后是 M
    const worker = (await cfgOf())?.sessions.find((s) => s.role === 'worker-1')
    expect(worker && workerTier(worker)).toBe('M')
  })

  it('切换 Profile 内容：绑定槽位的运行中会话标记重启，重启后用新模型；项目引用变更同样生效', async () => {
    await controller.updateSettings({ modelProfiles: { 性能组: slots() } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '性能组' })
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' })
    await controller.updateSettings({ modelProfiles: { 性能组: { ...slots(), 'worker-middle': { model: 'glm-4.7', modelProvider: 'claude-official' } } } })
    expect((await controller.listEvents(1)).some((e) => e.text.includes('alpha-worker-1 引用的模型 Profile 内容已变更：模型 glm-5.3-flash → glm-4.7'))).toBe(true)
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'glm-4.7' })
    // 项目引用切到另一组（新建组），槽位模型随之变化
    await controller.updateSettings({ modelProfiles: { 性能组: slots(), 性价比组: { ...slots(), 'worker-middle': { model: 'haiku', modelProvider: 'claude-official' } } } })
    await controller.updateProjectSettings(1, { modelProfile: '性价比组' })
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'haiku' })
  })

  it('删除被引用的 Profile：项目回退为不使用（写事件），绑定槽位的会话回退到默认模型 + claude-official', async () => {
    await controller.updateSettings({ modelProfiles: { 性能组: slots() } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '性能组' })
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' })
    await controller.sessionAction(1, 'worker-1', 'restart')
    await controller.updateSettings({ modelProfiles: null })
    expect((await cfgOf())?.modelProfile).toBeUndefined()
    expect((await controller.listEvents(1)).some((e) => e.text.includes('引用的模型 Profile 性能组 已删除，项目回退为不使用'))).toBe(true)
    // 回退：重启后用 app 默认模型（sonnet）+ claude-official，时间线有回退说明
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'sonnet' })
    expect((await controller.listEvents(1)).some((e) => e.text.includes('alpha-worker-1：项目未引用模型 Profile，已回退到默认模型 sonnet + claude-official'))).toBe(true)
  })

  it('绑定槽位的会话 modelProvider 由槽位决定；槽位引用不存在的 modelProvider 回退到默认模型 + claude-official 并提示', async () => {
    await controller.updateSettings({ modelProviders: { 'my-proxy': { set: { ANTHROPIC_BASE_URL: 'https://proxy.example' }, clear: [], secretKeys: [] } } })
    await controller.updateSettings({ modelProfiles: { 性能组: slots('my-proxy') } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '性能组' })
    // triage 绑 plan 槽位（modelProvider=claude-official）
    await controller.updateSession(1, 'triage', { profileSlot: 'plan' })
    await controller.sessionAction(1, 'triage', 'restart')
    expect(startSpecs.at(-1)).toMatchObject({ name: 'alpha-triage', model: 'opus' })
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBeUndefined()
    // reviewer 绑 triage 槽位（modelProvider=my-proxy）：modelProvider 取槽位
    await controller.updateSession(1, 'reviewer', { profileSlot: 'triage' })
    await controller.sessionAction(1, 'reviewer', 'restart')
    expect(startSpecs.at(-1)).toMatchObject({ name: 'alpha-reviewer', model: 'sonnet' })
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBe('https://proxy.example')
    // 槽位引用不存在的 modelProvider：整体回退到默认模型 + claude-official（reviewer 绑的是 triage 槽位，改它的 modelProvider）
    await controller.updateSettings({ modelProfiles: { 性能组: { ...slots('gone') } } })
    expect((await controller.listEvents(1)).some((e) => e.text.includes('alpha-reviewer 引用的模型 Profile 内容已变更：模型 sonnet → sonnet，Model Provider my-proxy → claude-official'))).toBe(true)
    await controller.sessionAction(1, 'reviewer', 'restart')
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBeUndefined()
    expect((await controller.listEvents(1)).some((e) => e.text.includes('会话 alpha-reviewer：Profile 性能组 的槽位 triage 引用的 Model Provider gone 不存在，已回退到默认模型 sonnet + claude-official'))).toBe(true)
  })
})

describe('默认 Model Provider 与默认 Profile（TK-332）', () => {
  const cfgOf = async (): Promise<ProjectConfig | undefined> => new ProjectStore(paths).get('alpha')
  /** 6 槽位齐全；worker-middle 的 provider 可指定（含 @default），其余槽位固定为 claude-official */
  const slots = (middleProvider: string, middleModel = 'glm-5.3-flash'): ModelProfiles[string] => ({
    plan: { model: 'opus', modelProvider: 'claude-official' },
    triage: { model: 'sonnet', modelProvider: 'claude-official' },
    reviewer: { model: 'opus', modelProvider: 'claude-official' },
    'worker-high': { model: 'opus', modelProvider: 'claude-official' },
    'worker-middle': { model: middleModel, modelProvider: middleProvider },
    'worker-low': { model: 'haiku', modelProvider: 'claude-official' }
  })
  const PROXY = { 'my-proxy': { set: { ANTHROPIC_BASE_URL: 'https://proxy.example' }, clear: [], secretKeys: [] } }

  it('槽位用「默认 provider」：解析为默认 provider；切换默认后只有依赖它的会话被标记并重启，显式 provider 的会话不受影响', async () => {
    await controller.updateSettings({ modelProviders: PROXY })
    await controller.updateSettings({ modelProfiles: { 性能组: slots('@default') } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '性能组' })
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' }) // 依赖默认 provider
    await controller.updateSession(1, 'reviewer', { profileSlot: 'plan' }) // 槽位显式 claude-official
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBeUndefined() // 默认 provider 缺省 claude-official
    await controller.updateSettings({ defaultModelProvider: 'my-proxy' })
    const events = (await controller.listEvents(1)).map((e) => e.text)
    expect(events.some((t) => t.includes('alpha-worker-1 默认模型 Profile / Model Provider 已变更：模型 glm-5.3-flash → glm-5.3-flash，Model Provider claude-official → my-proxy'))).toBe(true)
    expect(events.some((t) => t.includes('alpha-reviewer 默认模型 Profile'))).toBe(false)
    expect(events.some((t) => t.includes('alpha-architect 默认模型 Profile'))).toBe(false)
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBe('https://proxy.example')
    // 切回 claude-official（在 claude-official 与 claude-through-proxy 之间切换只需改默认 provider）
    await controller.updateSettings({ defaultModelProvider: 'claude-official' })
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBeUndefined()
  })

  it('项目用「默认 Profile」：解析为默认 Profile；与槽位 @default 可叠加；换默认 Profile 后会话跟随', async () => {
    await controller.updateSettings({ modelProviders: PROXY })
    await controller.updateSettings({ modelProfiles: { 甲组: slots('@default', 'glm-5.3-flash'), 乙组: slots('@default', 'haiku') }, defaultModelProfile: '甲组', defaultModelProvider: 'my-proxy' })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '@default' })
    expect((await cfgOf())?.modelProfile).toBe('@default')
    expect((await controller.listEvents(1)).some((e) => e.text.includes('项目已改为使用默认模型 Profile'))).toBe(true)
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' })
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'glm-5.3-flash' })
    expect(startSpecs.at(-1)?.profile.set['ANTHROPIC_BASE_URL']).toBe('https://proxy.example') // 两层 @default 叠加
    await controller.updateSettings({ defaultModelProfile: '乙组' })
    expect((await controller.listEvents(1)).some((e) => e.text.includes('alpha-worker-1 默认模型 Profile / Model Provider 已变更：模型 glm-5.3-flash → haiku'))).toBe(true)
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'haiku' })
  })

  it('项目用默认 Profile 但没设置默认 Profile：回退到默认模型 + claude-official，并说明原因', async () => {
    await controller.updateSettings({ modelProfiles: { 甲组: slots('claude-official') } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '@default' })
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-middle' })
    await controller.sessionAction(1, 'worker-1', 'restart')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'sonnet' })
    expect((await controller.listEvents(1)).some((e) => e.text.includes('项目使用默认 Profile，但未设置默认 Profile，已回退到默认模型 sonnet + claude-official'))).toBe(true)
  })

  it('校验：默认值必须存在；默认 Profile / 默认 provider 不可删除；名称不能以 @ 开头', async () => {
    await controller.updateSettings({ modelProviders: PROXY })
    await expect(controller.updateSettings({ defaultModelProfile: '没有的组' })).rejects.toThrow('默认模型 Profile 没有的组 不存在')
    await expect(controller.updateSettings({ defaultModelProvider: 'ghost' })).rejects.toThrow('默认 Model Provider ghost 不存在')
    await controller.updateSettings({ modelProfiles: { 甲组: slots('claude-official'), 乙组: slots('claude-official') }, defaultModelProfile: '甲组', defaultModelProvider: 'my-proxy' })
    await expect(controller.updateSettings({ modelProfiles: { 乙组: slots('claude-official') } })).rejects.toThrow('默认模型 Profile 甲组 不能删除')
    await expect(controller.updateSettings({ modelProviders: null })).rejects.toThrow('默认 Model Provider my-proxy 不能删除')
    await expect(controller.updateSettings({ modelProfiles: { 甲组: slots('claude-official'), '@x': slots('claude-official') } })).rejects.toThrow('不能以 @ 开头')
    await expect(controller.updateSettings({ modelProviders: { ...PROXY, '@proxy': PROXY['my-proxy'] } })).rejects.toThrow('不能以 @ 开头')
    // 改设其他为默认后可以删除
    await controller.updateSettings({ defaultModelProfile: '乙组' })
    await controller.updateSettings({ modelProfiles: { 乙组: slots('claude-official') } })
    expect((await controller.getSettings()).settings.modelProfiles?.['甲组']).toBeUndefined()
    await controller.updateSettings({ defaultModelProvider: null })
    await controller.updateSettings({ modelProviders: null })
    expect((await controller.getSettings()).settings.modelProviders).toBeUndefined()
  })

  it('删除被引用的 Profile：一键把引用它的项目改为使用默认 Profile，之后删除成功；默认 Profile 本身无法迁移', async () => {
    await controller.updateSettings({ modelProfiles: { 甲组: slots('claude-official'), 乙组: slots('claude-official', 'haiku') } })
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { modelProfile: '甲组' })
    await expect(controller.migrateProfileRefsToDefault('甲组')).rejects.toThrow('还没有设置默认模型 Profile')
    await controller.updateSettings({ defaultModelProfile: '乙组' })
    await expect(controller.migrateProfileRefsToDefault('乙组')).rejects.toThrow('本身就是默认 Profile')
    await expect(controller.migrateProfileRefsToDefault('甲组')).resolves.toEqual(['alpha'])
    expect((await cfgOf())?.modelProfile).toBe('@default')
    await controller.updateSettings({ modelProfiles: { 乙组: slots('claude-official', 'haiku') } })
    expect((await cfgOf())?.modelProfile).toBe('@default') // 删除 甲组 不影响改用默认的项目
    expect((await controller.getSettings()).settings.modelProfiles?.['甲组']).toBeUndefined()
  })
})

describe('triage 限额：用户输入排队与补送（TK-296）', () => {
  const triageWrites = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-triage:')).map((w) => w.slice('bg-alpha-triage:'.length))
  const MIN = 60_000
  const LIMIT_TEXT = "You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)"
  let q: ReturnType<typeof manualClock>
  /** 哪个会话（角色名）的 transcript 末尾出现了限额错误（用例控制） */
  let errorOf: { role: string; at: string } | undefined

  const nowAt = (offsetMs = 0): string => new Date(q.now() + offsetMs).toISOString()
  const pollSessions = (c: ProjectContextT): Promise<void> => (c.sessions as unknown as { pollOnce: () => Promise<void> }).pollOnce()
  const alerts = async (): Promise<number[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'error' && e.inputSeq !== undefined).map((e) => e.inputSeq as number)
  const ctxOf = (): ProjectContextT => {
    const c = controller.contexts.get('alpha')
    if (!c) throw new Error('项目未加载')
    return c
  }

  /** 以注入时钟新建控制器并打开 alpha；quota 持久化在数据目录里，换控制器等同 app 重启。 */
  async function boot(): Promise<ProjectContextT> {
    await controller.disposeAsync()
    controller = makeController({
      quotaClock: { now: q.now, setTimer: q.setTimer, clearTimer: q.clearTimer },
      readApiError: async (_cwd, sessionId) => (errorOf && sessionId.includes(errorOf.role) ? { text: LIMIT_TEXT, at: errorOf.at, error: 'rate_limit' } : undefined)
    })
    await controller.openProject(1, 'alpha')
    return ctxOf()
  }

  /** 终端就绪（bracketed paste）：attach 建立后才能写入。 */
  async function triageReady(): Promise<void> {
    await waitFor(() => expect(ptyData.has('bg-alpha-triage')).toBe(true))
    ptyData.get('bg-alpha-triage')?.('\x1b[?2004h')
  }

  /** 推进到额度重置：triage 被唤醒、轮询转 idle、终端就绪。 */
  async function resetAndWakeTriage(): Promise<void> {
    const lim = controller.quota.engine.limitOf('official')
    if (!lim) throw new Error('没有限额')
    errorOf = undefined
    q.advance(lim.resumeAt - q.now() + 1000)
    await waitFor(() => expect(started.map((x) => x.name)).toContain('alpha-triage'))
    await waitFor(async () => {
      await pollSessions(ctxOf())
      expect(ctxOf().sessions.list().find((r) => r.role === 'triage')?.status).toBe('idle')
    })
    await triageReady()
  }

  beforeEach(() => {
    q = manualClock(Date.parse('2026-11-20T04:00:00Z'))
    errorOf = undefined
  })

  it('A 休眠 + 限额：3 条消息排队、不唤醒 triage、不误报未送达；重置后按序补送', async () => {
    const ctx = await boot()
    errorOf = { role: 'architect', at: nowAt(-60_000) } // architect 撞限额，引擎把同账号会话（含 triage）全部休眠
    await controller.quota.scan()
    expect(controller.quota.engine.limitOf('official')).toBeDefined()
    expect(ctx.sessions.list().find((r) => r.role === 'triage')?.status).toBe('dormant')
    started.length = 0
    ptyWrites.length = 0
    for (const t of ['一', '二', '三']) await controller.sendUserInput(1, `消息${t}`)
    expect(started).toEqual([]) // 限额期间不唤醒
    expect(triageWrites()).toEqual([])
    expect(ctx.bridge.pending).toBe(3)
    // 排队期间不告警「未送达」（即使超过 2 分钟）
    await controller.checkUndelivered(Date.now() + 5 * MIN)
    expect(await alerts()).toEqual([])
    // 重置后唤醒 triage，3 条按原顺序写出
    await resetAndWakeTriage()
    await waitFor(() => expect(triageWrites()).toHaveLength(3))
    expect(triageWrites().map((w) => /消息(.)/.exec(w)?.[1])).toEqual(['一', '二', '三'])
    expect(ctx.bridge.pending).toBe(0)
    // 刚补送、triage 还没来得及转发：不告警；2 分钟后仍无转发才告警
    await controller.checkUndelivered(Date.now() + 30_000)
    expect(await alerts()).toEqual([])
    await watchTerminal('bg-alpha-architect')
    ptyData.get('bg-alpha-architect')?.('\x1b[?2004h')
    await controller.checkUndelivered(Date.now() + 3 * MIN) // triage 空闲满宽限期仍没转发：由 app 兜底转给 architect（TK-518），不告警
    expect(await alerts()).toEqual([])
    await waitFor(async () => {
      const routes = [...buildRouting(await controller.listEvents(1)).routes.values()].flat()
      expect(routes.filter((r) => r.target === 'alpha-architect')).toHaveLength(3)
    })
  })

  it('B 运行中 + 限额：刚写给 triage 还没转发的输入被「吃掉」，休眠时重新入队，重置后补送；已转发的不重发', async () => {
    const ctx = await boot()
    await controller.sendUserInput(1, '已经转发的')
    await triageReady()
    await waitFor(() => expect(triageWrites()).toHaveLength(1))
    const routedSeq = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')?.seq as number
    await ctx.events.append({ actor: 'alpha-triage', kind: 'routed', inputSeq: routedSeq, ref: 'alpha-architect', text: '转发给 architect' })
    await controller.sendUserInput(1, '写进终端后撞限额')
    await waitFor(() => expect(triageWrites()).toHaveLength(2))
    // triage 自己撞限额
    q.advance(5000)
    errorOf = { role: 'triage', at: nowAt(-1000) }
    await controller.quota.scan()
    expect(ctx.sessions.list().find((r) => r.role === 'triage')?.status).toBe('dormant')
    expect(ctx.bridge.pending).toBe(1) // 只有没转发的那条
    ptyWrites.length = 0
    await resetAndWakeTriage()
    await waitFor(() => expect(triageWrites()).toHaveLength(1))
    expect(triageWrites()[0]).toContain('写进终端后撞限额')
    expect(triageWrites()[0]).not.toContain('已经转发的')
  })

  it('C app 重启：限额期间排队的消息落盘，重启后按序补送；重复重发不产生第二份', async () => {
    let ctx = await boot()
    errorOf = { role: 'architect', at: nowAt(-60_000) }
    await controller.quota.scan()
    for (const t of ['一', '二', '三']) await controller.sendUserInput(1, `消息${t}`)
    expect(ctx.bridge.pending).toBe(3)
    await waitFor(async () => expect(JSON.parse(await readFile(join(paths.projectDir('alpha'), 'pending-injections.json'), 'utf8'))).toHaveLength(3))
    // 重启：新控制器恢复落盘的队列与限额状态
    ptyWrites.length = 0
    started.length = 0
    ctx = await boot()
    await waitFor(() => expect(ctx.bridge.pending).toBe(3))
    await controller.quota.scan() // 恢复持久化的限额与定时
    expect(controller.quota.engine.limitOf('official')).toBeDefined()
    expect(triageWrites()).toEqual([])
    // 重启后用户对其中一条点「重新发送」：不会多出一份
    const first = (await controller.listEvents(1)).find((e) => e.kind === 'user_input')
    await controller.resendInput(1, first?.seq as number)
    expect(ctx.bridge.pending).toBe(3)
    await resetAndWakeTriage()
    await waitFor(() => expect(triageWrites()).toHaveLength(3))
    expect(triageWrites().map((w) => /消息(.)/.exec(w)?.[1])).toEqual(['一', '二', '三'])
    await waitFor(async () => expect(JSON.parse(await readFile(join(paths.projectDir('alpha'), 'pending-injections.json'), 'utf8'))).toHaveLength(0))
  })

  it('没有限额时行为不变：triage 空闲时写出；超过 2 分钟没转发照常告警', async () => {
    await boot()
    await controller.sendUserInput(1, '普通消息')
    await triageReady()
    await waitFor(() => expect(triageWrites()).toHaveLength(1))
    expect(await alerts()).toEqual([])
    await controller.checkUndelivered(Date.now() + 3 * MIN)
    expect((await alerts()).length).toBe(1)
  })

  describe('triage 回合结束仍未转发 → app 兜底转给 architect（TK-518）', () => {
    const GRACE = 30_000
    const architectWrites = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-architect:'))
    const routedOf = async (seq: number): Promise<string[]> => (buildRouting(await controller.listEvents(1)).routes.get(seq) ?? []).map((r) => `→ ${r.target}: ${r.summary}`)
    const fallbackNotes = async (): Promise<string[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'session_status' && e.text.includes('兜底')).map((e) => e.text)

    /** 发一条普通输入（不 @、不回复），triage 空闲时写出；返回输入编号。 */
    async function sendPlain(text = '怎样启动 demo？'): Promise<number> {
      await boot()
      await controller.sendUserInput(1, text)
      await triageReady()
      await waitFor(() => expect(triageWrites()).toHaveLength(1))
      return (await controller.listEvents(1)).find((e) => e.kind === 'user_input')?.seq as number
    }

    it('idle 满宽限期仍无转发记录 → 投递给 architect、记 routed 与兜底事件，不再告警；同一输入只兜底一次', async () => {
      const seq = await sendPlain()
      await watchTerminal('bg-alpha-architect')
      ptyData.get('bg-alpha-architect')?.('\x1b[?2004h')
      const t0 = Date.now()
      await controller.checkUndelivered(t0 + 5_000) // 第一次观察到 idle，开始计宽限期
      expect(await fallbackNotes()).toEqual([])
      await controller.checkUndelivered(t0 + 5_000 + GRACE - 1_000) // 宽限期内不兜底
      expect(await fallbackNotes()).toEqual([])
      await controller.checkUndelivered(t0 + 5_000 + GRACE)
      expect(await fallbackNotes()).toHaveLength(1)
      await waitFor(() => expect(architectWrites().some((w) => w.includes(`[input #${seq}]`) && w.includes('用户消息：怎样启动 demo？'))).toBe(true))
      await waitFor(async () => expect(await routedOf(seq)).toEqual([expect.stringContaining('alpha-architect')]))
      await controller.checkUndelivered(t0 + 10 * MIN)
      await controller.checkUndelivered(t0 + 11 * MIN)
      expect(await fallbackNotes()).toHaveLength(1)
      expect(await routedOf(seq)).toHaveLength(1)
      expect(await alerts()).toEqual([])
      expect(triageWrites()).toHaveLength(1) // 不再重发给 triage
    })

    it('宽限期内 triage 补了 route_note，或用 inputSeq 回复了用户 → 不兜底', async () => {
      const seq = await sendPlain()
      const ctx = ctxOf()
      const t0 = Date.now()
      await controller.checkUndelivered(t0 + 5_000)
      await ctx.events.append({ actor: 'alpha-triage', kind: 'message_to_user', text: '直接回答', inputSeq: seq })
      await controller.checkUndelivered(t0 + 5_000 + 2 * GRACE)
      expect(await fallbackNotes()).toEqual([])
      expect(await routedOf(seq)).toEqual([])
      expect(architectWrites()).toEqual([])
    })

    it('没有 architect：不兜底，输入留给未送达告警', async () => {
      await sendPlain()
      const ctx = ctxOf()
      const names = ctx.sessionNames as Record<string, string | undefined>
      const saved = names['architect']
      delete names['architect']
      try {
        const t0 = Date.now()
        await controller.checkUndelivered(t0 + 5_000)
        await controller.checkUndelivered(t0 + 5_000 + GRACE)
        await controller.checkUndelivered(t0 + 3 * MIN)
        expect(await fallbackNotes()).toEqual([])
        expect((await alerts()).length).toBe(1)
      } finally {
        if (saved !== undefined) names['architect'] = saved
      }
    })

    it('显式 @ 指名的输入不兜底（仍走原来的转发与告警）', async () => {
      await boot()
      await controller.sendUserInput(1, '@architect 看一下')
      await triageReady()
      await waitFor(() => expect(triageWrites()).toHaveLength(1))
      const t0 = Date.now()
      await controller.checkUndelivered(t0 + 5_000)
      await controller.checkUndelivered(t0 + 5_000 + 2 * GRACE)
      expect(await fallbackNotes()).toEqual([])
    })
  })
})

describe('智能 Profile：网络变化暂停 / 确认恢复 / 取消（TK-333）', () => {
  const slotsOf = (model: string): ModelProfiles[string] =>
    Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model, modelProvider: 'claude-official' }])) as ModelProfiles[string]
  const GW_A = { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', interface: 'en0' }
  const GW_B = { ip: '192.168.1.1', mac: '11:22:33:44:55:66', interface: 'en0' }
  let gw: { ip: string; mac?: string; interface?: string } | undefined
  let quits: number
  let reads: number
  const make = (): AppController => {
    const clock = manualClock(0)
    return makeController({
      gateway: {
        read: async () => {
          reads++
          return gw
        },
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer
      },
      quitStopAll: () => void quits++,
      // 与真实启动一致：从数据目录读 settings.json（重启 app 的用例需要）
      settings: { claudePath: '/bin/claude', ...loadSettings(paths.dataDir) }
    })
  }
  /** 连续读两次网关（防抖）并等网络确认流程处理完 */
  const detect = async (): Promise<void> => {
    await controller.smartNetwork.watcher.check('t1')
    await controller.smartNetwork.watcher.check('t2')
    await controller.smartNetwork.refresh()
  }
  const rtOf = (slug: string, role: string) => controller.contexts.get(slug)?.sessions.list().find((r) => r.role === role)

  beforeEach(async () => {
    await controller.disposeAsync()
    gw = GW_A
    quits = 0
    reads = 0
    controller = make()
    await controller.updateSettings({ modelProfiles: { 公司: slotsOf('opus'), 家里: slotsOf('haiku') } })
    await controller.updateSettings({ smartProfiles: { 自动: { kind: 'smart', gateways: [{ ip: GW_A.ip, mac: GW_A.mac, profile: '公司' }] } } })
  })

  it('没有项目引用智能 Profile 时不检测网络', async () => {
    await controller.openProject(1, 'alpha')
    await controller.smartNetwork.refresh()
    expect(controller.smartNetwork.watcher.isRunning).toBe(false)
    expect(reads).toBe(0)
  })

  it('网络变化只暂停使用该智能 Profile 的会话；确认后恢复并按映射的静态 Profile 启动；没有映射时选择并保存', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await controller.updateSession(1, 'worker-1', { profileSlot: 'worker-high' })
    await controller.updateSession(2, 'worker-1', { profileSlot: 'worker-high' })
    await controller.updateProjectSettings(2, { modelProfile: '公司' })
    await controller.updateProjectSettings(1, { modelProfile: '自动' })
    expect(controller.smartNetwork.watcher.isRunning).toBe(true)
    await detect()
    // 只暂停 alpha 绑定槽位的 worker-1：beta（静态 Profile）与 alpha 未绑定槽位的会话不受影响
    expect(stopped).toContain('bg-alpha-worker-1')
    expect(stopped).not.toContain('bg-beta-worker-1')
    expect(stopped).not.toContain('bg-alpha-architect')
    expect(rtOf('alpha', 'worker-1')).toMatchObject({ status: 'dormant', networkHold: '自动' })
    const view = controller.smartNetwork.view()
    expect(view.pending).toEqual([{ smart: '自动', gateway: GW_A, mapped: '公司', paused: ['alpha/alpha-worker-1'] }])
    expect(broadcasts.some((b) => b.channel === IPC_PUSH.networkState)).toBe(true)

    await controller.smartNetwork.gate.confirm('自动', '公司')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'opus' })
    expect(rtOf('alpha', 'worker-1')?.networkHold).toBeUndefined()

    // 换到没有映射的网络：暂停 → 选择「家里」→ 保存映射，按新静态 Profile 启动
    gw = GW_B
    await detect()
    expect(rtOf('alpha', 'worker-1')?.networkHold).toBe('自动')
    expect(controller.smartNetwork.view().pending[0]).toMatchObject({ smart: '自动', gateway: GW_B, previous: '公司' })
    expect(controller.smartNetwork.view().pending[0]?.mapped).toBeUndefined()
    await controller.smartNetwork.gate.confirm('自动', '家里')
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'haiku' })
    expect(controller.deps.settings.smartProfiles?.['自动']?.gateways).toContainEqual({ ip: GW_B.ip, mac: GW_B.mac, profile: '家里' })
    const texts = (await controller.listEvents(1)).map((e) => e.text)
    expect(texts.some((t) => t.includes('alpha-worker-1 网络切换后改用静态 Profile 家里：模型 opus → haiku'))).toBe(true)
    expect(texts.some((t) => t.includes('已确认网络 192.168.1.1（MAC 11:22:33:44:55:66，en0）：智能 Profile 自动 使用静态 Profile 家里（已保存映射）'))).toBe(true)
    expect((await controller.listEvents(2)).some((e) => e.text.includes('智能 Profile'))).toBe(false)

    // 回到确认过的网络（IP + MAC 都匹配）：不弹框，自动换回「公司」并重启会话（D-148）
    gw = GW_A
    await detect()
    expect(controller.smartNetwork.view().pending).toEqual([])
    expect(rtOf('alpha', 'worker-1')?.networkHold).toBeUndefined()
    expect(started.at(-1)).toEqual({ name: 'alpha-worker-1', model: 'opus' })
  })

  it('取消：终止全部 agent 并退出；下次启动时确认前不启动使用该智能 Profile 的会话', async () => {
    await controller.openProject(1, 'alpha')
    await controller.updateSession(1, 'architect', { profileSlot: 'plan' })
    await controller.updateProjectSettings(1, { modelProfile: '自动' })
    await detect()
    await controller.smartNetwork.gate.cancel()
    expect(quits).toBe(1)
    // 模拟退出：全部 agent 已停止；重新启动 app
    alive = []
    await controller.disposeAsync()
    controller = make()
    started = []
    await controller.openProject(1, 'alpha')
    expect(started.map((s) => s.name)).not.toContain('alpha-architect')
    expect(started.map((s) => s.name)).toContain('alpha-triage') // 写死模型的会话照常启动
    expect(rtOf('alpha', 'architect')).toMatchObject({ status: 'dormant', networkHold: '自动' })
    await detect()
    expect(controller.smartNetwork.view().pending.map((p) => p.smart)).toEqual(['自动'])
    await controller.smartNetwork.gate.confirm('自动', '公司')
    expect(started.at(-1)).toEqual({ name: 'alpha-architect', model: 'opus' })
  })

  it('静态 Profile 被智能 Profile 映射时不能删除；默认 Profile 可以设为智能 Profile', async () => {
    await expect(controller.updateSettings({ modelProfiles: { 家里: slotsOf('haiku') } })).rejects.toThrow(/正被智能 Profile 自动 的网络映射使用/)
    await controller.updateSettings({ defaultModelProfile: '自动' })
    expect(controller.deps.settings.defaultModelProfile).toBe('自动')
  })
})

describe('消息直达 Architect（TK-555）', () => {
  const ctxOf = (slug = 'alpha'): ProjectContextT => {
    const c = controller.contexts.get(slug)
    if (!c) throw new Error('no ctx')
    return c
  }
  const ready = async (role: string, slug = 'alpha'): Promise<void> => {
    await watchTerminal(`bg-${slug}-${role}`)
    ptyData.get(`bg-${slug}-${role}`)?.('\x1b[?2004h')
  }
  const writesTo = (role: string, slug = 'alpha'): string[] => ptyWrites.filter((w) => w.startsWith(`bg-${slug}-${role}:`) && /\[input #\d+\]\n/.test(w))
  const turnOn = (): Promise<unknown> => controller.updateProjectSettings(1, { directToArchitect: true })
  const turnOff = (): Promise<unknown> => controller.updateProjectSettings(1, { directToArchitect: null })
  const inputs = async (): Promise<FlagshipEvent[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'user_input')
  /** 每条输入送给了谁：直接送达看送达记录（TK-560），其余看 routed 事件 */
  const routed = async (): Promise<{ inputSeq: number; text: string }[]> => [...buildRouting(await controller.listEvents(1)).routes].flatMap(([inputSeq, list]) => list.map((r) => ({ inputSeq, text: `→ ${r.target}: ${r.summary}` })))
  const roles = async (): Promise<string[]> => (await controller.getSessions(1)).map((s) => s.role)
  /** 收尾：空闲满宽限期后停止两个角色（时间由参数给，不等真实时间） */
  const settleAll = async (): Promise<void> => {
    for (let i = 1; i <= 4; i++) await controller.roleSwitch.settle(ctxOf(), Date.now() + i * 61_000)
  }

  describe('每条入口', () => {
    beforeEach(async () => {
      await controller.openProject(1, 'alpha')
      await turnOn()
      await ready('architect')
      await ready('worker-1')
    })
    afterEach(() => expect(writesTo('triage')).toEqual([]))

    const expectOnly = async (role: string, tail: string): Promise<void> => {
      const seq = (await inputs()).at(-1)?.seq
      await waitFor(() => expect(writesTo(role).filter((w) => w.includes(`[input #${seq}]\n${tail}`))).toHaveLength(1))
      await waitFor(async () => expect((await routed()).filter((e) => e.inputSeq === seq).map((e) => e.text)).toEqual([`→ alpha-${role}: 直接送达`]))
    }

    it('主入口：没有 @ → architect，原文一字不差', async () => {
      await controller.sendUserInput(1, '改一下  卡片\n第二行 `code` <b>')
      await expectOnly('architect', '用户消息：改一下  卡片\n第二行 `code` <b>')
      expect(writesTo('worker-1')).toEqual([])
    })

    it('@ 一个会话 → 只给它；@ 多个 → 逐个送达；@ 已停用的角色 → architect', async () => {
      await controller.sendUserInput(1, '@worker-1 先停一下')
      await expectOnly('worker-1', '用户消息：@worker-1 先停一下')
      expect(writesTo('architect')).toEqual([])
      await controller.sendUserInput(1, '@worker-1 @architect 对一下')
      const seq = (await inputs()).at(-1)?.seq
      await waitFor(async () => expect((await routed()).filter((e) => e.inputSeq === seq).map((e) => e.text).sort()).toEqual(['→ alpha-architect: 直接送达', '→ alpha-worker-1: 直接送达']))
      await controller.sendUserInput(1, '@task-manager 把 TK-1 提为 P0')
      await expectOnly('architect', '用户消息：@task-manager 把 TK-1 提为 P0')
    })

    it('回复会话的消息 → 该会话（带引用）；回复已停用角色的消息 → architect', async () => {
      const a = await ctxOf().events.append({ actor: 'alpha-worker-1', kind: 'message_to_user', text: '做完了' })
      await controller.sendUserInput(1, '再改一处', [], a.seq)
      const s1 = (await inputs()).at(-1)?.seq
      await waitFor(() => expect(writesTo('worker-1').at(-1)).toMatch(new RegExp(`\\[input #${s1}\\]\\n\\[回复 #${a.seq} alpha-worker-1 .*："做完了"\\]\\n用户消息：再改一处`)))
      const b = await ctxOf().events.append({ actor: 'alpha-task-manager', kind: 'message_to_user', text: '已提为 P0' })
      await controller.sendUserInput(1, '谢谢，再查一下', [], b.seq)
      const s2 = (await inputs()).at(-1)?.seq
      await waitFor(() => expect(writesTo('architect').at(-1)).toMatch(new RegExp(`\\[input #${s2}\\]\\n\\[回复 #${b.seq} alpha-task-manager .*："已提为 P0"\\]\\n用户消息：谢谢，再查一下`)))
    })

    it('阶段、Roadmap：交 architect，保留对象标记', async () => {
      const p = await ctxOf().board.createPhase({ title: '稳定期', goal: 'g', actor: 'alpha-architect' })
      await controller.sendToObject(1, 'phase', p.id, '改目标')
      await expectOnly('architect', `用户消息：[关于阶段 ${p.id}]\n改目标`)
      await controller.sendToRoadmap(1, undefined, '合并两个阶段')
      await expectOnly('architect', '用户消息：[关于 Roadmap]\n合并两个阶段')
    })

    it('@ 计划任务 → architect，正文开头标明要调整的对象', async () => {
      await ctxOf().schedulers.create({ title: '每日合并', name: 'daily-merge', cron: '0 9 * * *', task: { title: '合并', body: 'b', priority: 'P2' }, createdBy: 'alpha-architect' })
      await controller.sendUserInput(1, '@daily-merge 改成 10 点')
      await expectOnly('architect', '用户消息：[调整 scheduler daily-merge]\n@daily-merge 改成 10 点')
    })

    it('从别的项目移过来的消息也直接送达', async () => {
      await controller.openProject(2, 'beta')
      await controller.sendUserInput(2, '发错项目了')
      const seq = (await controller.listEvents(2)).find((e) => e.kind === 'user_input')?.seq ?? 0
      await controller.moveUserInput(2, seq, 'alpha')
      await waitFor(() => expect(writesTo('architect').some((w) => w.includes('发错项目了'))).toBe(true))
    })
  })

  /** 运行状态页（TK-558）据此算送达耗时 */
  const runLog = async (): Promise<string[]> => (await readFile(join(paths.projectDir('alpha'), 'run-log.jsonl'), 'utf8')).split('\n').filter((l) => l.includes('"delivery"'))

  it('收件人忙碌：用户消息立即写出并记「正忙」，app 事件仍等空闲', async () => {
    alive = alive.map((a) => (a.name === 'alpha-architect' ? { ...a, status: 'busy' as const } : a))
    await controller.openProject(1, 'alpha')
    await turnOn()
    await ready('architect')
    controller.injection.injectorFor(ctxOf(), 'alpha-architect').enqueueOnce('ev', '[flagship-event] 走一步', 'reminder')
    await controller.sendUserInput(1, '停')
    await waitFor(() => expect(writesTo('architect')).toHaveLength(1))
    expect(ptyWrites.some((w) => w.includes('走一步'))).toBe(false)
    await waitFor(async () => expect((await routed()).at(-1)?.text).toBe('→ alpha-architect: 已送达（收件人正忙）'))
    const seq = (await routed()).at(-1)?.inputSeq
    await waitFor(async () => expect((await runLog()).map((l) => JSON.parse(l) as unknown)).toEqual([expect.objectContaining({ key: `input:${seq}`, session: 'alpha-architect' })]))
  })

  /** 建一个 architect 订阅、等用户回答的讨论 */
  const askDiscussion = async (): Promise<string> => {
    const d = await ctxOf().board.createDiscussion({ title: '方案', body: 'b', needsUser: true, createdBy: 'alpha-architect' })
    return d.id
  }

  /** 时间线上这条回复的送达记录 */
  const replyDeliveries = async (): Promise<string[]> => (await controller.listEvents(1)).filter((e) => e.kind === 'discussion_replied').flatMap((e) => (e.deliveredTo ?? []).map((d) => d.session))

  it('收件人忙碌：用户的讨论回复立即写出，时间线送达记录只有一份（TK-582）', async () => {
    alive = alive.map((a) => (a.name === 'alpha-architect' ? { ...a, status: 'busy' as const } : a))
    await controller.openProject(1, 'alpha')
    await ready('architect')
    const id = await askDiscussion()
    controller.injection.injectorFor(ctxOf(), 'alpha-architect').enqueueOnce('ev', '[flagship-event] 走一步', 'reminder')
    await controller.replyDiscussion(1, id, '按方案 A')
    await waitFor(() => expect(writesTo('architect').some((w) => w.includes('按方案 A'))).toBe(true))
    expect(ptyWrites.some((w) => w.includes('走一步'))).toBe(false)
    await waitFor(async () => expect(await replyDeliveries()).toEqual(['alpha-architect']))
    expect(await routed()).toEqual([])
  })

  it('讨论回复写出前退出 app：重启后送达一次并删掉落盘条目（TK-582）', async () => {
    await controller.openProject(1, 'alpha')
    const id = await askDiscussion()
    await controller.replyDiscussion(1, id, '重启后还要在') // 终端没就绪，还没写出
    const file = join(paths.projectDir('alpha'), 'pending-injections.json')
    await waitFor(async () => expect(await readFile(file, 'utf8')).toContain('重启后还要在'))
    expect(writesTo('architect')).toEqual([])
    await controller.disposeAsync()
    ptyWrites = []
    ptyData = new Map()
    controller = makeController()
    await controller.openProject(1, 'alpha')
    await ready('architect')
    await waitFor(() => expect(writesTo('architect').filter((w) => w.includes('重启后还要在'))).toHaveLength(1))
    await waitFor(async () => expect(await readFile(file, 'utf8')).not.toContain('重启后还要在'))
    await waitFor(async () => expect(await replyDeliveries()).toEqual(['alpha-architect']))
  })

  it('送达前退出 app：重启后送达且只送一次', async () => {
    await controller.openProject(1, 'alpha')
    await turnOn()
    await controller.sendUserInput(1, '重启后还要在') // 终端没就绪，还没写出
    const file = join(paths.projectDir('alpha'), 'pending-injections.json')
    await waitFor(async () => expect(await readFile(file, 'utf8')).toContain('重启后还要在'))
    expect(writesTo('architect')).toEqual([])
    await controller.disposeAsync()
    ptyWrites = []
    ptyData = new Map()
    controller = makeController()
    await controller.openProject(1, 'alpha')
    await ready('architect')
    await waitFor(() => expect(writesTo('architect')).toHaveLength(1))
    await waitFor(async () => expect(await readFile(file, 'utf8')).not.toContain('重启后还要在'))
    expect(await routed()).toHaveLength(1)
    await ready('architect')
    expect(writesTo('architect')).toHaveLength(1)
    expect(await runLog()).toHaveLength(1)
  })

  it('写进会话后、记账前退出：重启后从会话记录认出已送达，不再送第二次', async () => {
    await controller.openProject(1, 'alpha')
    await turnOn()
    await controller.sendUserInput(1, '已经写进去了')
    const seq = (await inputs())[0].seq
    const file = join(paths.projectDir('alpha'), 'pending-injections.json')
    await waitFor(async () => expect(await readFile(file, 'utf8')).toContain('已经写进去了'))
    await controller.disposeAsync()
    ptyWrites = []
    ptyData = new Map()
    controller = makeController({ readTranscriptTail: async () => `{"type":"queue-operation","content":"[input #${seq}]\\n用户消息：已经写进去了"}` })
    await controller.openProject(1, 'alpha')
    await waitFor(async () => expect(await readFile(file, 'utf8')).not.toContain('已经写进去了'))
    await ready('architect')
    expect(writesTo('architect')).toEqual([])
    expect((await routed()).map((e) => e.inputSeq)).toEqual([seq])
  })

  it('打开：立即隐藏，triage 队列里的输入改为直送，空闲后停止；重开项目保持；关闭后恢复', async () => {
    await controller.openProject(1, 'alpha')
    await controller.sendUserInput(1, '切换前发的') // triage 终端没就绪，还在它的队列里
    const p = await ctxOf().board.createPhase({ title: '稳定期', goal: 'g', actor: 'alpha-architect' })
    await controller.sendToObject(1, 'phase', p.id, '切换前的阶段消息')
    await turnOn()
    expect(await roles()).toEqual(['architect', 'worker-1', 'reviewer'])
    await ready('architect')
    await waitFor(() => expect(writesTo('architect')).toHaveLength(2))
    expect(writesTo('architect')[0]).toContain('用户消息：切换前发的')
    expect(writesTo('architect')[1]).toContain(`用户消息：[关于阶段 ${p.id}]\n切换前的阶段消息`)
    expect(stopped).toEqual([])
    await settleAll()
    expect(stopped).toEqual(['bg-alpha-triage', 'bg-alpha-task-manager'])

    await controller.disposeAsync()
    started = []
    controller = makeController()
    await controller.openProject(1, 'alpha')
    expect(await roles()).toEqual(['architect', 'worker-1', 'reviewer'])
    expect(started).toEqual([])

    await turnOff()
    await waitFor(() => expect(started.map((s) => s.name).sort()).toEqual(['alpha-task-manager', 'alpha-triage']))
    expect(await roles()).toEqual(ROLES)
    ptyWrites = []
    ptyData = new Map()
    await controller.sendUserInput(1, '关掉以后')
    expect(writesTo('architect')).toEqual([])
  })

  it('triage 收到却没转发的输入：停止它之后由 app 送达，不丢不重', async () => {
    await controller.openProject(1, 'alpha')
    await ready('triage')
    await controller.sendUserInput(1, '写给过 triage')
    await waitFor(() => expect(writesTo('triage')).toHaveLength(1))
    await turnOn()
    await ready('architect')
    expect(writesTo('architect')).toEqual([])
    await settleAll()
    await waitFor(() => expect(writesTo('architect')).toHaveLength(1))
    await waitFor(async () => expect(await routed()).toHaveLength(1))
    await settleAll()
    expect(writesTo('architect')).toHaveLength(1)
  })

  it('还没停下就关掉：不停止、不重启', async () => {
    await controller.openProject(1, 'alpha')
    await turnOn()
    await turnOff()
    await settleAll()
    expect(stopped).toEqual([])
    expect(started).toEqual([])
    expect(await roles()).toEqual(ROLES)
  })

  it('打开时通知 architect 并附上两个角色的 memory，原文件不动', async () => {
    await controller.openProject(1, 'alpha')
    await ctxOf().memory.append('triage', '用户喜欢简短的回复', 'user')
    await turnOn()
    await ready('architect')
    await waitFor(() => expect(ptyWrites.some((w) => w.includes('用户打开了「消息直达 Architect」') && w.includes('用户喜欢简短的回复'))).toBe(true))
    expect((await ctxOf().memory.read('triage')).content).toContain('用户喜欢简短的回复')
  })

  it('不再例行走查；依赖问题通知 architect，同一问题只通知一次', async () => {
    await controller.openProject(1, 'alpha')
    await turnOn()
    await ready('architect')
    const { board } = ctxOf()
    const a = await board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'alpha-architect' })
    const b = await board.createTask({ title: 'B', body: 'b', priority: 'P1', createdBy: 'alpha-architect', dependsOn: [a.id] })
    await board.updateTask(a.id, 'alpha-architect', { status: 'cancelled' })
    const notices = (): string[] => ptyWrites.filter((w) => w.includes('依赖检查发现'))
    await controller.checkTaskReviews(Date.now())
    await waitFor(() => expect(notices()).toHaveLength(1))
    expect(notices()[0]).toContain(`${b.id}《B》依赖的 ${a.id} 已取消`)
    await controller.checkTaskReviews(Date.now() + 60 * 60_000)
    expect(notices()).toHaveLength(1)
    expect(ptyWrites.some((w) => w.includes('例行走查'))).toBe(false)
  })

  it('超过 2 分钟没送达：标「未送达」；重新发送不会送两次', async () => {
    await controller.openProject(1, 'alpha')
    await turnOn()
    await controller.sendUserInput(1, '等会话准备好')
    const seq = (await inputs())[0].seq
    await controller.checkUndelivered(Date.now() + 3 * 60_000)
    expect((await controller.listEvents(1)).filter((e) => e.kind === 'error' && e.inputSeq === seq).map((e) => e.text)[0]).toContain('没有送达 alpha-architect')
    await controller.resendInput(1, seq)
    await ready('architect')
    await waitFor(() => expect(writesTo('architect')).toHaveLength(1))
    await waitFor(async () => expect(await routed()).toHaveLength(1))
  })

  it('没有 architect 会话的项目不能打开', async () => {
    await new ProjectStore(paths).save({ ...project('alpha'), sessions: project('alpha').sessions.filter((s) => s.role !== 'architect') })
    await controller.openProject(1, 'alpha')
    await expect(turnOn()).rejects.toThrow('没有 architect 会话')
  })
})

describe('app 自动合并的开关（TK-557）', () => {
  const ctxOf = (): ProjectContextT => {
    const c = controller.contexts.get('alpha')
    if (!c) throw new Error('no ctx')
    return c
  }
  const checks = { commands: ['true'] }
  const roles = async (): Promise<string[]> => (await controller.getSessions(1)).map((s) => s.role)
  const settle = (ms: number): Promise<void> => controller.roleSwitch.settle(ctxOf(), Date.now() + ms)
  const reviewerKeys = (): string[] => ctxOf().injectors.get('alpha-reviewer')?.keys() ?? []
  const reviewing = async (): Promise<string> => {
    const { board } = ctxOf()
    const t = await board.createTask({ title: 'x', body: 'b', priority: 'P1', createdBy: 'user', level: 3 })
    await board.dispatchTask(t.id, 'alpha-worker-1')
    await board.claimTask(t.id, 'alpha-worker-1', 'task/x')
    await board.updateTask(t.id, 'alpha-worker-1', { status: 'review' })
    return t.id
  }
  const requested = (id: string): Promise<unknown> => ctxOf().events.append({ actor: 'alpha-worker-1', kind: 'merge_requested', ref: id, text: `请求合并 ${id}` })

  beforeEach(async () => {
    const store = new ProjectStore(paths)
    const cfg = await store.get('alpha')
    if (!cfg) throw new Error('no cfg')
    await store.save({ ...cfg, sessions: cfg.sessions.map((s) => (s.role === 'reviewer' ? { ...s, cwd: 'worktree' as const } : s)) })
  })

  it('没有合并检查时不能打开；打开后不能清除合并检查', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.updateProjectSettings(1, { appMerge: true })).rejects.toThrow('还没有设置合并检查')
    expect(ctxOf().cfg.appMerge).toBeUndefined()
    await controller.updateProjectSettings(1, { appMerge: true, mergeChecks: checks })
    await expect(controller.updateProjectSettings(1, { mergeChecks: null })).rejects.toThrow('不能清除合并检查')
    expect(ctxOf().cfg.directToArchitect).toBeUndefined() // 两个开关互不依赖
  })

  it('子仓库：手工添加后写进 worker 的提示词，并改由 app 合并；移除后都恢复', async () => {
    const repo = join(tmp, 'sub-root')
    const lib = join(repo, 'deep/x/lib')
    await mkdir(lib, { recursive: true })
    for (const d of [repo, lib]) execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: d })
    await new ProjectStore(paths).save({ ...project('alpha'), repoPath: repo })
    await controller.openProject(1, 'alpha')
    const prompt = (role: string): Promise<string> => readFile(join(ctxOf().dir, 'prompts', `${role}.md`), 'utf8')
    await expect(controller.updateProjectSettings(1, { subRepos: [{ path: '../x' }] })).rejects.toThrow('不能超出项目目录')
    await expect(controller.updateProjectSettings(1, { subRepos: [{ path: 'deep/x' }] })).rejects.toThrow('不是独立的 git 仓库')
    await controller.updateProjectSettings(1, { subRepos: [{ path: 'deep/x/lib/', checks: ['make check'] }] })
    expect(ctxOf().cfg.subRepos).toEqual([{ path: 'deep/x/lib', manual: true, checks: ['make check'] }])
    expect(await prompt('reviewer')).not.toContain('## 子仓库（项目设置）')
    expect([await roles(), ctxOf().appMerge.view().enabled]).toEqual([ROLES.filter((r) => r !== 'reviewer'), true]) // 不用先设合并检查
    expect(await prompt('worker-1')).toContain('同名任务分支')
    expect(await prompt('architect')).not.toContain('## 子仓库（项目设置）')
    await controller.updateProjectSettings(1, { subRepos: [] })
    expect(ctxOf().cfg.subRepos).toBeUndefined()
    expect(await prompt('worker-1')).not.toContain('## 子仓库（项目设置）')
    expect([await roles(), ctxOf().appMerge.view().enabled]).toEqual([ROLES, false])
  })

  it('升级前就有子仓库、由 reviewer 合并的：第一次打开时改由 app 合并，reviewer 做完手上的再停；不看它有没有自己的 worktree', async () => {
    const repo = join(tmp, 'sub-root')
    const lib = join(repo, 'libs/web')
    await mkdir(lib, { recursive: true })
    for (const d of [repo, lib]) execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: d })
    const store = new ProjectStore(paths)
    const cfg = await store.get('alpha')
    if (!cfg) throw new Error('no cfg')
    await store.save({ ...cfg, repoPath: repo, subRepos: [{ path: 'libs/web' }], sessions: cfg.sessions.map((s) => (s.role === 'reviewer' ? { ...s, cwd: 'integration' as const } : s)) })
    await controller.openProject(1, 'alpha')
    const switched = async (): Promise<number> => (await controller.listEvents(1)).filter((e) => e.text.startsWith('已打开「app 自动合并」')).length
    await waitFor(async () => expect(await switched()).toBe(1))
    expect(await roles()).toEqual(ROLES.filter((r) => r !== 'reviewer'))
    expect(ctxOf().cfg.appMerge).toBeUndefined() // 用户自己的开关不动
    // 只在第一次切换
    await ctxOf().subRepoList.open()
    expect(await switched()).toBe(1)
    // 关不掉：开关只记下用户的选择
    await controller.updateProjectSettings(1, { appMerge: true })
    await controller.updateProjectSettings(1, { appMerge: null })
    expect([ctxOf().appMerge.view().enabled, await switched()]).toEqual([true, 1])
  })

  it('合入后推送工作分支：默认不推；打开后合入主工作分支才推，子任务合入父任务分支不推；直改合入也推', async () => {
    const repo = join(tmp, 'push-repo')
    const up = join(tmp, 'push-up')
    for (const d of [repo, up]) await mkdir(d)
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(repo, 'init', '-q', '-b', 'main')
    git(up, 'init', '-q', '-b', 'other')
    git(repo, 'config', 'user.name', 'T')
    git(repo, 'config', 'user.email', 't@example.invalid')
    git(repo, 'commit', '-q', '--allow-empty', '-m', '1')
    git(repo, 'remote', 'add', 'origin', up)
    await new ProjectStore(paths).save({ ...project('alpha'), repoPath: repo })
    await controller.openProject(1, 'alpha')
    const ctx = ctxOf()
    const asked = vi.spyOn(ctx.branchPush, 'request')
    const merge = async (over: { parentId?: string } = {}): Promise<void> => {
      const t = await ctx.board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'user' })
      if (over.parentId !== undefined) await ctx.board.editTask(t.id, 'flagship', undefined, (x) => void (x.parentId = over.parentId))
      await ctx.board.editTask(t.id, 'flagship', undefined, (x) => void (x.status = 'review'))
      await ctx.board.updateTask(t.id, 'flagship', { status: 'merged' })
    }
    const heads = (): string => git(up, 'for-each-ref', '--format=%(refname) %(objectname)')
    await merge()
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(1))
    await asked.mock.results[0]?.value
    expect([controller.branchPushView(1), heads()]).toEqual([{ enabled: false, running: false }, ''])
    await expect(controller.branchPushRetry(1)).rejects.toThrow('没有打开')

    await controller.updateProjectSettings(1, { pushAfterMerge: true })
    expect(ctx.cfg.pushAfterMerge).toBe(true)
    await merge({ parentId: 'TK-99' })
    await merge()
    await waitFor(() => expect(heads()).toBe(`refs/heads/main ${git(repo, 'rev-parse', 'main')}`))
    expect(asked).toHaveBeenCalledTimes(2) // 子任务没有触发
    await waitFor(() => expect(controller.branchPushView(1)?.last?.repos).toEqual([{ state: 'pushed' }]))

    git(repo, 'switch', '-q', '--detach')
    git(repo, 'commit', '-q', '--allow-empty', '-m', '直改')
    const quick = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'switch', '-q', 'main')
    const { land } = (ctx.quick as unknown as { d: { land: (c: string) => Promise<{ kind: string }> } }).d
    expect(await land(quick)).toMatchObject({ kind: 'landed' })
    await waitFor(() => expect(heads()).toBe(`refs/heads/main ${quick}`))

    await controller.updateProjectSettings(1, { pushAfterMerge: null })
    expect(ctx.cfg).not.toHaveProperty('pushAfterMerge')
  })

  it('父任务与子任务：没打开时不能建；有没收尾的父任务时不能关', async () => {
    await controller.openProject(1, 'alpha')
    const mk = (): Promise<{ id: string }> => ctxOf().board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'alpha-architect', tentative: true })
    await expect(mk()).rejects.toThrow('app 自动合并')
    await controller.updateProjectSettings(1, { appMerge: true, mergeChecks: checks })
    const m = await mk()
    await expect(controller.updateProjectSettings(1, { appMerge: null })).rejects.toThrow(m.id)
    expect(ctxOf().cfg.appMerge).toBe(true)
  })

  it('打开：reviewer 立即隐藏，做完手上的才停；期间 app 不动它的目录，新请求不再给它', async () => {
    await controller.openProject(1, 'alpha')
    const id = await reviewing()
    await requested(id)
    await waitFor(() => expect(reviewerKeys()).toContain(`merge-request:${id}`))
    let branch: string | undefined = `review/${id}-20260101000000`
    ctxOf().mergeWorktreeBranch = async () => branch
    await controller.updateProjectSettings(1, { appMerge: true, mergeChecks: checks })
    expect(await roles()).toEqual(ROLES.filter((r) => r !== 'reviewer'))
    expect(reviewerKeys().filter((k) => k.startsWith('merge-request'))).toEqual([]) // 没开始的收回
    await settle(0)
    await settle(61_000)
    expect(stopped).toEqual([]) // 手上的合并还没做完
    await waitFor(() => expect(ctxOf().appMerge.view()).toMatchObject({ enabled: true, queue: [id], waiting: '等 reviewer 做完手上的' }))
    await requested(id)
    expect(ctxOf().appMerge.active).toBeUndefined()
    expect(reviewerKeys().filter((k) => k.startsWith('merge-request'))).toEqual([])
    branch = undefined
    await settle(62_000)
    await settle(130_000)
    expect(stopped).toEqual(['bg-alpha-reviewer'])
  })

  it('合并目录：打开后在 merge 里合并，数据目录留下归属标记；没打开时不建（D-161）', async () => {
    await controller.openProject(1, 'alpha')
    const first = await reviewing()
    await requested(first)
    await waitFor(() => expect(reviewerKeys()).toContain(`merge-request:${first}`))
    const mark = join(ctxOf().dir, 'merge-dir.json')
    expect(existsSync(mark)).toBe(false)
    await controller.updateProjectSettings(1, { appMerge: true, mergeChecks: checks })
    await settle(0)
    await settle(61_000)
    expect(stopped).toEqual(['bg-alpha-reviewer'])
    await requested(first)
    // 只看自己数据目录里的标记：ensureCalls 会混进上一条用例晚到的调用
    await waitFor(async () => expect(await readFile(mark, 'utf8')).toContain('ready'))
    expect(ensureCalls.some((c) => c.dir === '/wt/merge')).toBe(true)
  })

  it('关闭：先等 app 做完手上的，再启动 reviewer，并把待合并的任务交给它', async () => {
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { appMerge: true, mergeChecks: checks })
    await settle(0)
    await settle(61_000)
    expect(stopped).toEqual(['bg-alpha-reviewer'])
    let finish = (): void => undefined
    ctxOf().appMerge.stopped = () => new Promise<void>((resolve) => (finish = resolve))
    const id = await reviewing()
    await controller.updateProjectSettings(1, { appMerge: null }) // 不等合并做完就保存好
    expect(started.map((s) => s.name)).toEqual([])
    finish()
    await waitFor(() => expect(started.map((s) => s.name)).toEqual(['alpha-reviewer']))
    expect(reviewerKeys()).toContain(`merge-request:${id}`)
  })

  it.each(['appMerge', 'fullTest'] as const)('%s 正在运行时，项目不算空闲（休眠与后台自动关闭）', async (what) => {
    await controller.openProject(1, 'alpha')
    const idle = await inspectBackground(ctxOf())
    const working = vi.spyOn(ctxOf()[what] as { working: boolean }, 'working', 'get').mockReturnValue(true)
    expect((await inspectBackground(ctxOf())).busySessions).toBe(idle.busySessions + 1)
    const now = Date.now()
    await controller.checkHibernate(now + 60 * 60_000)
    await controller.checkHibernate(now + 120 * 60_000)
    expect(ctxOf().sessions.list().some((s) => s.status === 'dormant')).toBe(false)
    working.mockRestore()
    await controller.checkHibernate(now + 180 * 60_000)
    await controller.checkHibernate(now + 240 * 60_000)
    expect(ctxOf().sessions.list().some((s) => s.status === 'dormant')).toBe(true)
  })
})

describe('调研交给只读临时 agent', () => {
  const ctxOf = (): ProjectContextT => controller.contexts.get('alpha') as ProjectContextT
  const toArchitect = (): string[] => ptyWrites.filter((w) => w.startsWith('bg-alpha-architect:'))
  const ready = async (): Promise<void> => {
    await watchTerminal('bg-alpha-architect')
    ptyData.get('bg-alpha-architect')?.('\x1b[?2004h')
  }

  it('要和「消息直达 Architect」一起打开；只关后者时一起关掉；不停用任何角色', async () => {
    await controller.openProject(1, 'alpha')
    await expect(controller.updateProjectSettings(1, { research: true })).rejects.toThrow('一起打开')
    await expect(ctxOf().research.start({ question: 'q' })).rejects.toThrow('没有打开')
    await controller.updateProjectSettings(1, { directToArchitect: true, research: true })
    expect(ctxOf().cfg).toMatchObject({ directToArchitect: true, research: true })
    expect(await controller.researchView(1)).toEqual({ items: [] })
    const texts = (await controller.listEvents(1)).map((e) => e.text)
    expect(texts.some((t) => t.includes('调研交给只读临时 agent'))).toBe(true)
    await controller.updateProjectSettings(1, { directToArchitect: null })
    expect(ctxOf().cfg.research).toBeUndefined()
  })

  it('app 重启后：上次没送到的报告排在用户的下一条消息前面，一次写出，之后不再送', async () => {
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { directToArchitect: true, research: true })
    const r = await ctxOf().research.store.create({ question: '合成问题', inputSeq: 1, createdAt: new Date().toISOString() })
    await ctxOf().research.store.update(r.id, (x) => void Object.assign(x, { status: 'done', answer: '全文', summary: '合成摘要', userSentAt: 'x' }))
    await controller.disposeAsync()
    controller = makeController()
    await controller.openProject(1, 'alpha')
    await ready()
    await controller.sendUserInput(1, '接着做')
    await waitFor(() => expect(toArchitect().filter((w) => w.includes('接着做'))).toHaveLength(1))
    const all = toArchitect().join('')
    expect(all.split('调研报告 R-1（完成）')).toHaveLength(2)
    expect(all).toMatch(/合成摘要[\s\S]*===== 以下是新消息 =====[\s\S]*用户消息：接着做/)
    await waitFor(async () => expect((await ctxOf().research.store.get('R-1')).leadSentAt).toBeDefined())
  })

  it('用户回复调研助手的消息：送给 Architect，引用里有调研编号', async () => {
    await controller.openProject(1, 'alpha')
    await controller.updateProjectSettings(1, { directToArchitect: true, research: true })
    await ready()
    const m = await ctxOf().events.append({ actor: RESEARCH_ACTOR, kind: 'message_to_user', text: '**调研 R-4**：合成问题\n\n合成回答' })
    await controller.sendUserInput(1, '那第二种情况呢', [], m.seq)
    await waitFor(() => expect(toArchitect().filter((w) => /R-4[\s\S]*那第二种情况呢/.test(w))).toHaveLength(1))
  })

  it('有调研在跑时项目不算空闲', async () => {
    await controller.openProject(1, 'alpha')
    const idle = await inspectBackground(ctxOf())
    vi.spyOn(ctxOf().research, 'working', 'get').mockReturnValue(true)
    expect((await inspectBackground(ctxOf())).busySessions).toBe(idle.busySessions + 1)
  })
})
