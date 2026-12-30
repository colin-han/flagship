import { EventEmitter } from 'node:events'
import { writeSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReleaseState } from '../../../src/shared/ipc'
import { waitFor } from '../../helpers/waitFor'
import type { ProjectConfig } from '../../../src/shared/types'
import { countUnreleased, listUnreleased, parseDevelopSync, parsePush, parseReleaseMarkers, Releaser, type ReleaserDeps } from '../../../src/main/update/release'
import type { GitRunner, SpawnFn } from '../../../src/main/update/selfUpdate'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-release-'))
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })) // 后台的异步写可能与清理竞争：ENOTEMPTY 时重试

function fakeGit(map: { count?: string; merges?: string; plain?: string; pkg?: string; error?: Error }): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = []
  const git: GitRunner = (_cwd, args) => {
    calls.push(args)
    if (map.error) return Promise.reject(map.error)
    if (args[0] === 'rev-list') return Promise.resolve(`${map.count ?? '0'}\n`)
    if (args[0] === 'show') return Promise.resolve(map.pkg ?? '{"version":"0.2.0"}')
    return Promise.resolve(args.includes('--merges') ? (map.merges ?? '') : (map.plain ?? ''))
  }
  return { git, calls }
}

describe('countUnreleased / listUnreleased', () => {
  it('比较 main..develop 的提交数；没有或无法解析返回 0', async () => {
    const { git, calls } = fakeGit({ count: '3' })
    expect(await countUnreleased({ repoPath: '/r', source: 'develop', target: 'main', git })).toBe(3)
    expect(calls).toEqual([['rev-list', '--count', 'main..develop']])
    expect(await countUnreleased({ repoPath: '/r', source: 'develop', target: 'main', git: fakeGit({ count: '0' }).git })).toBe(0)
    expect(await countUnreleased({ repoPath: '/r', source: 'develop', target: 'main', git: fakeGit({ count: 'x' }).git })).toBe(0)
  })

  it('优先列合并提交；没有合并提交时列普通提交', async () => {
    const withMerges = fakeGit({ merges: "abc1234 Merge branch 'task/TK-1'\ndef5678 Merge branch 'task/TK-2'\n", plain: 'zzz plain' })
    expect(await listUnreleased({ repoPath: '/r', source: 'develop', target: 'main', git: withMerges.git })).toEqual([
      "abc1234 Merge branch 'task/TK-1'",
      "def5678 Merge branch 'task/TK-2'"
    ])
    const plain = fakeGit({ merges: '', plain: 'zzz plain\n\n' })
    expect(await listUnreleased({ repoPath: '/r', source: 'develop', target: 'main', git: plain.git })).toEqual(['zzz plain'])
  })
})

const project: ProjectConfig = { slug: 'flagship', name: 'F', repoPath: '/repo', mainBranch: 'develop', goal: '', worktreeRoot: '/wt', sessions: [] }

/** 假脚本：--dry-run 时像真脚本一样回显要发布的提交（TK-692）；echo 可覆盖回显内容 */
function fakeSpawn(code: number, rec: { args?: string[]; cwd?: string } = {}, echo?: (commit: string) => string | undefined): SpawnFn {
  return (_cmd, args, o) => {
    Object.assign(rec, { args, cwd: o.cwd })
    if (args.includes('--dry-run') || args.includes('--catch-up')) {
      const commit = args[args.indexOf('--commit') + 1] ?? ''
      const line = echo ? echo(commit) : `FLAGSHIP_DRY_RUN_COMMIT=${commit}`
      if (line !== undefined) writeSync(o.stdout, `${line}\n`)
    }
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', code))
    return child as never
  }
}

