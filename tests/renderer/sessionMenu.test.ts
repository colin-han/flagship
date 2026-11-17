import { describe, expect, it } from 'vitest'
import type { SessionStatus } from '@shared/types'
import { clampMenuPosition, isRunning, sessionMenuItems } from '../../src/renderer/sessionMenu'

const at = (status: SessionStatus): { status: SessionStatus } => ({ status })

describe('isRunning', () => {
  it('offline / failed 不算运行，其余算', () => {
    for (const s of ['busy', 'idle', 'waiting', 'starting'] as const) expect(isRunning(at(s))).toBe(true)
    for (const s of ['offline', 'failed', 'dormant'] as const) expect(isRunning(at(s))).toBe(false) // 休眠：有活时自动唤醒，菜单只提供启动
  })
})

describe('sessionMenuItems', () => {
  it('运行中：重启、Memory，停止放最后并带分隔线、标为危险', () => {
    const items = sessionMenuItems(at('idle'))
    expect(items.map((i) => i.action)).toEqual(['restart', 'memory', 'config', 'stop'])
    expect(items.at(-1)).toMatchObject({ action: 'stop', danger: true, separator: true })
    expect(items.filter((i) => i.danger)).toHaveLength(1)
  })

  it('未运行：启动、重启、Memory，没有危险项', () => {
    for (const s of ['offline', 'failed'] as const) {
      const items = sessionMenuItems(at(s))
      expect(items.map((i) => i.action)).toEqual(['start', 'restart', 'memory', 'config'])
      expect(items.some((i) => i.danger || i.separator)).toBe(false)
    }
  })

  it('原有的启动 / 停止 / 重启 / Memory 都能通过菜单完成', () => {
    const all = new Set([...sessionMenuItems(at('idle')), ...sessionMenuItems(at('offline'))].map((i) => i.action))
    expect([...all].sort()).toEqual(['config', 'memory', 'restart', 'start', 'stop'])
  })
})

describe('配置入口', () => {
  it('运行中与未运行的会话菜单都含"配置"，且在停止之前', () => {
    for (const st of ['idle', 'offline'] as const) {
      const actions = sessionMenuItems(at(st)).map((i) => i.action)
      expect(actions).toContain('config')
      if (actions.includes('stop')) expect(actions.indexOf('config')).toBeLessThan(actions.indexOf('stop'))
    }
  })
})

describe('clampMenuPosition', () => {
  const size = { width: 150, height: 100 }
  const vp = { width: 800, height: 600 }
  it('视口内原样；超出右 / 下边界时收回；不小于边距', () => {
    expect(clampMenuPosition({ x: 100, y: 100 }, size, vp)).toEqual({ x: 100, y: 100 })
    expect(clampMenuPosition({ x: 790, y: 590 }, size, vp)).toEqual({ x: 642, y: 492 })
    expect(clampMenuPosition({ x: -5, y: 0 }, size, vp)).toEqual({ x: 8, y: 8 })
  })
})
