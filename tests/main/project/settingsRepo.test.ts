import { rmSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppController } from '../../../src/main/appController'
import { resolveAppPaths, type AppPaths } from '../../../src/main/paths'
import { defaultSessions, ProjectStore } from '../../../src/main/store/projectStore'
import type { AgentListEntry, ProjectConfig } from '../../../src/shared/types'
import { fakeCipher } from '../../helpers/fakeCipher'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeRepo } from '../git/artifactRepo'

/** 项目设置保存到仓库，从控制器入口走真实 git；会话全部「已存活」，不启动。文件本身的规则见 settingsFile.test.ts。 */

vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const ROLES = ['triage', 'architect', 'worker-1', 'reviewer', 'task-manager']
const project: ProjectConfig = {
  slug: 'alpha',
  name: 'Project alpha',
  repoPath: '/repo',
  mainBranch: 'develop',
  goal: 'g',
  worktreeRoot: '/wt',
  sessions: defaultSessions()
    .filter((s) => ROLES.includes(s.role))
    .map((s) => ({ ...s, model: s.role === 'worker-1' ? 'sonnet' : s.model, cwd: 'repo' as const }))
}

let tmp: string
let paths: AppPaths
let controller: AppController

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'fs-settings-repo-'))
  paths = resolveAppPaths({ appDataDir: tmp, isPackaged: true })
  const alive = ROLES.map((role): AgentListEntry => ({ id: `bg-${role}`, sessionId: `sid-${role}`, name: paths.sessionName('alpha', role), cwd: '/repo', kind: 'background', pid: 1, status: 'idle' }))
  controller = new AppController({
    now: () => new Date(2026, 10, 17, 12, 0, 0).getTime(),
    secretCipher: fakeCipher(),
    proc: { scan: async () => [], loadAvg: () => ({ load1: 0, cores: 8 }) },
    // 不读本机真实的会话记录
    locateTranscript: async () => undefined,
    paths,
    settings: { claudePath: '/bin/claude' },
    host: {
      send: () => undefined,
      broadcast: () => undefined,
      focus: () => undefined,
      exists: () => true,
      onWindowProject: () => undefined,
      confirm: () => Promise.resolve(true),
      relaunch: () => undefined,
      isFocused: () => false,
      createWindow: () => 10,
      notify: () => undefined
    },
    spawnPty: () => ({ write: () => undefined, resize: () => undefined, kill: () => undefined, onData: () => undefined, onExit: () => undefined }),
    cli: {
      start: async (spec) => ({ bgId: `bg-${spec.name}` }),
      stop: () => Promise.resolve(),
      listAlive: () => Promise.resolve([...alive])
    },
    session: {
      pollMs: 3_600_000,
      git: {
        resolveSessionCwd: (_cfg, s) => Promise.resolve({ dir: s.cwd === 'repo' ? '/repo' : `/wt/${s.role}`, branch: `b/${s.role}`, createFrom: 'main' }),
        ensureWorktree: () => Promise.resolve('reused')
      },
      ensureTrusted: () => Promise.resolve()
    }
  })
})