function make(over: Partial<ReleaserDeps> = {}, git: GitRunner = fakeGit({ count: '4' }).git): { r: Releaser; states: ReleaseState[]; released: unknown[]; confirms: unknown[] } {
  const states: ReleaseState[] = []
  const released: unknown[] = []
  const confirms: unknown[] = []
  const r = new Releaser({
    releaseBranch: 'main',
    getProject: () => Promise.resolve(project),
    logDir: dir,
    onChange: (s) => void states.push(s),
    onReleased: (i) => void released.push(i),
    confirm: (i) => (confirms.push(i), Promise.resolve(true)),
    git,
    spawn: fakeSpawn(0),
    ...over
  })
  return { r, states, released, confirms }
}

describe('Releaser：按项目解析发布分支', () => {
  it('resolveBranch 优先于全局 releaseBranch：计数、确认框与状态都用它', async () => {
    const calls: string[][] = []
    const git: GitRunner = (_cwd, args) => (calls.push(args), Promise.resolve(args[0] === 'rev-list' ? '2' : ''))
    const { r, confirms, states } = make({ resolveBranch: () => 'release/x' }, git)
    await r.refresh()
    expect(states.at(-1)).toMatchObject({ phase: 'available', releaseBranch: 'release/x' })
    expect(calls.some((a) => a.join(' ').includes('release/x'))).toBe(true)
    await r.release('patch')
    expect(confirms).toEqual([{ level: 'patch', ahead: 2, branch: 'develop', releaseBranch: 'release/x' }])
  })
})

describe('Releaser', () => {
  it('develop 有不在 main 中的提交：available；追平后回到 idle', async () => {
    let count = '4'
    const { r, states } = make({}, (_c, a) => Promise.resolve(a[0] === 'rev-list' ? count : ''))
    await r.refresh()
    expect(r.state).toEqual({ phase: 'available', ahead: 4, branch: 'develop', releaseBranch: 'main' })
    count = '0'
    await r.refresh()
    expect(r.state).toEqual({ phase: 'idle' })
    expect(states).toHaveLength(2)
  })

  it('没有待发布内容 / 找不到项目时保持 idle；git 出错只报告一次且保留状态', async () => {
    const none = make({ getProject: () => Promise.resolve(undefined) })
    await none.r.refresh()
    expect(none.r.state).toEqual({ phase: 'idle' })
    const errors: string[] = []
    const bad = make({ onError: (m) => void errors.push(m) }, fakeGit({ error: new Error('boom') }).git)
    await bad.r.refresh()
    await bad.r.refresh()
    expect(errors).toEqual(['检查待发布内容失败：boom'])
  })

  it('发布：确认 → 在仓库目录运行 scripts/release.sh <级别> → done（含版本号）并回调 onReleased', async () => {
    const rec: { args?: string[]; cwd?: string } = {}
    const { r, states, released, confirms } = make({ spawn: fakeSpawn(0, rec) })
    await r.refresh()
    const out = await r.release('minor')
    expect(rec).toEqual({ args: ['scripts/release.sh', 'minor'], cwd: '/repo' })
    expect(confirms).toEqual([{ level: 'minor', ahead: 4, branch: 'develop', releaseBranch: 'main' }])
    expect(out).toMatchObject({ status: 'done', version: '0.2.0' })
    expect(r.state).toMatchObject({ phase: 'done', version: '0.2.0' })
    expect(states.map((s) => s.phase)).toEqual(['available', 'releasing', 'releasing', 'done'])
    expect(released).toEqual([{ version: '0.2.0', level: 'minor', ahead: 4, releaseBranch: 'main' }])
  })

  it('取消确认：不运行脚本，状态回到 available', async () => {
    let ran = false
    const { r } = make({ confirm: () => Promise.resolve(false), spawn: () => ((ran = true), fakeSpawn(0)('', [], { cwd: '', env: {}, stdout: 0 })) })
    await r.refresh()
    expect(await r.release('patch')).toEqual({ status: 'cancelled' })
    expect(ran).toBe(false)
    expect(r.state.phase).toBe('available')
  })

  it('全量测试发现的问题没修好：不弹确认框、不运行脚本，直接失败并给出原因，进入 failed 并保留（TK-501）', async () => {
    let ran = false
    const { r, confirms } = make({ blocker: () => Promise.resolve('全量测试发现的问题还没修好：TK-1'), spawn: () => ((ran = true), fakeSpawn(0)('', [], { cwd: '', env: {}, stdout: 0 })) })
    await r.refresh()
    const out = await r.release('patch')
    expect(out).toEqual({ status: 'failed', error: '全量测试发现的问题还没修好：TK-1。修复任务合并后再发布' })
    expect(confirms).toEqual([])
    expect(ran).toBe(false)
    expect(r.state).toMatchObject({ phase: 'failed', error: '全量测试发现的问题还没修好：TK-1。修复任务合并后再发布' })
  })

  it('脚本失败：状态 failed（带日志路径与原因），可重试；onReleased 不触发', async () => {
    let code = 1
    const { r, released } = make({ spawn: (c, a, o) => fakeSpawn(code)(c, a, o) })
    await r.refresh()
    const out = await r.release('patch')
    expect(out).toMatchObject({ status: 'failed', error: '发布脚本退出码 1' })
    expect(r.state).toMatchObject({ phase: 'failed', error: '发布脚本退出码 1' })
    expect(released).toEqual([])
    code = 0
    expect(await r.release('patch')).toMatchObject({ status: 'done' })
  })

  it('没有待发布内容时拒绝；发布中拒绝重复触发；非法级别拒绝', async () => {
    const idle = make({}, fakeGit({ count: '0' }).git)
    expect(await idle.r.release('patch')).toMatchObject({ status: 'failed', error: '当前没有待发布的内容' })
    const { r } = make()
    await r.refresh()
    const first = r.release('patch')
    expect(await r.release('patch')).toMatchObject({ status: 'failed', error: '发布正在进行中' })
    await first
    // @ts-expect-error 非法级别
    expect(await r.release('huge')).toMatchObject({ status: 'failed' })
  })

  it('发布后读不到版本号时标为 unknown，不影响结果；关闭提示后重新检查', async () => {
    const { r } = make({}, (_c, a) => (a[0] === 'show' ? Promise.reject(new Error('no pkg')) : Promise.resolve(a[0] === 'rev-list' ? '4' : '')))
    await r.refresh()
    expect(await r.release('patch')).toMatchObject({ status: 'done', version: 'unknown' })
    await r.dismiss()
    expect(r.state.phase).toBe('available') // develop 仍领先（测试里的 git 恒返回 4）
  })
})

