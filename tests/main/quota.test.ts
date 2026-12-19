import { describe, expect, it } from 'vitest'
import { QuotaEngine, type QuotaDeps, type QuotaFile, type QuotaTarget } from '../../src/main/quota'
import { parseApiErrorTail, type TranscriptApiError } from '../../src/main/session/contextUsage'
import { planDispatch } from '../../src/shared/dispatchRules'
import { quotaChip } from '../../src/renderer/quotaLogic'
import { manualClock } from '../helpers/clock'
import type { Task } from '../../src/shared/types'

const T0 = Date.parse('2026-11-20T04:00:00Z')
const HOUR = 3600_000

function setup(opts: { file?: QuotaFile } = {}) {
  const clock = manualClock(T0)
  const targets: QuotaTarget[] = [
    { slug: 'p', role: 'worker-1', name: 'p-worker-1', profile: 'official', status: 'busy', sessionId: 's1', cwd: '/a', isWorker: true },
    { slug: 'p', role: 'architect', name: 'p-architect', profile: 'official', status: 'idle', sessionId: 's2', cwd: '/b', isWorker: false },
    { slug: 'q', role: 'worker-1', name: 'q-worker-1', profile: 'official', status: 'idle', sessionId: 's3', cwd: '/c', isWorker: true },
    { slug: 'p', role: 'worker-glm', name: 'p-worker-glm', profile: 'glm', status: 'busy', sessionId: 's4', cwd: '/d', isWorker: true }
  ]
  const errors = new Map<string, TranscriptApiError>()
  const log: string[] = []
  const tasks = new Map<string, Task[]>([['p-worker-1', [{ id: 'TK-1' } as Task]]])
  let saved: QuotaFile | undefined = opts.file
  /** 各会话当前的徽标（name → 徽标），模拟 sessions.setQuota（TK-276） */
  const badges = new Map<string, { profile: string; resetAt?: number; text: string }>()
  const deps: QuotaDeps = {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    load: async () => saved,
    save: async (f) => void (saved = JSON.parse(JSON.stringify(f)) as QuotaFile),
    targets: () => targets,
    readError: async (t) => errors.get(t.name),
    hibernate: async (t, reason) => {
      t.status = 'dormant'
      log.push(`hibernate ${t.name} ${reason}`)
      return true
    },
    wake: (t) => void log.push(`wake ${t.name}`),
    activeTasks: async (t) => tasks.get(t.name) ?? [],
    noteTask: async (t, id, note) => void log.push(`note ${t.name} ${id} ${note}`),
    releaseTask: async (t, id) => void log.push(`release ${t.name} ${id}`),
    continueTask: (t, id, text) => void log.push(`continue ${t.name} ${id} ${text}`),
    notifyUser: async (_s, text) => void log.push(`notify ${text}`),
    setBadge: (t, info) => void (info ? badges.set(t.name, info) : badges.delete(t.name))
  }
  const engine = new QuotaEngine(deps)
  return { clock, targets, errors, log, engine, deps, badges, saved: () => saved }
}

const fiveHour = (at: number): TranscriptApiError => ({ text: "You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)", at: new Date(at).toISOString(), error: 'rate_limit' })

