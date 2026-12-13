import { describe, expect, it } from 'vitest'
import { IDLE_UPDATE } from '../../src/shared/ipc'
import type { ResourceSnapshot } from '../../src/shared/resources'
import { BADGE_WIDTH, buildBadges, fitBadges, leftText, MORE_WIDTH, resourceBadgeText, type StatusBadge, type StatusInputs } from '../../src/renderer/titleStatusLogic'

const NOW = Date.parse('2026-12-10T22:00:00.000Z')
const base: StatusInputs = {
  scope: 'project',
  update: IDLE_UPDATE,
  release: { phase: 'idle' },
  resource: null,
  resourceSnapshot: null,
  load: null,
  signing: null,
  location: null,
  now: NOW
}

const snapWith = (windowEnd: string): ResourceSnapshot => ({
  resources: [],
  states: [{ resource: 'local:compute', phase: 'exclusive', windowEnd, warned: false }],
  requests: [],
  history: []
})

describe('buildBadges', () => {
  it('没有任何提示时没有徽标', () => {
    expect(buildBadges(base)).toEqual([])
  })

  it('更新状态：进行中为中性色，构建失败 / 已回滚为 error', () => {
    expect(buildBadges({ ...base, update: { phase: 'available', branch: 'main', behind: 2, head: 'abcdef1234' } })).toEqual([{ id: 'update', tone: 'info', text: '有新版本' }])
    const building = buildBadges({ ...base, update: { phase: 'building', branch: 'main', head: 'abcdef1234', hot: false } })
    expect(building[0]).toMatchObject({ tone: 'info', text: 'abcdef1 构建中' })
    expect(buildBadges({ ...base, update: { phase: 'failed', head: 'abcdef1234', error: 'x', logFile: '/l' } })[0]).toMatchObject({ tone: 'error', text: '构建失败' })
    expect(buildBadges({ ...base, update: { phase: 'rolledBack', commit: 'abcdef1234', reason: 'x' } })[0]).toMatchObject({ tone: 'error', text: '已回滚' })
  })

  it('发布状态只在项目窗口显示；app 级窗口（成本 / 总览）不含', () => {
    const release = { phase: 'available', ahead: 3, branch: 'develop', releaseBranch: 'main' } as const
    expect(buildBadges({ ...base, release })).toEqual([{ id: 'release', tone: 'info', text: '待发布 3' }])
    expect(buildBadges({ ...base, release, scope: 'app' })).toEqual([])
    expect(buildBadges({ ...base, release: { phase: 'failed', error: 'x', logFile: '/l' } })[0]).toMatchObject({ id: 'release', tone: 'error', text: '发布失败' })
  })

  it('资源：独占中带剩余时间，即将到期为 warn', () => {
    const snap = snapWith('2026-12-10T22:25:00.000Z')
    expect(buildBadges({ ...base, resource: { kind: 'exclusive', text: 't' }, resourceSnapshot: snap })).toEqual([{ id: 'resource', tone: 'info', text: '独占中 · 剩 25 分' }])
    expect(buildBadges({ ...base, resource: { kind: 'expiring', text: 't' }, resourceSnapshot: snap })[0]).toMatchObject({ tone: 'warn', text: '独占即将到期 · 剩 25 分' })
    expect(resourceBadgeText({ kind: 'yielding', text: 't' }, null, NOW)).toBe('资源让出中')
  })

  it('负载高 / 非正式位置 / 未稳定签名为 warn；官方位置与已选择不再提醒的签名不显示', () => {
    const out = buildBadges({
      ...base,
      load: { load: 12.3, cores: 8, minutes: 6, top: [] },
      location: { official: false, message: '非正式位置' },
      signing: { kind: 'adhoc', dismissed: false }
    })
    expect(out.map((b) => [b.id, b.tone])).toEqual([
      ['overload', 'warn'],
      ['location', 'warn'],
      ['signing', 'warn']
    ])
    expect(out[0]?.text).toBe('负载高 12.3')
    expect(buildBadges({ ...base, location: { official: true }, signing: { kind: 'adhoc', dismissed: true } })).toEqual([])
  })

  it('严重的在前：error > warn > info，同级保持固定顺序', () => {
    const out = buildBadges({
      ...base,
      update: { phase: 'failed', head: 'abcdef1234', error: 'x', logFile: '/l' },
      release: { phase: 'available', ahead: 1, branch: 'develop', releaseBranch: 'main' },
      load: { load: 9, cores: 8, minutes: 6, top: [] }
    })
    expect(out.map((b) => b.id)).toEqual(['update', 'overload', 'release'])
  })
})

describe('leftText', () => {
  it('分钟 / 小时', () => {
    expect(leftText(25 * 60_000)).toBe('25 分')
    expect(leftText(120 * 60_000)).toBe('2 时')
    expect(leftText(125 * 60_000)).toBe('2 时 5 分')
    expect(leftText(-5)).toBe('0 分')
  })
})

describe('fitBadges', () => {
  const mk = (n: number): StatusBadge[] => Array.from({ length: n }, (_, i) => ({ id: (['resource', 'update', 'release', 'overload', 'location', 'signing'] as const)[i] as StatusBadge['id'], tone: 'info', text: String(i) }))

  it('宽度未知或放得下：全部显示', () => {
    expect(fitBadges(mk(3), null)).toEqual({ visible: mk(3), overflow: [] })
    expect(fitBadges(mk(2), BADGE_WIDTH * 2 + 6).overflow).toEqual([])
  })

  it('放不下：留出「⋯ N」的位置，其余合并', () => {
    const width = BADGE_WIDTH * 2 + 6 + MORE_WIDTH + 6 // 两个徽标 + 「⋯」
    const r = fitBadges(mk(4), width)
    expect(r.visible).toHaveLength(2)
    expect(r.overflow).toHaveLength(2)
  })

  it('极窄：全部合并进「⋯ N」', () => {
    const r = fitBadges(mk(3), 40)
    expect(r.visible).toEqual([])
    expect(r.overflow).toHaveLength(3)
  })
})