describe('develop 同步结果 (TK-85)', () => {
  it('parseDevelopSync 解析脚本输出的标记行；没有标记（旧脚本）返回 undefined', () => {
    expect(parseDevelopSync('[release] 发布完成\nFLAGSHIP_DEVELOP_SYNC=synced\n')).toEqual({ status: 'synced' })
    expect(parseDevelopSync('x\nFLAGSHIP_DEVELOP_SYNC=unsynced\nFLAGSHIP_DEVELOP_SYNC_REASON=主工作目录不干净\n')).toEqual({ status: 'unsynced', reason: '主工作目录不干净' })
    expect(parseDevelopSync('FLAGSHIP_DEVELOP_SYNC=skipped')).toEqual({ status: 'skipped' })
    expect(parseDevelopSync('没有标记')).toBeUndefined()
    expect(parseDevelopSync('FLAGSHIP_DEVELOP_SYNC=weird')).toBeUndefined()
  })

  it('发布完成后从日志读取同步结果，放进 done 状态与返回值', async () => {
    const { writeFile } = await import('node:fs/promises')
    const spawn: SpawnFn = (_c, _a, o) => {
      // runLogged 把输出写进日志文件：这里直接往同一目录最新的日志里补写标记行
      const child = new EventEmitter()
      queueMicrotask(async () => {
        const { readdir } = await import('node:fs/promises')
        const f = (await readdir(dir)).find((n) => n.startsWith('release-'))
        if (f) await writeFile(join(dir, f), 'FLAGSHIP_DEVELOP_SYNC=unsynced\nFLAGSHIP_DEVELOP_SYNC_REASON=develop 在发布期间有新提交\n')
        child.emit('close', 0)
      })
      void o
      return child as never
    }
    const { r } = make({ spawn })
    await r.refresh()
    const out = await r.release('patch')
    expect(out).toMatchObject({ status: 'done', developSync: { status: 'unsynced', reason: 'develop 在发布期间有新提交' } })
    expect(r.state).toMatchObject({ phase: 'done', developSync: { status: 'unsynced' } })
  })
})

