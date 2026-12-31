import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentControlService } from '../../../src/main/agentControl/agentControlService'
import { planProjectUpdate, PROJECT_UPDATE_TOOL, projectUpdateHandler, type ProjectUpdateDeps, type ProjectUpdateInput } from '../../../src/main/agentControl/projectUpdate'
import { CHECK_SETUP_FILE, CheckSetupService } from '../../../src/main/checkSetup/checkSetupService'
import type { AgentRequest } from '../../../src/shared/agentControl'
import { ARCHITECT_SLOW_MS, CHECK_GATE_REASON, type CheckEntry, type CheckKey } from '../../../src/shared/checkSetup'
import { normalizeMergeChecks, type MergeChecks } from '../../../src/shared/mergeChecks'
import type { ProjectConfig } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'

/** 走真实的确认服务与项目修改执行器；git、目录和命令执行是假的。 */

let dir: string
let clock: ManualClock
let cfg: ProjectConfig
let told: string[]
let users: string[]
let ran: string[]
let ready: number
let busy: string | undefined
let architect: boolean
let prepareError: string | undefined
/** 每条命令的结果；hang = 一直跑到被停下 */
let run: (command: string) => { ok?: false; output?: string; timedOut?: true } | 'hang'
let svc: CheckSetupService
let control: AgentControlService
let all: CheckSetupService[]

const LINT = { commands: ['yarn lint', 'yarn test'] }
const FILES = ['.gitignore', 'src/a.ts', 'src/b.ts', 'tests/a.test.ts', 'tests/b.test.ts']

/** 建一套服务；再调一次 = app 重启 */
function boot(): void {
  const update = async (patch: ProjectUpdateInput): Promise<void> => {
    const next = { ...cfg } as Record<string, unknown>
    for (const [k, v] of Object.entries(patch)) {
      const value = k === 'mergeChecks' ? normalizeMergeChecks(v) : (v ?? undefined)
      if (value === undefined) delete next[k]
      else next[k] = value
    }
    const c = next as unknown as ProjectConfig
    if (c.appMerge && !c.mergeChecks?.commands.length) throw new Error('打开了「app 自动合并」，不能清除合并检查')
    cfg = c
  }
  const deps: ProjectUpdateDeps = { project: () => cfg, hasProfile: () => true, update, hold: (ops, id) => svc.hold(ops, id) }
  const mine = new AgentControlService({
    dir,
    project: () => ({ slug: 'demo', name: 'Demo' }),
    handler: () => projectUpdateHandler(deps),
    inject: (_s, _k, text) => void told.push(text),
    timeline: async () => undefined,
    onRequest: (r) => svc.onRequest(r),
    onChange: () => undefined,
    sessionEpoch: () => 'e',
    now: clock.now,
    setTimer: () => 0,
    clearTimer: () => undefined
  })
  control = mine
  svc = new CheckSetupService({
    dir,
    cfg: () => cfg,
    update,
    tellArchitect: (_k, text) => {
      if (architect) told.push(text)
      return architect
    },
    tellUser: async (text) => void users.push(text),
    requests: { get: (id) => mine.get(id), reject: (id, note) => mine.decide(id, { approve: false, note }) },
    git: async (_cwd, args) => ({ code: 0, stdout: args.includes('ls-files') ? FILES.join('\0') : 'c'.repeat(40), stderr: '' }),
    workdir: {
      locate: async () => undefined,
      prepare: async () => {
        if (prepareError !== undefined) throw new Error(prepareError)
        return '/wts/check-trial'
      },
      clean: async () => undefined
    },
    fillSubRepos: async () => ({}),
    exec: async ({ command, cwd, logFile, signal }) => {
      ran.push(cwd === '/wts/check-trial' ? command : `${cwd}: ${command}`)
      const r = run(command)
      if (r === 'hang') {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        return { ok: false, error: '被中断', logFile, timedOut: false }
      }
      await appendFile(logFile, `${r.output ?? ''}\n`)
      return r.ok === false ? { ok: false, error: r.timedOut ? '超过 1200 秒未完成，已终止' : '退出码 1', logFile, timedOut: r.timedOut === true } : { ok: true, logFile }
    },
    busy: () => busy,
    onChange: () => undefined,
    onReady: () => void ready++,
    now: clock.now,
    log: () => undefined
  })
  all.push(svc)
}
const restart = async (): Promise<void> => {
  svc.stop()
  await svc.stopped()
  boot()
  await svc.start()
}
/** Architect 提交配置 */
const submit = async (input: ProjectUpdateInput): Promise<AgentRequest> => {
  const { ops, level } = planProjectUpdate({ project: () => cfg, hasProfile: () => true, update: async () => undefined }, input)
  return control.submit({ caller: 'demo-architect', callerLabel: 'Architect', tool: PROJECT_UPDATE_TOOL, level, ops, reason: 'r', summary: '合并前跑 lint 和测试。' })
}
const allow = (r: AgentRequest): Promise<AgentRequest> => control.decide(r.id, { approve: true })
const entry = async (key: CheckKey = 'merge'): Promise<CheckEntry | undefined> => (await svc.view()).entries.find((e) => e.key === key)
/** 打开合并检查，Architect 提交，用户允许 */
const openMerge = async (mergeChecks: MergeChecks = LINT): Promise<AgentRequest> => {
  await svc.setSwitch('merge', true)
  const r = await submit({ mergeChecks })
  await allow(r)
  return r
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'check-setup-'))
  clock = manualClock(Date.UTC(2026, 11, 1))
  cfg = { slug: 'demo', name: 'Demo', repoPath: '/repo', mainBranch: 'develop', goal: '', worktreeRoot: '/wts', sessions: [] }
  ;[told, users, ran, all] = [[], [], [], []]
  ready = 0
  architect = true
  busy = prepareError = undefined
  run = () => ({})
  boot()
  await svc.start()
})
afterEach(async () => {
  for (const s of all) s.stop()
  for (const s of all) await s.stopped()
  await rm(dir, { recursive: true, force: true })
})

