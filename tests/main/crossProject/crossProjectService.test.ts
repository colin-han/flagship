import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ACK_TIMEOUT_MS,
  CrossProjectError,
  CrossProjectService,
  MAX_ACTIVE_PER_PAIR,
  MAX_MESSAGES_PER_THREAD,
  COORDINATOR_OVERDUE_MS,
  MAX_NEW_PER_HOUR,
  parseDeliveryKey,
  type CrossProjectHost
} from '../../../src/main/crossProject/crossProjectService'
import { registerCrossProjectTools } from '../../../src/main/mcp/crossProjectTools'
import { manualClock } from '../../helpers/clock'

const SECRET = 'sk-cross-secret-VALUE-0001'

interface Fixture {
  svc: CrossProjectService
  clock: ReturnType<typeof manualClock>
  running: Record<string, boolean>
  /** deliver 调用记录 */
  delivered: Array<{ slug: string; key: string; text: string }>
  timeline: Array<{ slug: string; ref: string; text: string }>
  noArchitect: Set<string>
  file: string
}

let dir = ''
let seq = 0
const hosts = new Map<string, CrossProjectHost>()
const hostOf = (f: { file: string }): CrossProjectHost => hosts.get(f.file) as CrossProjectHost
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'xp-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function make(): Fixture {
  const clock = manualClock(1_000_000)
  const running: Record<string, boolean> = { alpha: true, beta: true, gamma: true, idle: false }
  const names: Record<string, string> = { alpha: '甲', beta: '乙', gamma: '丙', idle: '闲置' }
  const delivered: Fixture['delivered'] = []
  const timeline: Fixture['timeline'] = []
  const noArchitect = new Set<string>()
  const file = join(dir, `cross-project-${++seq}.json`)
  const host: CrossProjectHost = {
    now: () => clock.now(),
    resolve: async (q) => {
      const slug = Object.keys(names).find((s) => s === q || names[s] === q)
      return slug ? { slug, name: names[slug], running: running[slug], archived: false } : undefined
    },
    peers: async (except) => Object.keys(names).filter((s) => s !== except).map((s) => ({ slug: s, name: names[s], goal: `${s} 目标`, running: running[s] })),
    deliver: (slug, key, text) => {
      if (noArchitect.has(slug)) return false
      delivered.push({ slug, key, text })
      return true
    },
    timeline: async (slug, ref, text) => void timeline.push({ slug, ref, text }),
    nameOf: (s) => names[s] ?? s
  }
  hosts.set(file, host)
  return { svc: new CrossProjectService(file, host), clock, running, delivered, timeline, noArchitect, file }
}

const expectFail = async (p: Promise<unknown>, re: RegExp): Promise<void> => {
  await expect(p).rejects.toBeInstanceOf(CrossProjectError)
  await expect(p).rejects.toThrow(re)
}

describe('界面读取 threadsOf（TK-362）', () => {
  it('只返回与该项目有关的话题，且只读：不标记对方已接收', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', '甲问乙')
    await f.svc.ask('gamma', 'alpha', '丙问甲')
    // 乙正在处理甲的 X-1，不能再转问别的项目，这里让丙问乙
    await f.svc.ask('gamma', 'beta', '丙问乙')
    const ids = (await f.svc.threadsOf('alpha')).map((t) => t.id)
    expect(ids).toEqual(['X-1', 'X-2'])
    // 读取界面列表不应像 thread() 那样把对方标记为已接收
    const alphaView = await f.svc.threadsOf('beta')
    expect(alphaView.map((t) => t.id)).toEqual(['X-1', 'X-3'])
    expect(alphaView.find((t) => t.id === 'X-1')?.messages[0].ackAt).toBeUndefined()
  })
})

describe('project_ask 路由', () => {
  it('按 slug 或显示名解析目标，投递给对方并在双方时间线留痕，X-n 全局递增', async () => {
    const f = make()
    const a = await f.svc.ask('alpha', 'beta', '你们的接口返回什么？')
    expect(a.id).toBe('X-1')
    const b = await f.svc.ask('gamma', '甲', '另一个问题', 'request')
    expect(b.id).toBe('X-2')
    expect(f.delivered[0]).toMatchObject({ slug: 'beta', key: 'xp:X-1:1' })
    expect(f.delivered[0].text).toContain('[flagship-event] 来自项目 甲 的 Architect 的提问 X-1')
    expect(f.delivered[1].text).toContain('来自项目 丙 的 Architect 的请求 X-2')
    expect(f.timeline.filter((t) => t.ref === 'X-1').map((t) => t.slug).sort()).toEqual(['alpha', 'beta'])
    expect(JSON.parse(await readFile(f.file, 'utf8')).counter).toBe(2)
  })

  it('目标未运行：直接失败，对方没有任何记录，也不占用编号', async () => {
    const f = make()
    await expectFail(f.svc.ask('alpha', 'idle', 'hi'), /项目 闲置 未运行，请先打开/)
    expect(f.delivered).toHaveLength(0)
    expect(f.timeline).toHaveLength(0)
    expect((await f.svc.ask('alpha', 'beta', 'hi')).id).toBe('X-1')
  })

  it('未知项目 / 自己 / 空内容都失败', async () => {
    const f = make()
    await expectFail(f.svc.ask('alpha', 'nope', 'hi'), /不存在/)
    await expectFail(f.svc.ask('alpha', 'alpha', 'hi'), /自己/)
    await expectFail(f.svc.ask('alpha', 'beta', '  '), /不能为空/)
  })

  it('X-n 持久化：重新加载后继续编号并保留消息', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q1')
    const again = new CrossProjectService(f.file, (f.svc as unknown as { host: CrossProjectHost }).host)
    expect((await again.thread('beta', 'X-1')).messages[0].body).toBe('q1')
    expect((await again.ask('alpha', 'gamma', 'q2')).id).toBe('X-2')
  })
})

