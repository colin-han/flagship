import { describe, expect, it } from 'vitest'
import { MASCOT_COLS, MASCOT_POSES, MASCOT_ROWS, mascotCell } from '../../src/renderer/mascotLogic'
import { WELCOME_STEPS } from '../../src/renderer/onboardingLogic'

describe('海獭船长的雪碧图格子（TK-668）', () => {
  it('每个姿势取到雪碧图里约定的一格：上排 idle/lookout/wave/point，下排 think/celebrate/alert/sleep', () => {
    expect(MASCOT_COLS).toBe(4)
    expect(MASCOT_ROWS).toBe(2)
    expect(MASCOT_POSES.map((p) => [p, mascotCell(p)])).toEqual([
      ['idle', { col: 0, row: 0 }],
      ['lookout', { col: 1, row: 0 }],
      ['wave', { col: 2, row: 0 }],
      ['point', { col: 3, row: 0 }],
      ['think', { col: 0, row: 1 }],
      ['celebrate', { col: 1, row: 1 }],
      ['alert', { col: 2, row: 1 }],
      ['sleep', { col: 3, row: 1 }]
    ])
  })

  it('8 个姿势各占一格、不重复，都在雪碧图范围内', () => {
    const keys = MASCOT_POSES.map((p) => {
      const c = mascotCell(p)
      expect(c.col).toBeGreaterThanOrEqual(0)
      expect(c.col).toBeLessThan(MASCOT_COLS)
      expect(c.row).toBeGreaterThanOrEqual(0)
      expect(c.row).toBeLessThan(MASCOT_ROWS)
      return `${c.col},${c.row}`
    })
    expect(new Set(keys).size).toBe(MASCOT_POSES.length)
  })

  it('引导每一步都配了姿势，第一步挥手，最后一步庆祝', () => {
    for (const step of WELCOME_STEPS) expect(MASCOT_POSES).toContain(step.pose)
    expect(WELCOME_STEPS[0]?.pose).toBe('wave')
    expect(WELCOME_STEPS[WELCOME_STEPS.length - 1]?.pose).toBe('celebrate')
  })
})
