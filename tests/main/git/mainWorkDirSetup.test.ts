import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ARTIFACT_LOCK, RELEASE_LOCK, SETUP_LOCK_MARK, tryAcquire, withArtifactLock } from '../../../src/main/artifacts/artifactGit'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { WorktreeSetupService, type SetupResult } from '../../../src/main/git/worktreeSetup'
import { resolveAppPaths } from '../../../src/main/paths'
import type { ProjectConfig } from '../../../src/shared/types'

let root: string
let dir: string
let common: string
let calls: { cwd: string; role: string; integration?: string }[]
let result: SetupResult
let gate: Promise<void> | undefined

const cfg = (over: Partial<ProjectConfig> = {}): ProjectConfig =>
  ({ slug: 'demo', name: 'Demo', repoPath: join(root, 'repo'), mainBranch: 'develop', worktreeSetup: { command: './setup.sh' }, sessions: [], ...over }) as unknown as ProjectConfig

const service = (sleep?: (ms: number) => Promise<void>): WorktreeSetupService =>
  new WorktreeSetupService({
    paths: resolveAppPaths({ appDataDir: join(root, 'data'), isPackaged: true }),
    git: async () => ({ code: 0, stdout: `${common}\n`, stderr: '' }),
    ...(sleep ? { sleep } : {}),
    run: async (o) => {
      calls.push({ cwd: o.cwd, role: o.env.FLAGSHIP_ROLE ?? '', ...(o.env.FLAGSHIP_INTEGRATION ? { integration: o.env.FLAGSHIP_INTEGRATION } : {}) })
      await gate
      return result
    }
  })

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)
const lock = (): string => join(common, ARTIFACT_LOCK)

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'isetup-'))
  dir = join(root, 'integration')
  common = join(root, 'repo', '.git')
  await mkdir(dir, { recursive: true })
  await mkdir(common, { recursive: true })
  calls = []
  result = { ok: true, logFile: join(root, 'setup.log') }
  gate = undefined
})