afterEach(async () => {
  await controller.disposeAsync()
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('项目设置保存到仓库（D-6 / TK-21）', () => {
  let repoRoot: string | undefined
  let repo = ''
  let git: (...args: string[]) => string = () => ''

  /** 把 alpha 项目的仓库指到真实临时 git 仓库（主工作分支 develop）并打开 */
  const seedRepo = async (): Promise<void> => {
    const r = await makeRepo()
    repoRoot = r.root
    repo = r.repo
    git = r.git
    await new ProjectStore(paths).save({ ...project, repoPath: r.repo })
    await controller.openProject(1, 'alpha')
  }

  afterEach(() => {
    if (repoRoot) rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    repoRoot = undefined
  })

  const fileText = (): string => git('show', 'develop:.flagship/settings-develop.json')

  it('compare：仓库没有设置文件 → missing；保存后 → identical', async () => {
    await seedRepo()
    expect(await controller.compareRepoProjectSettings(1)).toEqual({ status: 'missing' })
    const saved = await controller.saveRepoProjectSettings(1)
    expect(saved.commit).toBeTruthy()
    expect(await controller.compareRepoProjectSettings(1)).toMatchObject({ status: 'identical' })
    // git log -1 --stat 只包含设置文件这一个路径
    const log = git('log', '-1', '--stat', '--format=%s').trim()
    expect(log.split('\n')[0]).toBe('chore(flagship): 更新项目设置（develop）')
    expect(log).toContain('settings-develop.json')
    expect(log).not.toContain('README')
  })

  it('save：内容不变时不产生新提交（commit null）', async () => {
    await seedRepo()
    await controller.saveRepoProjectSettings(1)
    const before = git('rev-parse', 'HEAD')
    expect((await controller.saveRepoProjectSettings(1)).commit).toBeNull()
    expect(git('rev-parse', 'HEAD')).toBe(before)
  })

  it('compare：本地改了设置后 → diff 列出字段差异', async () => {
    await seedRepo()
    await controller.saveRepoProjectSettings(1)
    await controller.updateProjectSettings(1, { themeColor: '#abcdef' })
    const r = await controller.compareRepoProjectSettings(1)
    expect(r.status).toBe('diff')
    if (r.status === 'diff') {
      expect(r.diff.map((d) => `${d.kind}:${d.path}`)).toContain('changed:themeColor')
      expect(r.digest.sha256).toMatch(/^[0-9a-f]{12}$/)
    }
  })

  it('apply：应用文件里的项目与会话改动，写时间线；文件里多出的会话跳过并说明', async () => {
    await seedRepo()
    await controller.saveRepoProjectSettings(1)
    // 手工改仓库里的文件：改项目名、worker-1 档位，并多出一个本地没有的会话
    const file = JSON.parse(fileText()) as { settings: Record<string, unknown>; savedAt: string; version: number }
    file.settings.name = '仓库名'
    const sessions = file.settings.sessions as Array<Record<string, unknown>>
    const w1 = sessions.find((s) => s.role === 'worker-1')
    w1!['tier'] = 'L'
    sessions.push({ role: 'worker-9', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' })
    await writeFile(join(repo, '.flagship', 'settings-develop.json'), `${JSON.stringify(file, null, 2)}\n`, 'utf8')
    git('add', '.flagship/settings-develop.json')
    git('commit', '-q', '-m', 'chore(flagship): 更新项目设置（develop）')
    const r = await controller.applyRepoProjectSettings(1)
    expect(r.cfg.name).toBe('仓库名')
    expect(r.cfg.sessions.find((s) => s.role === 'worker-1')?.tier).toBe('L')
    expect(r.cfg.sessions.some((s) => s.role === 'worker-9')).toBe(false)
    expect(r.skipped.join('\n')).toContain('worker-9')
    // 时间线写明来源文件
    expect((await controller.listEvents(1)).some((e) => e.kind === 'session_status' && e.text.includes('settings-develop.json'))).toBe(true)
  })

  it('apply：文件不合法（未知模型 Profile）时报错，本地配置不被部分应用', async () => {
    await seedRepo()
    await controller.saveRepoProjectSettings(1)
    const file = JSON.parse(fileText()) as { settings: Record<string, unknown> }
    file.settings.name = '不会被应用的名字'
    ;(file.settings as Record<string, unknown>).modelProfile = 'no-such-profile'
    await writeFile(join(repo, '.flagship', 'settings-develop.json'), `${JSON.stringify(file, null, 2)}\n`, 'utf8')
    git('add', '.flagship/settings-develop.json')
    git('commit', '-q', '-m', 'bad settings')
    await expect(controller.applyRepoProjectSettings(1)).rejects.toThrow(/no-such-profile/)
    expect((await controller.getCurrentProject(1))?.name).toBe('Project alpha')
  })
})
