import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QuotaService, type QuotaServiceHost } from '../../../src/main/controller/quota'
import type { ProjectContext } from '../../../src/main/controller/types'
import type { FlagshipEvent, Task } from '../../../src/shared/types'
import { manualClock } from '../../helpers/clock'

// 手动解除限额（本机看板 TK-64）：QuotaService.manualResume 复用 QuotaEngine.resume，
// 这里验证服务层的组装：状态清空、持久化、唤醒、注入「继续」、时间线记录、无限额时无副作用、
// 额度其实没恢复时下一轮巡检重新休眠。引擎本身的行为（徽标清理、wakeLater 等）由 tests/main/quota.test.ts 覆盖。

const T0 = Date.parse('2026-12-19T04:00:00Z') // 上海 12:00，文案里的 14:10 重置在未来
const FIVE_HOUR = (at: number): { text: string; at: string; error: 'rate_limit' } => ({ text: "You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)", at: new Date(at).toISOString(), error: 'rate_limit' })

function setup(opts: { error?: { text: string; at: string } } = {}) {
  const clock = manualClock(T0)
  const dir = mkdtempSync(join(tmpdir(), 'quota-manual-'))
  const errors = new Map<string, { text: string; at: string }>(opts.error ? [['p-worker-2', opts.error]] : [])
  const log: string[] = []
  const injects: string[] = []
  const events: FlagshipEvent[] = []
  const badges = new Map<string, { profile: string; text: string }>()
  // fake 只实现 QuotaService 用到的成员；未列出的 ProjectContext 成员用不到
  const ctx = {
    cfg: { slug: 'p', sessions: [{ role: 'worker-2' }, { role: 'architect' }] },
    triageName: 'triage',
    sessions: {
      list: () => [{ role: 'worker-2', name: 'p-worker-2', status: 'busy', sessionId: 's1', cwd: '/c' }],
      hibernate: async (role: string, reason: string) => {
        log.push(`hibernate ${role} ${reason}`)
        return true
      },
      wake: (role: string) => {
        log.push(`wake ${role}`)
        return Promise.resolve()
      },
      setQuota: (name: string, info: { profile: string; text: string } | undefined) => void (info ? badges.set(name, info) : badges.delete(name)),
      effectiveProviderOf: () => undefined
    },
    board: {
      listTasks: async () => [{ id: 'TK-1', assignee: 'p-worker-2', status: 'in_progress' } as Task],
      updateTask: async (actor: string, id: string, patch: unknown) => void log.push(`task ${id} ${actor} ${JSON.stringify(patch)}`)
    },
    events: { append: async (e: FlagshipEvent) => { events.push(e); return e } }
  } as unknown as ProjectContext
  const host = {
    contexts: new Map([['p', ctx]]),
    deps: {
      paths: { dataDir: dir },
      // 时钟注入：scan 的「错误是否新鲜」与「重置时间是否已过」都按 now 判断
      quotaClock: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      // transcript 末尾的最新 API 错误：e2e 之外用注入的假读数
      readApiError: async (_cwd: string, sessionId: string) => (sessionId === 's1' ? errors.get('p-worker-2') : undefined)
    },
    injectorFor: () => ({ enqueueOnce: (_key: string, text: string) => void injects.push(text) }),
    overview: { changed: () => undefined },
    requeueUnroutedInputs: async () => undefined
  } as unknown as QuotaServiceHost
  const svc = new QuotaService(host)
  return { svc, ctx, log, injects, events, badges, errors, file: () => join(dir, 'quota.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('QuotaService.manualResume（TK-64 手动解除限额）', () => {
  it('手动解除：状态清空、持久化、会话被唤醒、进行中任务收到「继续」、徽标清掉、时间线有记录', async () => {
    const s = setup({ error: FIVE_HOUR(T0 - 60_000) })
    try {
      await s.svc.scan() // 巡检发现限额：会话休眠、徽标挂上、任务留记录
      expect(s.svc.limitOf(s.ctx, 'worker-2')).toBeDefined()
      expect(s.badges.get('p-worker-2')?.profile).toBe('official')
      expect(s.log.some((l) => l.startsWith('hibernate'))).toBe(true)

      const ok = await s.svc.manualResume(s.ctx, 'worker-2')
      expect(ok).toBe(true)
      expect(s.svc.limitOf(s.ctx, 'worker-2')).toBeUndefined()
      // 持久化：限额清空、记下解除时间
      const f = JSON.parse(readFileSync(s.file(), 'utf8')) as { limits: unknown[]; clearedAt: Record<string, number> }
      expect(f.limits).toEqual([])
      expect(f.clearedAt.official).toBeGreaterThan(0)
      // 会话被唤醒；进行中任务收到「限额已重置，继续 TK-n」；徽标清掉
      expect(s.log).toContain('wake worker-2')
      expect(s.injects.some((t) => t.includes('限额已重置，继续 TK-1'))).toBe(true)
      expect(s.badges.size).toBe(0)
      // 时间线：谁手动解除了哪个账号的限额
      const ev = s.events.find((e) => e.actor === 'user' && e.kind === 'notice')
      expect(ev?.text).toContain('手动解除')
      expect(ev?.text).toContain('官方 Claude 账号')
    } finally {
      s.cleanup()
    }
  })

  it('该账号没有限额时：返回 false，无任何副作用（不写文件、不写事件、不注入）', async () => {
    const s = setup()
    try {
      const ok = await s.svc.manualResume(s.ctx, 'worker-2')
      expect(ok).toBe(false)
      expect(existsSync(s.file())).toBe(false)
      expect(s.events).toHaveLength(0)
      expect(s.injects).toHaveLength(0)
      expect(s.log).toHaveLength(0)
    } finally {
      s.cleanup()
    }
  })

  it('额度其实没恢复时：下一轮巡检读到新限额报错，重新休眠并挂徽标', async () => {
    const s = setup({ error: FIVE_HOUR(T0 - 60_000) })
    try {
      await s.svc.scan()
      await s.svc.manualResume(s.ctx, 'worker-2')
      expect(s.svc.limitOf(s.ctx, 'worker-2')).toBeUndefined()
      // 会话再次撞限额：新错误的时间在解除之后（clearedAt 只过滤解除前的旧错误）
      s.ctx.sessions.list = () => [{ role: 'worker-2', name: 'p-worker-2', model: 'demo-model', status: 'idle', sessionId: 's1', cwd: '/c' }]
      s.errors.set('p-worker-2', FIVE_HOUR(T0 + 60_000))
      await s.svc.scan()
      expect(s.svc.limitOf(s.ctx, 'worker-2')).toBeDefined()
      expect(s.log.filter((l) => l.startsWith('hibernate'))).toHaveLength(2)
      expect(s.badges.get('p-worker-2')?.profile).toBe('official')
    } finally {
      s.cleanup()
    }
  })
})