describe('主工作目录初始化', () => {
  it('补跑一次：成功后重启（新实例）不再执行', async () => {
    await service().mainWorkDirSetup.catchUp(cfg(), dir)
    expect(calls).toEqual([{ cwd: dir, role: 'integration', integration: '1' }])
    expect(await service().mainWorkDirSetup.catchUp(cfg(), dir)).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect((await service().mainWorkDirSetup.view(cfg(), dir)).state).toBe('success')
  })

  it('失败不自动重试，手动可以重跑；命令改了也不自动重跑', async () => {
    result = { ok: false, logFile: 'x.log', error: '退出码 1', timedOut: false }
    await service().mainWorkDirSetup.catchUp(cfg(), dir)
    await service().mainWorkDirSetup.catchUp(cfg({ worktreeSetup: { command: './other.sh' } }), dir)
    expect(calls).toHaveLength(1)
    expect(await service().mainWorkDirSetup.view(cfg(), dir)).toMatchObject({ state: 'failed', error: '退出码 1', logFile: 'x.log' })
    result = { ok: true, logFile: 'y.log' }
    await service().mainWorkDirSetup.run(cfg(), dir)
    expect((await service().mainWorkDirSetup.view(cfg(), dir)).state).toBe('success')
  })

  it('主工作目录就是仓库目录：不自动执行，手动执行', async () => {
    const c = cfg({ repoPath: dir })
    expect(await service().mainWorkDirSetup.catchUp(c, dir)).toBeUndefined()
    expect(calls).toHaveLength(0)
    expect((await service().mainWorkDirSetup.view(c, dir)).isRepoDir).toBe(true)
    await service().mainWorkDirSetup.run(c, dir)
    expect(calls).toHaveLength(1)
  })

  it('没配置命令或目录不存在：什么都不做', async () => {
    const s = service()
    expect(await s.mainWorkDirSetup.catchUp(cfg({ worktreeSetup: undefined }), dir)).toBeUndefined()
    expect(await s.mainWorkDirSetup.run(cfg({ worktreeSetup: undefined }), dir)).toBeUndefined()
    expect(await s.mainWorkDirSetup.catchUp(cfg(), join(root, 'missing'))).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it('同一目录同时只跑一个；期间持文档锁、状态为进行中，结束后放开', async () => {
    let release = (): void => undefined
    gate = new Promise((r) => (release = r))
    const s = service()
    const a = s.mainWorkDirSetup.run(cfg(), dir)
    const b = s.mainWorkDirSetup.run(cfg(), dir)
    await expect.poll(() => calls.length).toBe(1)
    expect((await s.mainWorkDirSetup.view(cfg(), dir)).state).toBe('running')
    expect(await readFile(lock(), 'utf8')).toContain(SETUP_LOCK_MARK)
    release()
    expect(await a).toBe(await b)
    expect(calls).toHaveLength(1)
    expect(await exists(lock())).toBe(false)
  })

  it('发布锁或文档锁存在时先等，解除后才执行', async () => {
    await writeFile(join(common, RELEASE_LOCK), '')
    let waits = 0
    const s = service(async () => {
      waits++
      expect(calls).toHaveLength(0)
      if (waits === 1) {
        const { unlink } = await import('node:fs/promises')
        await unlink(join(common, RELEASE_LOCK))
        await writeFile(lock(), 'other')
      } else {
        const { unlink } = await import('node:fs/promises')
        await unlink(lock())
      }
    })
    await s.mainWorkDirSetup.run(cfg(), dir)
    expect(waits).toBe(2)
    expect(calls).toHaveLength(1)
  })

  it('中止（app 退出）不写记录，下次打开重新执行', async () => {
    let release = (): void => undefined
    gate = new Promise((r) => (release = r))
    const s = service()
    const p = s.mainWorkDirSetup.run(cfg(), dir)
    await expect.poll(() => calls.length).toBe(1)
    s.mainWorkDirSetup.abortAll()
    release()
    await p
    gate = undefined
    await service().mainWorkDirSetup.catchUp(cfg(), dir)
    expect(calls).toHaveLength(2)
  })

  it('会话新建主工作目录走同一入口并写记录', async () => {
    const s = service()
    const git = { ensureWorktree: async () => 'created' as const }
    await s.ensure(git, cfg(), { role: 'architect', cwd: 'integration' }, { dir })
    expect(calls).toEqual([{ cwd: dir, role: 'architect', integration: '1' }])
    expect(await s.mainWorkDirSetup.catchUp(cfg(), dir)).toBeUndefined()
  })
})

describe('脚本与结果说明', () => {
  it('独立目录的会话不带 FLAGSHIP_INTEGRATION', async () => {
    await service().run(cfg(), { role: 'worker-1' }, dir)
    expect(calls).toEqual([{ cwd: dir, role: 'worker-1' }])
  })

  it('失败时给出日志末尾几行；调研说明子仓库可能不全，成功后不再说明', async () => {
    const logFile = join(root, 'setup.log')
    await writeFile(logFile, `${Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')}\nfatal: branch is already checked out\n`)
    result = { ok: false, logFile, error: '退出码 128', timedOut: false }
    const s = service()
    expect(await s.mainWorkDirSetup.note(cfg(), dir)).toBeUndefined()
    await s.mainWorkDirSetup.run(cfg(), dir)
    const view = await s.mainWorkDirSetup.view(cfg(), dir)
    expect(view.logTail).toContain('already checked out')
    expect(view.logTail).not.toContain('line 0\n')
    expect(await s.mainWorkDirSetup.note(cfg(), dir)).toContain('可能不全')
    expect(await s.mainWorkDirSetup.note(cfg({ worktreeSetup: undefined }), dir)).toBeUndefined()
    result = { ok: true, logFile }
    await s.mainWorkDirSetup.run(cfg(), dir)
    expect(await s.mainWorkDirSetup.note(cfg(), dir)).toBeUndefined()
  })

  it('进行中：说明还没初始化完', async () => {
    let release = (): void => undefined
    gate = new Promise((r) => (release = r))
    const s = service()
    const p = s.mainWorkDirSetup.run(cfg(), dir)
    expect(await s.mainWorkDirSetup.note(cfg(), dir)).toContain('还没初始化完')
    release()
    await p
  })
})

describe('初始化持有的文档锁', () => {
  const dead = `999999999 2026-01-01T00:00:00.000Z ${SETUP_LOCK_MARK}\n`

  it('持有进程已退出：立即回收，不用等超时', async () => {
    await writeFile(lock(), dead)
    expect(await tryAcquire(lock(), Date.now())).toBe(true)
  })

  it('合并快进在初始化期间暂缓（不判失败），持有进程退出后继续', async () => {
    const git = async (_cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> => ({
      code: 0,
      stdout: args.includes('--git-common-dir') ? common : args.includes('worktree') ? '' : 'abc1234',
      stderr: ''
    })
    const deps = { git, exists, now: () => Date.now() }
    await writeFile(lock(), `${process.pid} x ${SETUP_LOCK_MARK}\n`)
    expect(await landReviewedCommit(dir, 'develop', 'abc1234', deps)).toMatchObject({ kind: 'blocked', block: 'artifact_lock', detail: expect.stringContaining('初始化') })
    await writeFile(lock(), dead)
    expect(await landReviewedCommit(dir, 'develop', 'abc1234', deps)).toMatchObject({ kind: 'landed' })
  })

  it('持有进程还在：不抢占；文档写入一直等，不因超过等待上限报错', async () => {
    await writeFile(lock(), `${process.pid} x ${SETUP_LOCK_MARK}\n`)
    expect(await tryAcquire(lock(), Date.now())).toBe(false)
    let now = Date.now()
    let sleeps = 0
    const value = await withArtifactLock(
      dir,
      'develop',
      async () => 'written',
      {
        git: async (_cwd, args) => ({ code: 0, stdout: args.includes('--git-common-dir') ? common : args.includes('--show-current') ? 'develop' : '', stderr: '' }),
        now: () => now,
        sleep: async (ms) => {
          now += ms
          if (++sleeps === 20) await writeFile(lock(), dead)
        }
      },
      60_000
    )
    expect(value).toBe('written')
  })
})