describe('第一次打开', () => {
  it('通知 Architect（附要求和现有配置）→ 确认卡 → 允许后试跑 → 通过才写进设置', async () => {
    await svc.setSwitch('merge', true, { ask: '别太慢' })
    expect(await entry()).toMatchObject({ stage: 'configuring', open: true, ask: '别太慢' })
    expect(told[0]).toContain('「合并检查」（merge）')
    expect(told[0]).toContain('用户的要求：别太慢')
    expect(told[0]).toContain('"mergeChecks": null')

    const r = await submit({ mergeChecks: LINT })
    expect(await entry()).toMatchObject({ stage: 'confirming', request: r.id })
    expect(ran).toEqual([]) // 用户还没同意，什么都不跑

    const done = await allow(r)
    expect(done).toMatchObject({ status: 'approved', held: expect.stringContaining('正在试跑') as string })
    expect(told.at(-1)).toContain('用户已允许')
    await waitFor(() => expect(cfg.mergeChecks).toEqual(LINT))
    expect(ran).toEqual(['yarn lint', 'yarn test'])
    await waitFor(async () => expect(await entry()).toBeUndefined())
    await waitFor(() => expect(users.at(-1)).toBe('「合并检查」已生效，试跑通过。'))
  })

  it('试跑期间设置不变', async () => {
    run = () => 'hang'
    await openMerge()
    await waitFor(() => expect(ran).toEqual(['yarn lint']))
    expect(await entry()).toMatchObject({ stage: 'trial' })
    expect((await svc.view()).current).toMatchObject({ command: 'yarn lint', n: 1, total: 2 })
    expect(svc.working).toBe(true)
    expect(cfg.mergeChecks).toBeUndefined()
  })

  it('拒绝：保持关闭，什么都没跑', async () => {
    await svc.setSwitch('merge', true)
    const r = await submit({ mergeChecks: LINT })
    await control.decide(r.id, { approve: false, note: '不要测试' })
    expect(await entry()).toBeUndefined()
    expect(cfg.mergeChecks).toBeUndefined()
    expect(ran).toEqual([])
  })

  it('跑不起来：停在失败的那条，保持关闭，原因和输出交给 Architect；改好后重新提交能打开', async () => {
    run = (c) => (c === 'yarn lint' ? { ok: false, output: 'sh: eslint: command not found' } : {})
    await openMerge()
    await waitFor(async () => expect(await entry()).toMatchObject({ stage: 'failed' }))
    const e = await entry()
    expect(e?.reason).toContain('yarn lint')
    expect(e?.output).toContain('eslint: command not found')
    expect(ran).toEqual(['yarn lint'])
    expect(cfg.mergeChecks).toBeUndefined()
    await waitFor(() => expect(told.at(-1)).toContain('eslint: command not found'))
    await waitFor(() => expect(users.at(-1)).toContain('没跑通，设置没有改'))

    run = () => ({})
    await allow(await submit({ mergeChecks: { commands: ['yarn test'] } }))
    await waitFor(() => expect(cfg.mergeChecks).toEqual({ commands: ['yarn test'] }))
  })

  it.each([
    ['超时', { ok: false, timedOut: true }, '超过时长上限'],
    ['失败但看不出是哪个测试', { ok: false, output: '1 failed' }, '看不出是哪个测试没通过']
  ] as const)('%s 按跑不起来处理', async (_n, result, reason) => {
    run = () => result
    await openMerge()
    await waitFor(async () => expect((await entry())?.reason).toContain(reason))
    expect(cfg.mergeChecks).toBeUndefined()
  })

  it('试跑目录用不了：说明原因', async () => {
    prepareError = '初始化失败：退出码 1'
    await openMerge()
    await waitFor(async () => expect((await entry())?.reason).toBe('初始化失败：退出码 1'))
  })

  describe('有测试没通过', () => {
    beforeEach(async () => {
      run = (c) => (c === 'yarn lint' ? { ok: false, output: ' FAIL  tests/a.test.ts > 甲' } : {})
      await openMerge()
      await waitFor(async () => expect(await entry()).toMatchObject({ stage: 'deciding' }))
    })

    it('后面的照跑，列出没通过的，等用户决定', async () => {
      expect(ran).toEqual(['yarn lint', 'yarn test'])
      expect((await entry())?.tests).toEqual([expect.stringContaining('tests/a.test.ts')])
      expect(cfg.mergeChecks).toBeUndefined()
      await waitFor(() => expect(users.at(-1)).toContain('有 1 个测试没通过'))
    })

    it('照样使用', async () => {
      await svc.act('merge', 'open')
      expect(cfg.mergeChecks).toEqual(LINT)
      expect(await entry()).toBeUndefined()
    })

    it('先不用：保持关闭', async () => {
      await svc.act('merge', 'keep')
      expect(cfg.mergeChecks).toBeUndefined()
      expect(await entry()).toBeUndefined()
    })

    it('重启后还能决定，不重新跑', async () => {
      await restart()
      expect(await entry()).toMatchObject({ stage: 'deciding' })
      expect(ran).toHaveLength(2)
      await svc.act('merge', 'open')
      expect(cfg.mergeChecks).toEqual(LINT)
    })
  })
})