describe('切换 Model Provider 后清掉旧限额徽标（TK-276）', () => {
  const glmError = (at: number): TranscriptApiError => ({ text: "You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)", at: new Date(at).toISOString(), error: 'rate_limit' })

  it('glm 限额挂上徽标 → 会话改用官方账号：巡检 / syncBadges 后徽标消失', async () => {
    const s = setup()
    s.errors.set('p-worker-glm', glmError(T0 - 60_000))
    await s.engine.scan()
    expect(s.badges.get('p-worker-glm')?.profile).toBe('glm')
    expect(s.badges.has('p-worker-1')).toBe(false)
    s.targets[3].profile = 'official' // 用户把它的 Model Provider 改成官方账号
    await s.engine.syncBadges() // 配置变更后立即同步，不用等巡检
    expect(s.badges.has('p-worker-glm')).toBe(false)
  })

  it('不调 syncBadges 时，下一轮 scan 也会清掉旧徽标', async () => {
    const s = setup()
    s.errors.set('p-worker-glm', glmError(T0 - 60_000))
    await s.engine.scan()
    s.targets[3].profile = 'official'
    s.targets[3].status = 'idle' // 新会话启动
    s.errors.delete('p-worker-glm') // 新会话的 transcript 里没有旧错误
    await s.engine.scan()
    expect(s.badges.has('p-worker-glm')).toBe(false)
  })

  it('已切走的会话：glm 限额到点解除不报错，也不会给它重新挂上徽标；仍在 glm 的会话徽标被清', async () => {
    const s = setup()
    s.errors.set('p-worker-glm', glmError(T0 - 60_000))
    await s.engine.scan()
    s.targets.push({ slug: 'p', role: 'worker-glm2', name: 'p-worker-glm2', profile: 'glm', status: 'idle', sessionId: 's5', cwd: '/e', isWorker: true })
    await s.engine.scan() // 第二个 glm 会话也挂上徽标
    expect(s.badges.get('p-worker-glm2')?.profile).toBe('glm')
    s.targets[3].profile = 'official' // glm 会话切走（未同步徽标：模拟 resume 先于巡检）
    await expect(s.engine.resume('glm')).resolves.toBeUndefined()
    expect(s.badges.size).toBe(0) // 旧徽标按“徽标记录的 profile”清除，已切走的也清了
    expect(s.engine.limitOf('glm')).toBeUndefined()
    await s.engine.scan()
    expect(s.badges.size).toBe(0) // 解除后不会重新挂徽标
  })

  it('切到的新 profile 本身正在限额中：徽标显示新 profile 的重置时间', async () => {
    const s = setup()
    s.errors.set('p-worker-glm', glmError(T0 - 60_000))
    await s.engine.scan()
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan() // 官方账号也进入限额
    const official = s.engine.limitOf('official')!
    s.targets[3].profile = 'official'
    await s.engine.syncBadges()
    expect(s.badges.get('p-worker-glm')).toMatchObject({ profile: 'official', resetAt: official.resetAt, text: official.text })
  })
})

describe('QuotaEngine', () => {
  it('检测到限额：同账号会话休眠、任务留记录、只通知一次', async () => {
    const s = setup()
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000)) // 上海 12:00，重置 14:10
    await s.engine.scan()
    await s.engine.scan()
    expect(s.targets.map((t) => t.status)).toEqual(['dormant', 'dormant', 'dormant', 'busy'])
    expect(s.log.filter((l) => l.startsWith('note'))).toHaveLength(1)
    expect(s.log.filter((l) => l.startsWith('notify'))).toHaveLength(1)
    expect(s.log.find((l) => l.startsWith('notify'))).toContain('3 个会话已休眠')
    expect(s.engine.limitOf('official')).toBeDefined()
    expect(s.engine.limitOf('glm')).toBeUndefined()
  })

  it('到点唤醒并注入「继续 TK-n」；重置前不唤醒', async () => {
    const s = setup()
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan()
    const lim = s.engine.limitOf('official')!
    s.clock.advance(lim.resumeAt - s.clock.now() - 1000)
    await s.engine.scan()
    expect(s.log.some((l) => l.startsWith('wake'))).toBe(false)
    s.clock.advance(2000)
    await s.engine.scan()
    expect(s.engine.limitOf('official')).toBeUndefined()
    expect(s.log).toContain('wake p-worker-1')
    expect(s.log).toContain('wake p-architect')
    expect(s.log.some((l) => l.includes('continue p-worker-1 TK-1') && l.includes('限额已重置，继续 TK-1'))).toBe(true)
    expect(s.log.some((l) => l.startsWith('continue p-architect'))).toBe(false)
  })

  it('解除后 transcript 里残留的旧错误不会再次触发', async () => {
    const s = setup()
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan()
    s.clock.advance(s.engine.limitOf('official')!.resumeAt - s.clock.now() + 1000)
    await s.engine.scan()
    s.targets.forEach((t) => (t.status = 'idle'))
    await s.engine.scan()
    expect(s.engine.limitOf('official')).toBeUndefined()
  })

  it('重置超过 6 小时：任务释放回 todo', async () => {
    const s = setup()
    s.errors.set('p-worker-1', { text: "You've hit your weekly limit · resets Nov 25 at 9am (Asia/Shanghai)", at: new Date(T0 - 1000).toISOString(), error: 'rate_limit' })
    await s.engine.scan()
    expect(s.log).toContain('release p-worker-1 TK-1')
    expect(s.log.some((l) => l.startsWith('note'))).toBe(false)
  })

  it('重启后从持久化恢复定时', async () => {
    const s = setup()
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan()
    const file = s.saved()!
    const s2 = setup({ file })
    await s2.engine.restore()
    expect(s2.engine.limitOf('official')).toBeDefined()
    expect(s2.clock.pending()).toBe(1)
  })

  it('过旧的错误不触发', async () => {
    const s = setup()
    s.errors.set('p-worker-1', fiveHour(T0 - 3 * HOUR))
    await s.engine.scan()
    expect(s.engine.limitOf('official')).toBeUndefined()
  })
})