describe('多轮、done、参与者', () => {
  it('多轮往返并投递给对方；只有双方能读，done 结束后不能再回复', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q')
    await f.svc.reply('beta', 'X-1', 'a1')
    await f.svc.reply('alpha', 'X-1', 'q2')
    const t = await f.svc.thread('alpha', 'X-1')
    expect(t.messages.map((m) => m.from)).toEqual(['alpha', 'beta', 'alpha'])
    expect(f.delivered.map((d) => d.slug)).toEqual(['beta', 'alpha', 'beta'])
    await expectFail(f.svc.thread('gamma', 'X-1'), /没有你参与/)
    await expectFail(f.svc.reply('gamma', 'X-1', 'x'), /没有你参与/)
    const out = await f.svc.reply('beta', 'X-1', '好了', true)
    expect(out).toContain('已结束')
    expect(f.delivered[f.delivered.length - 1].text).toContain('已结束')
    await expectFail(f.svc.reply('alpha', 'X-1', '再来'), /已结束/)
    expect((await f.svc.thread('alpha', 'X-1')).status).toBe('ended')
  })
})

describe('限流', () => {
  it('同一 X-n 最多 10 条消息，达到后自动结束并通知双方', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'm1')
    for (let i = 2; i < MAX_MESSAGES_PER_THREAD; i++) await f.svc.reply(i % 2 === 0 ? 'beta' : 'alpha', 'X-1', `m${i}`)
    expect((await f.svc.thread('alpha', 'X-1')).status).toBe('active')
    const before = f.delivered.length
    await f.svc.reply('beta', 'X-1', 'm10')
    const t = await f.svc.thread('alpha', 'X-1')
    expect(t.status).toBe('ended')
    expect(t.messages).toHaveLength(MAX_MESSAGES_PER_THREAD)
    const notes = f.delivered.slice(before).filter((d) => d.key.startsWith('xpe:'))
    expect(notes.map((d) => d.slug).sort()).toEqual(['alpha', 'beta'])
    await expectFail(f.svc.reply('alpha', 'X-1', 'm11'), /已结束/)
  })

  it('每个项目每小时最多发起 10 个 X-n，过一小时恢复', async () => {
    const f = make()
    for (let i = 0; i < MAX_NEW_PER_HOUR; i++) {
      const to = i % 2 === 0 ? 'beta' : 'gamma'
      const { id } = await f.svc.ask('alpha', to, `q${i}`)
      await f.svc.reply(to, id, 'ok', true) // 立即结束，避免触发并发上限
    }
    await expectFail(f.svc.ask('alpha', 'beta', 'one more'), /一小时内已发起/)
    // 别的项目不受影响
    await f.svc.ask('gamma', 'beta', 'mine')
    f.clock.advance(60 * 60 * 1000 + 1)
    await f.svc.ask('alpha', 'beta', 'later')
  })

  it('两个项目之间同时进行中的最多 3 个，结束一个后可再发起', async () => {
    const f = make()
    for (let i = 0; i < MAX_ACTIVE_PER_PAIR; i++) await f.svc.ask('alpha', 'beta', `q${i}`)
    await expectFail(f.svc.ask('alpha', 'beta', 'q4'), /进行中的跨项目消息已有 3 条/)
    // 与第三个项目不受影响
    await f.svc.ask('alpha', 'gamma', 'other')
    await f.svc.reply('beta', 'X-1', 'done', true)
    await f.svc.ask('alpha', 'beta', 'q5')
  })
})

