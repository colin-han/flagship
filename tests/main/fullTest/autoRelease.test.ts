import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AutoRelease, type AutoReleaseDeps } from '../../../src/main/fullTest/autoRelease'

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
    notify: async (text) => void told.push(text),
    log: () => undefined
  })
const request = async (s: AutoRelease, commit = C1): Promise<void> => {
  await s.request(commit)
  await s.stopped()
}

beforeEach(async () => {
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