describe('取消', () => {
  it('Architect 正在配置时', async () => {
    await svc.setSwitch('merge', true)
    await svc.act('merge', 'cancel')
    expect(await entry()).toBeUndefined()
    expect(told.at(-1)).toContain('用户取消了')
  })

  it('等确认时：确认卡一起作废', async () => {
    await svc.setSwitch('merge', true)
    const r = await submit({ mergeChecks: LINT })
    await svc.act('merge', 'cancel')
    expect((await control.get(r.id))?.status).toBe('rejected')
    expect(await entry()).toBeUndefined()
  })

  it('试跑中：停下命令，设置不变；关掉开关也一样', async () => {
    for (const stop of [() => svc.act('merge', 'cancel'), () => svc.setSwitch('merge', false)]) {
      ran = []
      run = () => 'hang'
      await openMerge()
      await waitFor(() => expect(ran).toEqual(['yarn lint']))
      await stop()
      await svc.stopped()
      expect(await entry()).toBeUndefined()
      expect(cfg.mergeChecks).toBeUndefined()
      expect(ran).toEqual(['yarn lint'])
    }
  })
})

describe('app 中途重启', () => {
  it('Architect 正在配置：状态还在', async () => {
    await svc.setSwitch('merge', true, { ask: '快一点' })
    await restart()
    expect(await entry()).toMatchObject({ stage: 'configuring', ask: '快一点' })
  })

  it('等确认：重启后照常允许', async () => {
    await svc.setSwitch('merge', true)
    const r = await submit({ mergeChecks: LINT })
    await restart()
    expect(await entry()).toMatchObject({ stage: 'confirming', request: r.id })
    await allow(r)
    await waitFor(() => expect(cfg.mergeChecks).toEqual(LINT))
  })

  it('试跑中：重新跑一遍', async () => {
    run = () => 'hang'
    await openMerge()
    await waitFor(() => expect(ran).toHaveLength(1))
    run = () => ({})
    await restart()
    await waitFor(() => expect(cfg.mergeChecks).toEqual(LINT))
    expect(ran).toEqual(['yarn lint', 'yarn lint', 'yarn test'])
  })

  it('确认卡的结果没来得及记下：按确认卡补上', async () => {
    await svc.setSwitch('merge', true)
    const r = await submit({ mergeChecks: LINT })
    const real = svc.onRequest.bind(svc)
    svc.onRequest = async () => undefined
    await control.decide(r.id, { approve: false })
    svc.onRequest = real
    expect(await entry()).toMatchObject({ stage: 'confirming' })
    await restart()
    expect(await entry()).toBeUndefined()
  })
})