describe('防转问', () => {
  it('处理收到的 X-n 期间不能发起新 project_ask；回复后恢复', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', '问乙')
    await expectFail(f.svc.ask('beta', 'gamma', '转问丙'), /正在处理来自项目 甲 的 X-1/)
    expect(f.delivered.every((d) => d.slug !== 'gamma')).toBe(true)
    await f.svc.reply('beta', 'X-1', '答')
    // 已回复、不再「待处理」：可以发起自己的问题
    expect((await f.svc.ask('beta', 'gamma', '我自己的问题')).id).toBe('X-2')
  })

  it('发起方在等对方回答时不受限（只限接收方）', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q')
    expect((await f.svc.ask('alpha', 'gamma', 'q2')).id).toBe('X-2')
  })
})

describe('接收确认与超时作废', () => {
  it('10 分钟内被接收（注入写出）就不作废', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q')
    f.clock.advance(ACK_TIMEOUT_MS - 1000)
    await f.svc.noteDelivered('beta', 'xp:X-1:1')
    f.clock.advance(5 * ACK_TIMEOUT_MS)
    expect(await f.svc.sweep()).toEqual([])
    expect((await f.svc.thread('alpha', 'X-1')).status).toBe('active')
  })

  it('发送方自己的 key 不算接收；对方读取 / 回复也算接收', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q')
    await f.svc.noteDelivered('alpha', 'xp:X-1:1')
    f.clock.advance(ACK_TIMEOUT_MS)
    expect(await f.svc.sweep()).toEqual(['X-1'])
    const g = make()
    await g.svc.ask('alpha', 'beta', 'q')
    await g.svc.thread('beta', 'X-1')
    g.clock.advance(ACK_TIMEOUT_MS)
    expect(await g.svc.sweep()).toEqual([])
  })

  it('10 分钟没被接收：作废并通知提问方，双方时间线留痕，之后不能回复', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q')
    f.clock.advance(ACK_TIMEOUT_MS - 1)
    expect(await f.svc.sweep()).toEqual([])
    f.clock.advance(1)
    expect(await f.svc.sweep()).toEqual(['X-1'])
    const note = f.delivered.find((d) => d.key === 'xpv:X-1')
    expect(note?.slug).toBe('alpha')
    expect(note?.text).toContain('已作废')
    expect(f.timeline.filter((t) => t.text.includes('已作废')).map((t) => t.slug).sort()).toEqual(['alpha', 'beta'])
    await expectFail(f.svc.reply('beta', 'X-1', 'late'), /已作废/)
    expect(await f.svc.sweep()).toEqual([])
  })

  it('对方没有 Architect 会话（投递不到）同样由超时作废', async () => {
    const f = make()
    f.noArchitect.add('beta')
    await f.svc.ask('alpha', 'beta', 'q')
    f.clock.advance(ACK_TIMEOUT_MS)
    expect(await f.svc.sweep()).toEqual(['X-1'])
  })

  it('后续回复没被接收时通知回复方', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', 'q')
    await f.svc.noteDelivered('beta', 'xp:X-1:1')
    await f.svc.reply('beta', 'X-1', 'a')
    f.clock.advance(ACK_TIMEOUT_MS)
    expect(await f.svc.sweep()).toEqual(['X-1'])
    expect(f.delivered.find((d) => d.key === 'xpv:X-1')?.slug).toBe('beta')
  })

  it('parseDeliveryKey 只认跨项目 key', () => {
    expect(parseDeliveryKey('xp:X-12:3')).toEqual({ id: 'X-12', n: 3 })
    expect(parseDeliveryKey('assigned:TK-1')).toBeUndefined()
  })
})