describe('推送结果 (TK-86)', () => {
  it('parsePush / parseReleaseMarkers 解析标记行', () => {
    expect(parsePush('FLAGSHIP_PUSH=pushed\n')).toEqual({ status: 'pushed' })
    expect(parsePush('FLAGSHIP_PUSH=failed\nFLAGSHIP_PUSH_REASON=远端被更新过\n')).toEqual({ status: 'failed', reason: '远端被更新过' })
    expect(parsePush('FLAGSHIP_PUSH=weird')).toBeUndefined()
    // TK-313：REMOTES 行；旧输出（没有该行）仍兼容；坏项忽略
    expect(parsePush('FLAGSHIP_PUSH=failed\nFLAGSHIP_PUSH_REASON=github：被拒\nFLAGSHIP_PUSH_REMOTES=github:failed,origin:pushed\n')).toEqual({
      status: 'failed',
      reason: 'github：被拒',
      remotes: [
        { name: 'github', status: 'failed' },
        { name: 'origin', status: 'pushed' }
      ]
    })
    expect(parsePush('FLAGSHIP_PUSH=pushed\nFLAGSHIP_PUSH_REMOTES=origin:pushed,bad,x:weird\n')).toEqual({ status: 'pushed', remotes: [{ name: 'origin', status: 'pushed' }] })
    expect(parsePush('FLAGSHIP_PUSH=skipped\nFLAGSHIP_PUSH_REMOTES=\n')).toEqual({ status: 'skipped' })
    expect(parseReleaseMarkers('FLAGSHIP_RELEASED=1.2.3\nFLAGSHIP_DEVELOP_SYNC=synced\nFLAGSHIP_PUSH=skipped\nFLAGSHIP_PUSH_REASON=无远端\n')).toEqual({
      released: '1.2.3',
      developSync: { status: 'synced' },
      push: { status: 'skipped', reason: '无远端' }
    })
    expect(parseReleaseMarkers('没有标记')).toEqual({})
  })

  /** 脚本往日志里写 text 后以 code 退出 */
  const scripted = (text: string, code: number): SpawnFn => () => {
    const child = new EventEmitter()
    queueMicrotask(async () => {
      const { readdir, writeFile } = await import('node:fs/promises')
      const f = (await readdir(dir)).find((n) => n.startsWith('release-'))
      if (f) await writeFile(join(dir, f), text)
      child.emit('close', code)
    })
    return child as never
  }

  it('本地发布已完成但推送失败（退出码 3）：按已发布处理，带推送失败原因，onReleased 触发', async () => {
    const { r, released } = make({ spawn: scripted('FLAGSHIP_RELEASED=0.5.0\nFLAGSHIP_PUSH=failed\nFLAGSHIP_PUSH_REASON=远端被更新过\n', 3) }, fakeGit({ count: '4', pkg: '{"version":"0.5.0"}' }).git)
    await r.refresh()
    const out = await r.release('patch')
    expect(out).toMatchObject({ status: 'done', version: '0.5.0', push: { status: 'failed', reason: '远端被更新过' } })
    expect(r.state).toMatchObject({ phase: 'done', push: { status: 'failed' } })
    expect(released).toHaveLength(1)
  })

  it('脚本失败且没有 FLAGSHIP_RELEASED（发布本身没完成）：仍是 failed', async () => {
    const { r, released } = make({ spawn: scripted('[release] 错误：检查失败\n', 1) })
    await r.refresh()
    expect(await r.release('patch')).toMatchObject({ status: 'failed' })
    expect(released).toEqual([])
  })

  it('推送成功：done 带 push=pushed', async () => {
    const { r } = make({ spawn: scripted('FLAGSHIP_RELEASED=0.2.0\nFLAGSHIP_PUSH=pushed\n', 0) })
    await r.refresh()
    expect(await r.release('patch')).toMatchObject({ status: 'done', push: { status: 'pushed' } })
  })
})