describe('Architect 没回应', () => {
  it('看得出等了多久，可以重新通知', async () => {
    await svc.setSwitch('merge', true, { ask: '快一点' })
    clock.advance(ARCHITECT_SLOW_MS)
    expect(clock.now() - Date.parse((await entry())?.since ?? '')).toBeGreaterThanOrEqual(ARCHITECT_SLOW_MS)
    await svc.act('merge', 'retry')
    expect(told).toHaveLength(2)
    expect(told[1]).toContain('快一点')
    expect(Date.parse((await entry())?.since ?? '')).toBe(clock.now())
  })

  it('确认卡 30 分钟没处理：说明已作废，可以重新通知', async () => {
    await svc.setSwitch('merge', true)
    await submit({ mergeChecks: LINT })
    clock.advance(31 * 60_000)
    await control.sweep()
    expect(await entry()).toMatchObject({ stage: 'failed', reason: '确认卡 30 分钟没有处理，已作废' })
    await svc.act('merge', 'retry')
    expect(await entry()).toMatchObject({ stage: 'configuring' })
  })

  it('项目没有 Architect：直接说明', async () => {
    architect = false
    await svc.setSwitch('merge', true)
    expect(await entry()).toMatchObject({ stage: 'failed', reason: expect.stringContaining('没有 Architect') as string })
  })
})

describe('重新配置', () => {
  beforeEach(() => void (cfg = { ...cfg, mergeChecks: { commands: ['make check'] } }))

  it('没完成、失败、取消时，原来的配置一直有效', async () => {
    const old = { commands: ['make check'] }
    await svc.configure('merge', '太慢了，少跑一点')
    await svc.tick()
    expect(await entry()).toMatchObject({ stage: 'configuring', again: true, ask: '太慢了，少跑一点' })
    expect(told[0]).toContain('make check')
    expect(cfg.mergeChecks).toEqual(old)
    run = () => ({ ok: false, output: 'command not found' })
    await allow(await submit({ mergeChecks: LINT }))
    await waitFor(async () => expect(await entry()).toMatchObject({ stage: 'failed' }))
    expect(cfg.mergeChecks).toEqual(old)
    await svc.act('merge', 'cancel')
    expect(await entry()).toBeUndefined()
    expect(cfg.mergeChecks).toEqual(old)
  })

  it('试跑期间设置被改过：不覆盖', async () => {
    run = () => 'hang'
    await svc.configure('merge')
    await allow(await submit({ mergeChecks: LINT }))
    await waitFor(() => expect(ran).toHaveLength(1))
    cfg = { ...cfg, mergeChecks: { commands: ['mine'] } }
    run = () => ({})
    await restart()
    await waitFor(async () => expect((await entry())?.reason).toContain('被改过'))
    expect(cfg.mergeChecks).toEqual({ commands: ['mine'] })
  })

  it('只改说明不用试跑，允许后直接生效', async () => {
    await allow(await submit({ mergeChecks: { commands: ['make check'], notes: '说明' } }))
    expect(cfg.mergeChecks).toEqual({ commands: ['make check'], notes: '说明' })
    expect(ran).toEqual([])
    expect(await entry()).toBeUndefined()
  })
})