describe('限额期间被跳过的唤醒（TK-275）', () => {
  const reviewer: QuotaTarget = { slug: 'p', role: 'reviewer', name: 'p-reviewer', profile: 'official', status: 'dormant', sessionId: 's9', cwd: '/r', isWorker: false }

  it('限额前已休眠的会话：deferWake 登记后，重置时被唤醒（不是「继续任务」）；重复登记只记一次', async () => {
    const s = setup()
    s.targets.push(reviewer)
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan()
    s.engine.deferWake('official', 'p', 'reviewer')
    s.engine.deferWake('official', 'p', 'reviewer')
    expect(s.engine.limitOf('official')?.wakeLater).toEqual([{ slug: 'p', role: 'reviewer' }])
    s.clock.advance(s.engine.limitOf('official')!.resumeAt - s.clock.now() + 1000)
    await s.engine.scan()
    expect(s.log.filter((l) => l === 'wake p-reviewer')).toHaveLength(1)
    expect(s.log.some((l) => l.startsWith('continue p-reviewer'))).toBe(false)
  })

  it('本来就在 sessions 里的不重复登记 / 重复唤醒；没有限额的 profile 什么也不做', async () => {
    const s = setup()
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan()
    s.engine.deferWake('official', 'p', 'architect') // 已因限额休眠，在 sessions 里
    expect(s.engine.limitOf('official')?.wakeLater).toBeUndefined()
    s.engine.deferWake('glm', 'p', 'reviewer') // glm 没有限额
    expect(s.engine.limitOf('glm')).toBeUndefined()
  })

  it('登记持久化：重启后恢复限额，重置时仍唤醒登记的会话', async () => {
    const s = setup()
    s.targets.push(reviewer)
    s.errors.set('p-worker-1', fiveHour(T0 - 60_000))
    await s.engine.scan()
    s.engine.deferWake('official', 'p', 'reviewer')
    await s.engine.scan() // 等串行队列里的持久化完成
    const s2 = setup({ file: s.saved()! })
    s2.targets.push({ ...reviewer })
    await s2.engine.restore()
    expect(s2.engine.limitOf('official')?.wakeLater).toEqual([{ slug: 'p', role: 'reviewer' }])
    s2.clock.advance(s2.engine.limitOf('official')!.resumeAt - s2.clock.now() + 1000)
    await s2.engine.scan()
    expect(s2.log).toContain('wake p-reviewer')
  })
})

describe('parseApiErrorTail', () => {
  const rec = (o: object): string => JSON.stringify({ type: 'assistant', ...o })
  it('最新一条是限额错误时返回文本', () => {
    const t = [rec({ message: { content: [{ type: 'text', text: 'ok' }] } }), rec({ isApiErrorMessage: true, error: 'rate_limit', timestamp: 'x', message: { content: [{ type: 'text', text: 'limit' }] } })].join('\n')
    expect(parseApiErrorTail(t)).toEqual({ text: 'limit', at: 'x', error: 'rate_limit' })
  })
  it('最新一条是正常回复则无', () => {
    const t = [rec({ isApiErrorMessage: true, message: { content: 'limit' } }), rec({ message: { content: 'ok' } })].join('\n')
    expect(parseApiErrorTail(t)).toBeUndefined()
  })
})

describe('派单与徽标', () => {
  it('限额中的 worker 不被派单，等待原因带重置时间', () => {
    const r = planDispatch({
      tasks: [{ id: 'TK-2', status: 'todo', priority: 'P1', level: 5, createdAt: '2026-11-20T00:00:00Z' } as never],
      workers: [{ name: 'w', tier: 'L', idle: true, limited: '限额中，12:10 重置' } as never]
    } as never)
    expect(r.assignments).toHaveLength(0)
    expect(JSON.stringify(r.waits)).toContain('限额中')
  })
  it('徽标文本', () => {
    const c = quotaChip({ profile: 'official', kind: '5h', resetAt: T0 + HOUR, text: 'raw' }, T0)!
    expect(c.text).toContain('限额中')
    expect(c.title).toContain('raw')
    expect(c.title.endsWith('额度已提前恢复时可手动解除（点徽标操作）')).toBe(true) // TK-64
    expect(quotaChip(undefined, T0)).toBeUndefined()
  })
})
