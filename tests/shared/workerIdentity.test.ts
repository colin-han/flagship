import { describe, expect, it } from 'vitest'
import type { SessionConfig } from '../../src/shared/types'
import {
  autoDisplayName,
  fillMissingIdentities,
  internalRoleOf,
  displayNameOfSessionName,
  labelOfSessionName,
  migrateWorkerIdentity,
  modelPrefix,
  parseWorkerRef,
  resolveSession,
  sessionLabel,
  slotPrefix,
  validateDisplayName,
  workerRef
} from '../../src/shared/workerIdentity'

const s = (role: string, extra: Partial<SessionConfig> = {}): SessionConfig => ({ role, model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', ...extra })
const infra = (): SessionConfig[] => [s('triage', { cwd: 'repo' }), s('reviewer', { cwd: 'integration' }), s('task-manager', { cwd: 'repo' })]
const profileExists = (name: string): boolean => name === 'Claude Official'

type Row = { role: string; workerId?: number; displayName?: string; profileSlot?: string; tier?: string }
const rows = (raw: Record<string, unknown>): Row[] =>
  (raw['sessions'] as SessionConfig[]).map((x) => ({ role: x.role, workerId: x.workerId, displayName: x.displayName, profileSlot: x.profileSlot, ...(x.tier ? { tier: x.tier } : {}) }))

describe('W-n 引用', () => {
  it('编号 ↔ W-n；大小写敏感（w-3 是新 worker 的内部角色名）', () => {
    expect(workerRef(0)).toBe('W-0')
    expect(parseWorkerRef('W-12')).toBe(12)
    expect(parseWorkerRef(' W-0 ')).toBe(0)
    for (const bad of ['w-3', 'W-', 'W-01', 'W-H-1', 'worker-1']) expect(parseWorkerRef(bad)).toBeUndefined()
    expect(internalRoleOf(5)).toBe('w-5')
  })

  it('对外标签：带编号 W-n（显示名），其余角色名', () => {
    expect(sessionLabel({ role: 'worker-1', workerId: 1, displayName: 'W-H-1' })).toBe('W-1（W-H-1）')
    expect(sessionLabel({ role: 'triage' })).toBe('triage')
  })
})

describe('自动命名（D-56 第 4 条）', () => {
  it('槽位前缀：worker-high → H，plan → P，triage → T', () => {
    expect(slotPrefix('worker-high')).toBe('H')
    expect(slotPrefix('worker-middle')).toBe('M')
    expect(slotPrefix('worker-low')).toBe('L')
    expect(slotPrefix('plan')).toBe('P')
    expect(slotPrefix('reviewer')).toBe('R')
  })

  it('模型前缀：大写、非字母数字换 _、合并重复并去首尾', () => {
    expect(modelPrefix('glm-5.7-flash[1m]')).toBe('GLM_5_7_FLASH_1M')
    expect(modelPrefix('claude-opus-4-5')).toBe('CLAUDE_OPUS_4_5')
    expect(modelPrefix('--a..b__')).toBe('A_B')
    expect(modelPrefix('[]')).toBe('WORKER')
  })

  it('序号 = 同前缀最大序号 + 1（不回填空缺，与已有名字不冲突）', () => {
    expect(autoDisplayName({ profileSlot: 'worker-middle', model: 'x' }, [])).toBe('W-M-1')
    expect(autoDisplayName({ profileSlot: 'worker-middle', model: 'x' }, ['W-M-1', 'W-M-3', 'W-H-9'])).toBe('W-M-4')
    expect(autoDisplayName({ model: 'glm-5.7-flash[1m]' }, [])).toBe('W-GLM_5_7_FLASH_1M-1')
    expect(autoDisplayName({ model: 'glm-5.7-flash[1m]' }, ['W-GLM_5_7_FLASH_1M-1'])).toBe('W-GLM_5_7_FLASH_1M-2')
  })
})

describe('显示名校验（不要求唯一）', () => {
  it('非空、长度、控制字符、不能像 W-n / M-n / S-n；中文与特殊字符都允许', () => {
    expect(validateDisplayName('前端小王')).toBeUndefined()
    expect(validateDisplayName('a|b `x` (y)（z）')).toBeUndefined()
    expect(validateDisplayName('  ')).toContain('不能为空')
    expect(validateDisplayName('x'.repeat(41))).toContain('不能超过')
    expect(validateDisplayName('a\nb')).toContain('控制字符')
    for (const n of ['W-3', 'M-1', 'S-12']) expect(validateDisplayName(n)).toContain('编号引用')
  })
})

describe('三向解析：W-n / 显示名 / 内部角色名', () => {
  const sessions = [
    s('architect', { workerId: 0, displayName: 'Architect' }),
    s('worker-1', { workerId: 1, displayName: 'W-H-1' }),
    s('w-5', { workerId: 5, displayName: '前端小王', kind: 'worker' }),
    s('triage')
  ]
  const names = { architect: 'p-architect', 'worker-1': 'p-worker-1', 'w-5': 'p-w-5', triage: 'p-triage' }

  it('角色名、会话名、W-n、显示名（大小写不敏感）都能解析到同一会话', () => {
    for (const q of ['worker-1', 'p-worker-1', 'W-1', 'W-H-1', 'w-h-1']) expect(resolveSession(q, sessions, names)?.role).toBe('worker-1')
    for (const q of ['w-5', 'W-5', '前端小王', 'p-w-5']) expect(resolveSession(q, sessions, names)?.role).toBe('w-5')
    expect(resolveSession('W-0', sessions, names)?.role).toBe('architect')
    expect(resolveSession('triage', sessions, names)?.role).toBe('triage')
    expect(resolveSession('W-9', sessions, names)).toBeUndefined()
    expect(resolveSession('', sessions, names)).toBeUndefined()
  })

  it('显示名重名：按名字解析报错并提示改用编号，编号仍可用', () => {
    const dup = [s('w-1', { workerId: 1, displayName: '小王', kind: 'worker' }), s('w-2', { workerId: 2, displayName: '小王', kind: 'worker' })]
    expect(() => resolveSession('小王', dup, {})).toThrow(/W-1、W-2.*改用编号/)
    expect(resolveSession('W-2', dup, {})?.role).toBe('w-2')
  })

  it('会话名 → 对外标签（输出层映射）；非编号会话 / 外部名原样', () => {
    expect(labelOfSessionName('p-worker-1', sessions, names)).toBe('W-1（W-H-1）')
    expect(labelOfSessionName('p-triage', sessions, names)).toBe('p-triage')
    expect(displayNameOfSessionName('p-worker-1', sessions, names)).toBe('W-H-1')
    expect(displayNameOfSessionName('p-triage', sessions, names)).toBe('triage')
    expect(displayNameOfSessionName('p-unknown', sessions, names)).toBe('p-unknown')
    expect(labelOfSessionName('someone-else', sessions, names)).toBe('someone-else')
  })
})

describe('迁移（D-56 第 3 条）', () => {
  it('标准形态 + worker-ui 当作 worker-4（flagship）：编号、显示名、槽位与映射表一致；手动档位被槽位取代；Monitor 不编号', () => {
    const raw = {
      modelProfile: 'Claude Official',
      sessions: [
        ...infra(),
        s('architect', { model: 'opus', profileSlot: 'plan' }),
        s('worker-1', { profileSlot: 'worker-high' }),
        s('worker-2', { profileSlot: 'worker-middle' }),
        s('worker-ui', { kind: 'worker', profileSlot: 'worker-low', tier: 'L' }),
        s('health-monitor', { kind: 'monitor', profileSlot: 'worker-middle' }),
        s('worker-3', { kind: 'worker', model: 'opus', profileSlot: 'worker-middle', tier: 'H' })
      ]
    }
    const r = migrateWorkerIdentity(raw, { profileExists })
    expect(r.changed).toBe(true)
    expect(rows(r.raw).filter((x) => x.workerId !== undefined)).toEqual([
      { role: 'architect', workerId: 0, displayName: 'Architect', profileSlot: 'plan' },
      { role: 'worker-1', workerId: 1, displayName: 'W-H-1', profileSlot: 'worker-high' },
      { role: 'worker-2', workerId: 2, displayName: 'W-M-1', profileSlot: 'worker-middle' },
      { role: 'worker-ui', workerId: 4, displayName: 'W-L-1', profileSlot: 'worker-low' },
      { role: 'worker-3', workerId: 3, displayName: 'W-M-2', profileSlot: 'worker-middle' }
    ])
    expect(rows(r.raw).find((x) => x.role === 'health-monitor')?.workerId).toBeUndefined()
    expect(rows(r.raw).find((x) => x.role === 'triage')?.workerId).toBeUndefined()
    expect(r.raw['nextWorkerId']).toBe(5)
    expect(r.raw['modelProfile']).toBe('Claude Official')
  })

  it('只有 2 个 worker、没有 Profile（lupin）：W-H-1、W-M-1，改为引用 Claude Official', () => {
    const raw = { sessions: [...infra(), s('architect', { model: 'opus' }), s('worker-1', { model: 'opus' }), s('worker-2', { kind: 'worker', model: 'opus' }), s('lupin-log', { kind: 'monitor' })] }
    const r = migrateWorkerIdentity(raw, { profileExists })
    expect(rows(r.raw).filter((x) => x.workerId !== undefined).map((x) => [x.role, x.workerId, x.displayName, x.profileSlot])).toEqual([
      ['architect', 0, 'Architect', 'plan'],
      ['worker-1', 1, 'W-H-1', 'worker-high'],
      ['worker-2', 2, 'W-M-1', 'worker-middle']
    ])
    expect(r.raw['modelProfile']).toBe('Claude Official')
    expect(r.raw['nextWorkerId']).toBe(3)
    expect(r.notes.some((n) => n.includes('改为引用 Claude Official'))).toBe(true)
  })

  it('没有 Profile 且 Claude Official 不存在：保持不引用，只分配编号与显示名（不绑槽位、保留档位）', () => {
    const r = migrateWorkerIdentity({ sessions: [s('worker-1', { tier: 'M' })] }, { profileExists: () => false })
    expect(r.raw['modelProfile']).toBeUndefined()
    expect(rows(r.raw)).toEqual([{ role: 'worker-1', workerId: 1, displayName: 'W-H-1', profileSlot: undefined, tier: 'M' }])
    expect(r.notes.some((n) => n.includes('不存在'))).toBe(true)
  })

  it('其他非 worker-N 命名的 worker 排在最大编号之后：有槽位按槽位命名，否则按模型；worker-N（N≥5）保留编号', () => {
    const raw = {
      sessions: [
        s('architect'),
        s('worker-1'),
        s('ui-worker', { kind: 'worker', profileSlot: 'worker-middle' }),
        s('glm-worker', { kind: 'worker', model: 'glm-5.7-flash[1m]' }),
        s('worker-7', { model: 'haiku' })
      ]
    }
    const r = migrateWorkerIdentity(raw, { profileExists })
    expect(rows(r.raw).map((x) => [x.role, x.workerId, x.displayName])).toEqual([
      ['architect', 0, 'Architect'],
      ['worker-1', 1, 'W-H-1'],
      ['ui-worker', 8, 'W-M-1'],
      ['glm-worker', 9, 'W-GLM_5_7_FLASH_1M-1'],
      ['worker-7', 7, 'W-HAIKU-1']
    ])
    expect(r.raw['nextWorkerId']).toBe(10)
  })

  it('已经迁移过（有 nextWorkerId）：幂等，不改任何东西；手动改过的显示名与槽位保留', () => {
    const first = migrateWorkerIdentity({ sessions: [...infra(), s('architect'), s('worker-1'), s('worker-2', { kind: 'worker' })] }, { profileExists })
    const edited = { ...first.raw, modelProfile: 'GLM', sessions: (first.raw['sessions'] as SessionConfig[]).map((x) => (x.role === 'worker-1' ? { ...x, displayName: '老大', profileSlot: 'worker-middle' as const } : x)) }
    const again = migrateWorkerIdentity(edited, { profileExists })
    expect(again.changed).toBe(false)
    expect(again.raw).toBe(edited)
  })

  it('已迁移但有会话缺编号（如手工加的）：只补号，不动 Profile 与槽位，编号从 nextWorkerId 继续', () => {
    const raw = { nextWorkerId: 6, sessions: [s('architect', { workerId: 0, displayName: 'Architect' }), s('worker-1', { workerId: 1, displayName: 'W-H-1' }), s('extra', { kind: 'worker', model: 'opus' })] }
    const r = migrateWorkerIdentity(raw, { profileExists })
    expect(r.changed).toBe(true)
    expect(rows(r.raw).at(-1)).toEqual({ role: 'extra', workerId: 6, displayName: 'W-OPUS-1', profileSlot: undefined })
    expect(r.raw['nextWorkerId']).toBe(7)
    expect(r.raw['modelProfile']).toBeUndefined()
  })
})

describe('补号（新建项目）', () => {
  it('默认会话：architect → 0，worker-N → N，显示名按模型；已有编号不变；不改槽位 / Profile', () => {
    const r = fillMissingIdentities({ sessions: [...infra(), s('architect', { model: 'opus' }), s('worker-1', { model: 'opus' }), s('worker-2'), s('worker-3'), s('worker-4', { model: 'haiku' })] })
    expect(r.sessions.filter((x) => x.workerId !== undefined).map((x) => [x.role, x.workerId, x.displayName])).toEqual([
      ['architect', 0, 'Architect'],
      ['worker-1', 1, 'W-OPUS-1'],
      ['worker-2', 2, 'W-SONNET-1'],
      ['worker-3', 3, 'W-SONNET-2'],
      ['worker-4', 4, 'W-HAIKU-1']
    ])
    expect(r.nextWorkerId).toBe(5)
    expect(r.changed).toBe(true)
    expect(fillMissingIdentities({ sessions: r.sessions, nextWorkerId: r.nextWorkerId }).changed).toBe(false)
  })
})
