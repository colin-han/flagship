import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppController, type WindowHost } from '../../src/main/appController'
import { resolveAppPaths, type AppPaths } from '../../src/main/paths'
import type { PtyProcess } from '../../src/main/session/ptyHub'
import { defaultSessions, ProjectStore } from '../../src/main/store/projectStore'
import { IPC_PUSH } from '../../src/shared/ipc'
import type { AgentListEntry, ProjectConfig } from '../../src/shared/types'

const project = (slug: string): ProjectConfig => ({
  slug,
  name: `Project ${slug}`,
  repoPath: '/repo',
  mainBranch: 'main',
  goal: 'g',
  worktreeRoot: '/wt',
  // 全部在主仓库运行，避免触发 worktree 逻辑；角色须是提示词模板支持的内置角色。
  sessions: defaultSessions().map((s) => ({ ...s, cwd: 'repo' as const }))
})
const ROLES = ['triage', 'architect', 'worker-1', 'reviewer']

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

const host: WindowHost = {
  send: (windowId, channel, ...args) => void sent.push({ windowId, channel, args }),
  broadcast: (channel, ...args) => void broadcasts.push({ channel, args }),
  focus: (id) => void focused.push(id),
  exists: (id) => existing.has(id),
  onWindowProject: (id, p) => void titles.set(id, p ? p.name : null)
}

function sentTo(windowId: number, channel: string): Sent[] {
  return sent.filter((s) => s.windowId === windowId && s.channel === channel)
}

function makeController(): AppController {
  return new AppController({
    paths,
    settings: { claudePath: '/bin/claude' },
    host,
    spawnPty: (_file, args): PtyProcess => {
      const bgId = args[1]
      return {
        write: () => undefined,
        resize: () => undefined,
        kill: () => undefined,
        onData: (cb) => void ptyData.set(bgId, cb),
        onExit: () => undefined
      }
    },
    // 所有会话都"已存活"：对账只关联、不启动。
    cli: {
      start: () => Promise.reject(new Error('不应启动会话')),
      stop: () => Promise.resolve(),
      listAlive: () =>
        Promise.resolve(
          ['alpha', 'beta'].flatMap((slug) =>
            ROLES.map(
              (role): AgentListEntry => ({
                id: `bg-${slug}-${role}`,
                sessionId: `sid-${slug}-${role}`,
                name: paths.sessionName(slug, role),
                cwd: '/repo',
                kind: 'background',
                pid: 1,
                status: 'idle'
              })
            )
          )
        )
    },
    session: {
      pollMs: 3_600_000,
      git: {
        resolveSessionCwd: () => Promise.resolve({ dir: '/repo' }),
        ensureWorktree: () => Promise.resolve('created')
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
  ptyData = new Map()
  await seedProject('alpha')
  await seedProject('beta')
  controller = makeController()
})

afterEach(async () => {
  controller.dispose()
  await rm(tmp, { recursive: true, force: true })
})

describe('窗口与项目绑定', () => {
  it('未绑定项目的窗口调用项目相关 IPC 会报错', async () => {
    await expect(controller.listTasks(1)).rejects.toThrow('此窗口尚未打开项目')
    await expect(controller.getSessions(1)).resolves.toEqual([])
    await expect(controller.getCurrentProject(1)).resolves.toBeNull()
    await expect(controller.sendUserInput(1, 'hi')).rejects.toThrow('此窗口尚未打开项目')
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

  it('项目已在另一个窗口打开时聚焦该窗口，不重复绑定', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'alpha')
    expect(focused).toEqual([1])
    await expect(controller.getCurrentProject(2)).resolves.toBeNull()
    expect(sentTo(2, IPC_PUSH.projectChanged)).toHaveLength(0)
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
    await vi.waitFor(() => expect(ptyData.size).toBe(ROLES.length * 2))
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

describe('state.json 持久化与恢复', () => {
  it('记录各窗口打开的项目', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await vi.waitFor(async () => expect(await readState()).toEqual({ openProjects: ['alpha', 'beta'], lastProject: 'beta' }))
    controller.windowClosed(1)
    await vi.waitFor(async () => expect(await readState()).toEqual({ openProjects: ['beta'], lastProject: 'beta' }))
  })

  it('全部窗口关闭后恢复最后一个项目', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    controller.windowClosed(2)
    controller.windowClosed(1)
    await vi.waitFor(async () => expect(await readState()).toEqual({ openProjects: [], lastProject: 'beta' }))
    await expect(makeController().projectsToRestore()).resolves.toEqual(['beta'])
  })

  it('退出过程中窗口逐个关闭不会改写 state.json', async () => {
    await controller.openProject(1, 'alpha')
    await controller.openProject(2, 'beta')
    await vi.waitFor(async () => expect(await readState()).toEqual({ openProjects: ['alpha', 'beta'], lastProject: 'beta' }))
    controller.prepareQuit()
    controller.windowClosed(1)
    controller.windowClosed(2)
    await new Promise((r) => setTimeout(r, 50))
    expect(await readState()).toEqual({ openProjects: ['alpha', 'beta'], lastProject: 'beta' })
    await expect(makeController().projectsToRestore()).resolves.toEqual(['alpha', 'beta'])
  })

  it('兼容旧的 { lastProject } 格式；没有 state.json 时不恢复任何项目', async () => {
    await expect(controller.projectsToRestore()).resolves.toEqual([])
    await writeFile(stateFile(), JSON.stringify({ lastProject: 'alpha' }))
    await expect(controller.projectsToRestore()).resolves.toEqual(['alpha'])
  })

  it('restoreProject 在指定窗口打开项目，失败只上报', async () => {
    await controller.restoreProject(1, 'alpha')
    expect((await controller.getCurrentProject(1))?.slug).toBe('alpha')
    await controller.restoreProject(2, 'nope')
    expect(broadcasts.some((b) => String(b.args[0]).includes('恢复项目 nope 失败'))).toBe(true)
  })
})