describe('project_peers 与工具权限', () => {
  async function connect(role: string, f: Fixture, slug = 'alpha'): Promise<(name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>> {
    const server = new McpServer({ name: 't', version: '0' })
    registerCrossProjectTools(
      server,
      {
        currentSlug: slug,
        crossProject: {
          peers: () => f.svc.peers(slug),
          ask: (p, b, k) => f.svc.ask(slug, p, b, k),
          reply: (id, b, d) => f.svc.reply(slug, id, b, d),
          thread: (id) => f.svc.thread(slug, id)
        }
      },
      () => role
    )
    const client = new Client({ name: 'c', version: '0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return async (name, args = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
      return { text: r.content[0].text, isError: r.isError === true }
    }
  }

  it('非 Architect 调用三个工具一律被拒绝，且不产生记录', async () => {
    const f = make()
    for (const role of ['worker-1', 'triage', 'reviewer', 'task-manager']) {
      const call = await connect(role, f)
      for (const [tool, args] of [['project_ask', { project: 'beta', body: 'x' }], ['project_reply', { id: 'X-1', body: 'x' }], ['project_thread', { id: 'X-1' }]] as const) {
        const r = await call(tool, args)
        expect(r.isError).toBe(true)
        expect(r.text).toContain('只有 Architect')
      }
    }
    expect(f.delivered).toHaveLength(0)
  })

  it('Architect 走通 ask → reply → thread，错误以 isError 返回', async () => {
    const f = make()
    const a = await connect('architect', f, 'alpha')
    const b = await connect('architect', f, 'beta')
    const asked = await a('project_ask', { project: 'beta', body: '接口怎么用？', kind: 'question' })
    expect(asked.isError).toBe(false)
    expect(asked.text).toContain('X-1')
    expect((await b('project_reply', { id: 'X-1', body: '这样用' })).isError).toBe(false)
    const th = await a('project_thread', { id: 'X-1' })
    expect(th.text).toContain('接口怎么用？')
    expect(th.text).toContain('这样用')
    const down = await a('project_ask', { project: 'idle', body: 'x' })
    expect(down.isError).toBe(true)
    expect(down.text).toContain('未运行')
  })

  it('project_peers 的 Architect 视图列出全部其他项目与运行状态', async () => {
    const f = make()
    const peers = await f.svc.peers('alpha')
    expect(peers.find((p) => p.slug === 'idle')?.running).toBe(false)
    expect(peers.find((p) => p.slug === 'beta')?.running).toBe(true)
    expect(peers.some((p) => p.slug === 'alpha')).toBe(false)
  })

  it('密钥只出现在消息正文（调用方自己写的），时间线与通知文本里没有正文', async () => {
    const f = make()
    await f.svc.ask('alpha', 'beta', `请用 ${SECRET}`)
    f.clock.advance(ACK_TIMEOUT_MS)
    await f.svc.sweep()
    expect(f.timeline.some((t) => t.text.includes(SECRET))).toBe(false)
    expect(f.delivered.filter((d) => d.key.startsWith('xpv:')).some((d) => d.text.includes(SECRET))).toBe(false)
  })
})

describe('协调者提请求', () => {
  const kinds = async (f: Fixture): Promise<string[]> => (await f.svc.followUps()).map((x) => `${x.thread.id}:${x.kind}`)

  it('投递给目标项目并注明是否转达用户；答复默认就是结论，跟进只算一次，重启后不重复', async () => {
    const f = make()
    expect(await f.svc.askFromCoordinator('乙', '建一个计划任务', true)).toEqual({ id: 'X-1', toName: '乙' })
    expect(f.delivered[0]).toMatchObject({ slug: 'beta' })
    expect(f.delivered[0].text).toContain('来自协调者的请求 X-1')
    expect(f.delivered[0].text).toContain('转达用户已同意的安排')
    // 处理协调者的请求时同样不能转问第三个项目
    await expectFail(f.svc.ask('beta', 'gamma', '乙问丙'), /不能再向其他项目/)
    expect(await kinds(f)).toEqual([])
    await f.svc.reply('beta', 'X-1', '建好了')
    expect((await f.svc.thread('beta', 'X-1')).status).toBe('ended')
    expect(await kinds(f)).toEqual(['X-1:answered'])
    await f.svc.markFollowed('X-1', 'answered')
    const restarted = new CrossProjectService(f.file, { ...hostOf(f) })
    expect(await restarted.followUps()).toEqual([])
    expect(await restarted.coordinatorThreads()).toHaveLength(1)
  })

  it('拒绝要带标记；24 小时没有结论叫一次，之后有结论再叫一次', async () => {
    const f = make()
    await f.svc.askFromCoordinator('beta', '请求一', false)
    await f.svc.reply('beta', 'X-1', '收到，要先问用户', false)
    f.clock.advance(COORDINATOR_OVERDUE_MS)
    expect(await kinds(f)).toEqual(['X-1:overdue'])
    await f.svc.markFollowed('X-1', 'overdue')
    expect(await kinds(f)).toEqual([])
    await f.svc.reply('beta', 'X-1', '和本项目目标不符', undefined, true)
    expect(await kinds(f)).toEqual(['X-1:rejected'])
    await f.svc.ask('alpha', 'beta', '甲问乙')
    await expectFail(f.svc.reply('beta', 'X-2', '不', undefined, true), /只用于/)
  })

  it('项目没有运行就送不到，不留记录；投递后没人接收按没有送到跟进', async () => {
    const f = make()
    await expectFail(f.svc.askFromCoordinator('idle', 'x', false), /没有运行/)
    expect(await f.svc.coordinatorThreads()).toEqual([])
    await f.svc.askFromCoordinator('beta', 'x', false)
    f.clock.advance(ACK_TIMEOUT_MS)
    await f.svc.sweep()
    expect(await kinds(f)).toEqual(['X-1:undelivered'])
  })

  it('达到消息条数上限自动结束的，不记成有答复', async () => {
    const f = make()
    await f.svc.askFromCoordinator('beta', 'x', false)
    for (let i = 1; i < MAX_MESSAGES_PER_THREAD; i++) await f.svc.reply('beta', 'X-1', `进度 ${i}`, false)
    expect(await kinds(f)).toEqual(['X-1:capped'])
  })
})