describe('失败提示保留到用户关闭 (TK-501)', () => {
  it('发布脚本失败后多次 refresh()：状态仍是 failed；dismiss() 后回到 available', async () => {
    const { r } = make({ spawn: fakeSpawn(1) })
    await r.refresh()
    await r.release('patch')
    expect(r.state.phase).toBe('failed')
    await r.refresh()
    await r.refresh()
    expect(r.state.phase).toBe('failed')
    await r.dismiss()
    expect(r.state).toMatchObject({ phase: 'available', ahead: 4 })
  })

  it('failed 时重试仍可再次发布', async () => {
    const { r } = make({ spawn: fakeSpawn(1) })
    await r.refresh()
    await r.release('patch')
    await r.refresh()
    expect(await r.release('minor')).toMatchObject({ status: 'failed' })
    expect(r.state.phase).toBe('failed')
  })

  it('前置检查被拦（blocker 返回原因）：进入 failed，error 含原因，refresh 不覆盖，且不弹确认框', async () => {
    const { r, confirms } = make({ blocker: () => Promise.resolve('全量测试发现的问题还没修好：TK-1、TK-2') })
    await r.refresh()
    const out = await r.release('patch')
    expect(out).toMatchObject({ status: 'failed', error: expect.stringContaining('还没修好') })
    expect(r.state).toMatchObject({ phase: 'failed', error: expect.stringContaining('还没修好') })
    await r.refresh()
    expect(r.state.phase).toBe('failed')
    expect(confirms).toEqual([])
  })

  it('找不到项目：进入 failed', async () => {
    const { r } = make({ getProject: vi.fn().mockResolvedValueOnce(project).mockResolvedValue(undefined) })
    await r.refresh()
    expect(await r.release('patch')).toMatchObject({ status: 'failed' })
    expect(r.state).toMatchObject({ phase: 'failed', error: expect.stringContaining('找不到') })
  })

  it('确认框取消：状态不变，不进入 failed', async () => {
    const { r } = make({ confirm: () => Promise.resolve(false) })
    await r.refresh()
    expect(await r.release('patch')).toEqual({ status: 'cancelled' })
    expect(r.state).toMatchObject({ phase: 'available', ahead: 4 })
  })

  it('确认框抛错：进入 failed 并抛出', async () => {
    const { r } = make({ confirm: () => Promise.reject(new Error('对话框炸了')) })
    await r.refresh()
    await expect(r.release('patch')).rejects.toThrow('对话框炸了')
    expect(r.state).toMatchObject({ phase: 'failed', error: expect.stringContaining('对话框炸了') })
  })
})

