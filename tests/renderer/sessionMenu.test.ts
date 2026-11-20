import { describe, expect, it } from 'vitest'
import type { SessionStatus } from '@shared/types'
import { clampMenuPosition, freshRestartConfirm, isRunning, sessionMenuItems } from '../../src/renderer/sessionMenu'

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
    expect(items.map((i) => i.action)).toEqual(['restart', 'restart-fresh', 'memory', 'config', 'stop'])
    expect(items.at(-1)).toMatchObject({ action: 'stop', danger: true, separator: true })
    expect(items.filter((i) => i.danger)).toHaveLength(1)
  })

  it('未运行：启动、重启、Memory，没有危险项', () => {
    for (const s of ['offline', 'failed'] as const) {
      const items = sessionMenuItems(at(s))
      expect(items.map((i) => i.action)).toEqual(['start', 'restart', 'restart-fresh', 'memory', 'config'])
      expect(items.some((i) => i.danger || i.separator)).toBe(false)
    }
  })

  it('原有的启动 / 停止 / 重启 / Memory 都能通过菜单完成', () => {
    const all = new Set([...sessionMenuItems(at('idle')), ...sessionMenuItems(at('offline'))].map((i) => i.action))
    expect([...all].sort()).toEqual(['config', 'memory', 'restart', 'restart-fresh', 'start', 'stop'])
  })
})

describe('配置入口', () => {
  it('运行中与未运行的会话菜单都含"配置"，且在停止之前', () => {
    for (const st of ['idle', 'offline'] as const) {
      const actions = sessionMenuItems(at(st)).map((i) => i.action)
      expect(actions).toContain('config')
      expect(sessionMenuItems(at(st)).find((i) => i.action === 'config')?.label).toBe('详情 / 配置…') // TK-141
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

describe('以新会话重启（TK-129）', () => {
  it('所有会话的菜单都有，紧跟在"重启"之后，不是危险项', () => {
    for (const st of ['idle', 'busy', 'offline', 'failed', 'dormant'] as const) {
      const items = sessionMenuItems(at(st))
      const i = items.findIndex((x) => x.action === 'restart')
      expect(items[i + 1]).toMatchObject({ action: 'restart-fresh', label: '以新会话重启…' })
      expect(items[i + 1].danger).toBeUndefined()
    }
  })

  it('确认文案：说明丢弃对话历史与恢复流程；名下有进行中的任务时列出任务号（不含 review / merged / 别人的）', () => {
    const none = freshRestartConfirm('p-worker-1', [])
    expect(none).toContain('丢弃该会话的对话历史')
    expect(none).toContain('task_list / task_get')
    expect(none).not.toContain('进行中的任务：')
    const tasks = [
      { id: 'TK-1', status: 'in_progress', assignee: 'p-worker-1' },
      { id: 'TK-2', status: 'rejected', assignee: 'p-worker-1' },
      { id: 'TK-3', status: 'review', assignee: 'p-worker-1' },
      { id: 'TK-4', status: 'merged', assignee: 'p-worker-1' },
      { id: 'TK-5', status: 'in_progress', assignee: 'p-worker-2' }
    ] as const
    expect(freshRestartConfirm('p-worker-1', tasks)).toContain('名下进行中的任务：TK-1、TK-2')
  })
})

describe('worker 的临时禁用 / 启用菜单项（TK-215）', () => {
  it('worker：配置之后多一项"临时禁用…"；已禁用则显示"启用"；非 worker 没有', () => {
    const base = sessionMenuItems({ status: 'idle' }).map((i) => i.action)
    expect(base).not.toContain('disable')
    const w = sessionMenuItems({ status: 'idle' }, { disabled: false }).map((i) => i.action)
    expect(w.indexOf('disable')).toBe(w.indexOf('config') + 1)
    const d = sessionMenuItems({ status: 'offline' }, { disabled: true }).map((i) => i.action)
    expect(d).toContain('enable')
    expect(d).not.toContain('disable')
  })
})