describe('其他几项', () => {
  const verify = { required: ['yarn lint'], groups: [{ name: '单元测试', files: ['tests/**'], run: 'yarn vitest run {files}' }] }

  it('合并前验证：没打开自动合并时说明原因；一起打开时，必跑命令跑一次、每组挑一个文件', async () => {
    await expect(svc.setSwitch('verify', true)).rejects.toThrow('app 自动合并')
    await svc.setSwitch('verify', true, { appMerge: true })
    expect((await svc.view()).entries.map((e) => e.key)).toEqual(['merge', 'verify'])
    expect(told).toHaveLength(1)
    await allow(await submit({ mergeChecks: { commands: ['make check'], verify } }))
    await waitFor(() => expect(cfg.appMerge).toBe(true))
    expect(ran).toEqual(['make check', 'yarn lint', "yarn vitest run 'tests/a.test.ts'"])
    expect(cfg.mergeChecks?.verify?.enabled).toBe(true)
  })

  it('每晚全量测试：不试跑，允许后打开', async () => {
    await svc.setSwitch('nightly', true)
    await allow(await submit({ mergeChecks: { commands: [], full: { commands: [{ run: 'yarn test' }] } } }))
    expect(cfg.mergeChecks?.full).toEqual({ commands: [{ run: 'yarn test' }], nightly: true })
    expect(ran).toEqual([])
    expect(await entry('nightly')).toBeUndefined()
  })

  it('直改检查：{files} 换成一个样例文件', async () => {
    await svc.setSwitch('quick', true)
    await allow(await submit({ mergeChecks: { commands: [], quick: { commands: ['yarn eslint {files}'], testCommand: 'yarn vitest run {files}' } } }))
    await waitFor(() => expect(cfg.mergeChecks?.quick).toBeDefined())
    expect(ran).toEqual(["yarn eslint 'src/a.ts'", "yarn vitest run 'tests/a.test.ts'"])
  })

  it('子仓库：在它自己的目录里跑', async () => {
    cfg = { ...cfg, subRepos: [{ path: 'libs/web' }] }
    await svc.setSwitch('sub:libs/web', true)
    await allow(await submit({ subRepos: [{ path: 'libs/web', checks: ['make test'] }] }))
    await waitFor(() => expect(cfg.subRepos).toEqual([{ path: 'libs/web', checks: ['make test'] }]))
    expect(ran).toEqual(['/wts/check-trial/libs/web: make test'])
  })

  it('关掉再打开：命令还在，不用重新配置；别的项不受影响', async () => {
    const mc: MergeChecks = { commands: ['make check'], notes: 'n', full: { commands: [{ run: 'yarn test' }], nightly: true, autoRelease: true }, quick: { commands: ['q'] } }
    cfg = { ...cfg, mergeChecks: mc, subRepos: [{ path: 'libs/web', checks: ['make test'] }] }
    for (const key of ['merge', 'nightly', 'quick', 'sub:libs/web'] as const) await svc.setSwitch(key, false)
    expect(cfg.mergeChecks).toEqual({ commands: [], full: { commands: [{ run: 'yarn test' }] } })
    expect(cfg.subRepos).toEqual([{ path: 'libs/web', checks: 'none' }])
    for (const key of ['merge', 'nightly', 'quick', 'sub:libs/web'] as const) await svc.setSwitch(key, true)
    expect(cfg.mergeChecks).toEqual(mc)
    expect(cfg.subRepos).toEqual([{ path: 'libs/web', checks: ['make test'] }])
    expect(told).toEqual([])
  })

  it('app 自动合并开着：关不掉合并检查，说明原因', async () => {
    cfg = { ...cfg, appMerge: true, mergeChecks: LINT }
    await expect(svc.setSwitch('merge', false)).rejects.toThrow('不能清除合并检查')
    expect(cfg.mergeChecks).toEqual(LINT)
  })
})