describe('Releaser.releaseCommit：自动发布指定提交（TK-686）', () => {
  const C = 'c'.repeat(40)

  it('不弹确认框，按 patch 带 --commit 运行脚本', async () => {
    const rec: { args?: string[] } = {}
    const { r, confirms } = make({ spawn: fakeSpawn(0, rec) })
    const out = await r.releaseCommit(C)
    expect(out.status).toBe('done')
    expect(rec.args?.slice(-3)).toEqual(['patch', '--commit', C])
    expect(confirms).toEqual([])
  })

  it('没有新内容：不运行脚本', async () => {
    const rec: { args?: string[] } = {}
    const { r } = make({ spawn: fakeSpawn(0, rec) }, fakeGit({ count: '0' }).git)
    expect(await r.releaseCommit(C)).toEqual({ status: 'nothing' })
    expect(rec.args).toBeUndefined()
  })

  /** 脚本声明支持跳过连不上的远端（TK-696） */
  const skipCapable = { declares: async () => true }

  it('脚本支持时带 --skip-unreachable，核对提交时也带', async () => {
    const rec: { args?: string[]; all?: string[][] } = {}
    const spawn = fakeSpawn(0, rec)
    const calls: string[][] = []
    const { r } = make({ ...skipCapable, spawn: (cmd, args, opts) => (calls.push([...args]), spawn(cmd, args, opts)) })
    expect((await r.releaseCommit(C)).status).toBe('done')
    expect(calls.map((a) => a.includes('--skip-unreachable'))).toEqual([true, true])
  })

  it('没有新内容：只补推落后的远端，结果带回来', async () => {
    const rec: { args?: string[] } = {}
    const { r } = make({ ...skipCapable, spawn: fakeSpawn(0, rec, () => 'FLAGSHIP_PUSH=pushed\nFLAGSHIP_PUSH_REMOTES=origin:pushed') }, fakeGit({ count: '0' }).git)
    expect(await r.releaseCommit(C)).toEqual({ status: 'nothing', push: { status: 'pushed', remotes: [{ name: 'origin', status: 'pushed' }] } })
    expect(rec.args?.slice(-2)).toEqual(['--catch-up', '--skip-unreachable'])
    expect(await r.catchUp()).toMatchObject({ status: 'nothing' })
  })

  it('解析跳过的远端', () => {
    expect(parsePush('FLAGSHIP_PUSH=pushed\nFLAGSHIP_PUSH_REMOTES=github:pushed,origin:skipped')?.remotes?.[1]).toEqual({ name: 'origin', status: 'skipped' })
  })

  it('手动发布进行中返回 busy', async () => {
    let answer: (v: boolean) => void = () => undefined
    let asked = false
    const { r } = make({ confirm: () => new Promise<boolean>((res) => ((answer = res), (asked = true))) })
    await r.refresh()
    const manual = r.release('patch')
    await waitFor(() => expect(asked).toBe(true))
    expect(await r.releaseCommit(C)).toEqual({ status: 'busy' })
    answer(false)
    await manual
  })

  it('脚本失败带上原因', async () => {
    const { r } = make({ spawn: fakeSpawn(1) })
    expect(await r.releaseCommit(C)).toMatchObject({ status: 'failed', error: expect.any(String) })
  })

  it('核对时脚本回显的提交与测过的不一致：不发布，原因写明两个提交（TK-692）', async () => {
    const rec: { args?: string[] } = {}
    const other = 'd'.repeat(40)
    const { r } = make({ spawn: fakeSpawn(0, rec, () => `FLAGSHIP_DRY_RUN_COMMIT=${other}`) })
    const out = await r.releaseCommit(C)
    expect(out).toMatchObject({ status: 'failed', error: expect.stringContaining('不一致') })
    // 只跑了核对，没有真正发布
    expect(rec.args).toContain('--dry-run')
  })

  it('核对时脚本没有回显提交：不发布（TK-692）', async () => {
    const rec: { args?: string[] } = {}
    const { r } = make({ spawn: fakeSpawn(0, rec, () => undefined) })
    expect(await r.releaseCommit(C)).toMatchObject({ status: 'failed', error: expect.stringContaining('没有回显') })
    expect(rec.args).toContain('--dry-run')
  })

  it('核对本身失败：不发布，原因写明（TK-692）', async () => {
    const { r } = make({ spawn: fakeSpawn(1) })
    expect(await r.releaseCommit(C)).toMatchObject({ status: 'failed', error: expect.stringContaining('核对要发布的提交没通过') })
  })
})
