import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectConfig } from '../../../src/shared/types'
import type { SetupChatLog } from '../../../src/shared/setupChat'

// 只替换底层 createProject：成功 = 调 reconcile（项目文件都写好之后），失败 = 抛错（真实实现会先回滚再抛）
const create = vi.hoisted(() => ({ fn: undefined as undefined | ((cfg: ProjectConfig, deps: { sessionsFor: (c: ProjectConfig) => { reconcile: (r?: Record<string, never>) => Promise<void> } }) => Promise<void>) }))
vi.mock('../../../src/main/project/createProject', async (orig) => ({ ...(await orig<typeof import('../../../src/main/project/createProject')>()), createProject: (cfg: ProjectConfig, deps: never) => create.fn?.(cfg, deps) }))

import { ProjectLifecycleService, type ProjectLifecycleServiceHost } from '../../../src/main/controller/projectLifecycle'
import { SETUP_CHAT_FILE } from '../../../src/main/project/setupChatLog'

const log: SetupChatLog = { slug: 'demo', createdAt: 1, messages: [{ role: 'user', text: '建一个 demo 项目', at: 1 }, { role: 'tool', text: 'setup_create', at: 2 }] }
const cfg = { slug: 'demo', name: 'Demo', repoPath: '/repo/demo', mainBranch: 'main', sessions: [], goal: '' } as unknown as ProjectConfig

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-setupchat-lc-'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true })
})

function harness(projectDir: string, chat: SetupChatLog | undefined = log) {
  const created = vi.fn()
  const host = {
    windowState: { serial: <T>(fn: () => Promise<T>) => fn(), saveState: () => undefined },
    setupAssistants: { seedFor: () => ({ seed: { discussions: [], tasks: [] }, sessionName: 'flagship-dev-setup-1', repoPath: '/repo/demo' }), exportChatLog: () => chat, created },
    contexts: new Map(),
    contexts_: { buildContext: () => ({ cfg }) },
    deps: { paths: { projectDir: () => projectDir } },
    settingsOps: { recordCustomModel: () => Promise.resolve() },
    store: {},
    setup: undefined
  } as unknown as ProjectLifecycleServiceHost
  const svc = new ProjectLifecycleService(host)
  // 窗口绑定 / 启动团队与本测试无关
  const priv = svc as unknown as { bind: () => void; startTeam: () => Promise<void> }
  priv.bind = () => undefined
  priv.startTeam = () => Promise.resolve()
  return { svc, created }
}

describe('创建对话留档随项目创建写入（TK-520）', () => {
  it('带 setupAssistantId 创建成功：写入 setup-chat.json（内容为助手导出的留档），并结束助手', async () => {
    create.fn = (c, deps) => deps.sessionsFor(c).reconcile()
    const h = harness(dir)
    expect(await h.svc.createProject(1, cfg, { setupAssistantId: 'setup-a-1' })).toEqual({ ok: true })
    expect(JSON.parse(await fs.readFile(path.join(dir, SETUP_CHAT_FILE), 'utf8'))).toEqual(log)
    expect(h.created).toHaveBeenCalledWith(1, 'setup-a-1')
  })

  it('创建失败（回滚）：不写入', async () => {
    create.fn = () => Promise.reject(new Error('写看板失败'))
    const h = harness(dir)
    expect(await h.svc.createProject(1, cfg, { setupAssistantId: 'setup-a-1' })).toMatchObject({ ok: false, message: '写看板失败' })
    await expect(fs.stat(path.join(dir, SETUP_CHAT_FILE))).rejects.toThrow()
    expect(h.created).not.toHaveBeenCalled()
  })

  it('写入失败（目录不存在）：只记日志，项目照常创建成功', async () => {
    create.fn = (c, deps) => deps.sessionsFor(c).reconcile()
    const h = harness(path.join(dir, 'missing'))
    expect(await h.svc.createProject(1, cfg, { setupAssistantId: 'setup-a-1' })).toEqual({ ok: true })
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('创建对话留档写入失败'), expect.anything())
    expect(h.created).toHaveBeenCalled()
  })

  it('手动表单创建（没有 setupAssistantId）：不写入', async () => {
    create.fn = (c, deps) => deps.sessionsFor(c).reconcile()
    const h = harness(dir)
    expect(await h.svc.createProject(1, cfg)).toEqual({ ok: true })
    await expect(fs.stat(path.join(dir, SETUP_CHAT_FILE))).rejects.toThrow()
  })
})
