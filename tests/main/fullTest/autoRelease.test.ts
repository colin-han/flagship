import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AutoRelease, releaseMethodProblem, type AutoReleaseDeps } from '../../../src/main/fullTest/autoRelease'

let dir: string
let enabled: boolean
let unavailable: string | undefined
let blocked: string | undefined
let released: string[]
let told: string[]
let result: Awaited<ReturnType<AutoReleaseDeps['release']>>
/** 发布挂住时由用例放行 */
let gate: Promise<void> | undefined

const C1 = 'a'.repeat(40)
const C2 = 'b'.repeat(40)

let caughtUp: number
let catchUpResult: Awaited<ReturnType<AutoReleaseDeps['catchUp']>>
const make = (): AutoRelease =>
  new AutoRelease({
    dir,
    enabled: () => enabled,
    unavailable: async () => unavailable,
    blocked: async () => blocked,
    mainBranch: () => 'develop',
    release: async (commit) => {
      released.push(commit)
      await gate
      return result
    },
    catchUp: async () => {
      caughtUp++
      return catchUpResult
    },
    notify: async (text) => void told.push(text),
    log: () => undefined
  })
const request = async (s: AutoRelease, commit = C1): Promise<void> => {
  await s.request(commit)
  await s.stopped()
}

beforeEach(async () => {
  caughtUp = 0
  catchUpResult = { status: 'nothing' }
  dir = await mkdtemp(join(tmpdir(), 'flagship-autorelease-'))
  enabled = true
  unavailable = blocked = undefined
  released = []
  told = []
  gate = undefined
  result = { status: 'done', version: '0.1.2', push: { status: 'pushed', remotes: [{ name: 'origin', status: 'pushed' }, { name: 'github', status: 'pushed' }] } }
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('每晚全量通过后自动发布', () => {
  it('打开时发布测过的提交，通知一次：版本号与各远端结果', async () => {
    await request(make())
    expect(released).toEqual([C1])
    expect(told).toEqual(['自动发布成功：v0.1.2（develop aaaaaaa）。推送：origin 已推送，github 已推送。'])
  })

  it('没打开：不发布', async () => {
    enabled = false
    await request(make())
    expect([released, told]).toEqual([[], []])
  })

  it('推送失败：通知写明哪个远端失败和原因', async () => {
    result = { status: 'done', version: '0.1.2', push: { status: 'failed', reason: 'github：推送 main 失败', remotes: [{ name: 'origin', status: 'pushed' }, { name: 'github', status: 'failed' }] } }
    await request(make())
    expect(told[0]).toContain('origin 已推送，github 失败')
    expect(told[0]).toContain('github：推送 main 失败')
  })

  it('发布失败：通知一次版本号与原因，重启后和再次请求都不重发', async () => {
    result = { status: 'failed', version: '0.1.2', error: '检查失败：yarn test' }
    await request(make())
    await request(make())
    await make().tick()
    expect(released).toEqual([C1])
    expect(told).toEqual(['自动发布失败：v0.1.2（develop aaaaaaa）：检查失败：yarn test。'])
  })

  it('没有新内容：不通知', async () => {
    result = { status: 'nothing' }
    await request(make())
    expect(told).toEqual([])
  })

  it('没有发布方式、或全量发现的问题没修好：不发布，告诉原因', async () => {
    unavailable = '没有 scripts/release.sh'
    await request(make())
    unavailable = undefined
    blocked = '全量测试发现的问题还没修好：TK-7'
    await request(make(), C2)
    expect(released).toEqual([])
    expect(told).toEqual([expect.stringContaining('没有 scripts/release.sh'), expect.stringContaining('TK-7')])
  })

  it('手动发布正在进行：先等着，之后的定时检查再发，重启也不丢', async () => {
    result = { status: 'busy' }
    await request(make())
    expect(told).toEqual([])
    result = { status: 'done', version: '0.1.3' }
    const s = make()
    await s.tick()
    await s.stopped()
    expect(released).toEqual([C1, C1])
    expect(told).toHaveLength(1)
  })

  it('发布中途 app 退出：不重发，提示核对一次', async () => {
    gate = new Promise<void>(() => undefined)
    const first = make()
    await first.request(C1)
    expect(first.working).toBe(true)
    gate = undefined
    const next = make()
    await next.tick()
    await next.tick()
    await next.stopped()
    expect(released).toEqual([C1])
    expect(told).toEqual([expect.stringContaining('没有跑完')])
  })
})

describe('发布方式的声明（TK-692）', () => {
  let repo: string
  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'flagship-release-method-'))
    await mkdir(join(repo, 'scripts'))
  })
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true })
  })
  const script = (text: string): Promise<void> => writeFile(join(repo, 'scripts', 'release.sh'), text)

  it('没有 scripts/release.sh：不能自动发布', async () => {
    expect(await releaseMethodProblem(repo)).toContain('没有 scripts/release.sh')
  })

  it('只在注释里提到 --commit、没有声明：不算支持', async () => {
    await script('# 支持 --commit 的话这里会声明\necho hi\n')
    expect(await releaseMethodProblem(repo)).toContain('没有声明支持 --commit')
  })

  it('声明行被注释掉：不算支持', async () => {
    await script('# RELEASE_SUPPORTS_COMMIT=1\n')
    expect(await releaseMethodProblem(repo)).toContain('没有声明支持 --commit')
  })

  it('独占一行的声明：支持', async () => {
    await script('#!/usr/bin/env bash\nRELEASE_SUPPORTS_COMMIT=1\n')
    expect(await releaseMethodProblem(repo)).toBeUndefined()
  })
})

describe('跳过远端与补推（TK-696）', () => {
  const remote = (name: string, status: 'pushed' | 'skipped' | 'failed'): { name: string; status: typeof status } => ({ name, status })

  it('通知写明发到哪里、没发到哪里、什么时候补', async () => {
    result = { status: 'done', version: '0.1.2', push: { status: 'pushed', reason: 'origin 连不上', remotes: [remote('github', 'pushed'), remote('origin', 'skipped')] } }
    await request(make())
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('github 已推送，origin 连不上、没发到')
    expect(told[0]).toContain('下次发布（或下一晚）时补推')
    expect(told[0]).toContain('版本号可能重复')
  })

  it('已经发过的提交再次到点：只补推，有结果才通知', async () => {
    const s = make()
    await request(s)
    told.length = 0
    await request(s)
    expect([released, caughtUp, told]).toEqual([[C1], 1, []])
    catchUpResult = { status: 'nothing', push: { status: 'pushed', remotes: [remote('origin', 'pushed')] } }
    await request(s)
    expect(told).toEqual(['补推完成。推送：origin 已推送。'])
  })

  it('没有新内容时补推的结果也通知', async () => {
    result = { status: 'nothing', push: { status: 'failed', reason: 'origin：远端 main 被更新过', remotes: [remote('origin', 'failed')] } }
    await request(make())
    expect(told).toEqual([expect.stringContaining('补推失败')])
  })
})