describe('本机计算资源', () => {
  it('被独占时等着；让出时停下，之后重新跑', async () => {
    busy = '资源被独占'
    await openMerge()
    expect((await svc.view()).waiting).toBe('资源被独占')
    expect(ran).toEqual([])
    busy = undefined
    run = () => 'hang'
    await svc.tick()
    await waitFor(() => expect(ran).toHaveLength(1))
    busy = '资源被独占'
    svc.yieldResource()
    await svc.stopped()
    expect(await entry()).toMatchObject({ stage: 'trial' })
    busy = undefined
    run = () => ({})
    await svc.tick()
    await waitFor(() => expect(cfg.mergeChecks).toEqual(LINT))
  })
})

describe('新建项目', () => {
  it('配置好之前不能合并；试跑通过后放开', async () => {
    await svc.created(['merge', 'nightly'])
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('这是新项目')
    expect(await svc.gateReason()).toBe(CHECK_GATE_REASON)
    await restart()
    expect(await svc.gateReason()).toBe(CHECK_GATE_REASON)
    await allow(await submit({ mergeChecks: LINT }))
    await waitFor(() => expect(ready).toBe(1))
    expect(await svc.gateReason()).toBeUndefined()
    expect(await entry('nightly')).toMatchObject({ stage: 'configuring' })
  })

  it('拒绝、取消后仍不能合并，并说明原因；关掉开关就能合并', async () => {
    await svc.created(['merge'])
    const r = await submit({ mergeChecks: LINT })
    await control.decide(r.id, { approve: false })
    expect(await entry()).toMatchObject({ stage: 'failed', reason: '你没有允许' })
    await svc.act('merge', 'retry')
    await svc.act('merge', 'cancel')
    expect(await entry()).toMatchObject({ stage: 'failed', reason: '你取消了配置' })
    expect(await svc.gateReason()).toBe(CHECK_GATE_REASON)
    await svc.setSwitch('merge', false)
    expect(await svc.gateReason()).toBeUndefined()
    expect(await entry()).toBeUndefined()
    expect(ready).toBe(1)
  })

  it('用户在高级设置里自己填好：不再等 Architect', async () => {
    await svc.created(['merge'])
    cfg = { ...cfg, mergeChecks: LINT }
    await svc.tick()
    expect(await entry()).toBeUndefined()
    expect(await svc.gateReason()).toBeUndefined()
  })
})

it('已经配置好的项目：不通知、不试跑、不写状态文件，设置不变', async () => {
  cfg = { ...cfg, mergeChecks: LINT }
  const before = JSON.stringify(cfg)
  await restart()
  expect(await svc.view()).toEqual({ entries: [], gate: false, parked: [] })
  expect(JSON.stringify(cfg)).toBe(before)
  expect([told, users, ran]).toEqual([[], [], []])
  expect(existsSync(join(dir, CHECK_SETUP_FILE))).toBe(false)
})

it('Architect 自己提的修改也要确认、试跑，状态看得到', async () => {
  const r = await submit({ mergeChecks: LINT })
  expect(await entry()).toMatchObject({ stage: 'confirming', request: r.id })
  await allow(r)
  await waitFor(() => expect(cfg.mergeChecks).toEqual(LINT))
  expect(JSON.parse(await readFile(join(dir, CHECK_SETUP_FILE), 'utf8'))).toMatchObject({ trials: [] })
})
