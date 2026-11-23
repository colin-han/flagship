import { describe, expect, it } from 'vitest'
import type { SessionStatus } from '@shared/types'
import { clampMenuPosition, freshRestartConfirm, isRunning, schedulerMenuItems, sessionMenuItems, monitorMenuItems } from '../../src/renderer/sessionMenu'

const at = (status: SessionStatus): { status: SessionStatus } => ({ status })

describe('isRunning', () => {
  it('offline / failed 不算运行，其余算', () => {
    for (const s of ['busy', 'idle', 'waiting', 'starting'] as const) expect(isRunning(at(s))).toBe(true)
    for (const s of ['offline', 'failed', 'dormant'] as const) expect(isRunning(at(s))).toBe(false) // 休眠：有活时自动唤醒，菜单只提供启动
  })
})

describe('sessionMenuItems（TK-282，D-52：打开 / 运行 / 危险 三组）', () => {
  it('打开组在最前：打开会话、设置…（唯一配置入口，取代"详情 / 配置…"）', () => {
    for (const st of ['idle', 'offline'] as const) {
      const items = sessionMenuItems(at(st))
      expect(items[0]).toMatchObject({ action: 'open', label: '打开会话' })
      expect(items[1]).toMatchObject({ action: 'config', label: '设置…' })
      expect(items.some((i) => i.label === '详情 / 配置…' || i.label === '详情')).toBe(false)
    }
  })

  it('运行中：重启、以新会话重启…在运行组，停止在分隔线后且标为危险', () => {
    const items = sessionMenuItems(at('idle'))
    expect(items.map((i) => i.action)).toEqual(['open', 'config', 'restart', 'restart-fresh', 'stop'])
    expect(items.at(-1)).toMatchObject({ action: 'stop', danger: true, separator: true })
    expect(items.filter((i) => i.danger)).toHaveLength(1)
  })

  it('未运行：启动、重启、以新会话重启…，没有停止', () => {
    for (const s of ['offline', 'failed', 'dormant'] as const) {
      const items = sessionMenuItems(at(s))
      expect(items.map((i) => i.action)).toEqual(['open', 'config', 'start', 'restart', 'restart-fresh'])
      expect(items.some((i) => i.danger || i.separator)).toBe(false)
    }
  })

  it('原有的启动 / 停止 / 重启 / 设置都能通过菜单完成', () => {
    const all = new Set([...sessionMenuItems(at('idle')), ...sessionMenuItems(at('offline'))].map((i) => i.action))
    expect([...all].sort()).toEqual(['config', 'open', 'restart', 'restart-fresh', 'start', 'stop'])
  })

  it('可删除的 worker：危险组在停止之后多一项"删除…"；不可删除的没有', () => {
    const worker = sessionMenuItems(at('idle'), { disabled: false, removable: true })
    expect(worker.map((i) => i.action)).toEqual(['open', 'config', 'restart', 'restart-fresh', 'disable', 'stop', 'delete'])
    expect(worker.at(-1)).toMatchObject({ action: 'delete', danger: true })
    expect(worker.at(-1)?.separator).toBeUndefined() // 分隔线只在危险组第一项前
    const infra = sessionMenuItems(at('idle'), { disabled: false, removable: false })
    expect(infra.some((i) => i.action === 'delete')).toBe(false)
    // 未运行的 worker：没有停止，删除仍带分隔线
    const offline = sessionMenuItems(at('offline'), { disabled: false, removable: true })
    expect(offline.map((i) => i.action)).toEqual(['open', 'config', 'start', 'restart', 'restart-fresh', 'disable', 'delete'])
    expect(offline.find((i) => i.action === 'delete')?.separator).toBe(true)
  })
})

describe('worker 的临时禁用 / 启用菜单项（TK-215）', () => {
  it('worker：运行组多一项"临时禁用…"；已禁用则显示"启用"；非 worker 没有', () => {
    const base = sessionMenuItems({ status: 'idle' }).map((i) => i.action)
    expect(base).not.toContain('disable')
    const w = sessionMenuItems({ status: 'idle' }, { disabled: false }).map((i) => i.action)
    expect(w).toContain('disable')
    const d = sessionMenuItems({ status: 'offline' }, { disabled: true }).map((i) => i.action)
    expect(d).toContain('enable')
    expect(d).not.toContain('disable')
  })
})

describe('monitorMenuItems（TK-282，D-52）', () => {
  it('运行中的 Monitor：打开会话 / 设置… / 停用 / 重启脚本 /（分隔线）归档…', () => {
    const items = monitorMenuItems({ approved: true, enabled: true })
    expect(items.map((i) => i.action)).toEqual(['open', 'config', 'disable', 'restart-script', 'archive'])
    expect(items.find((i) => i.action === 'archive')).toMatchObject({ danger: true, separator: true })
  })

  it('已停用：显示"启用"，没有"重启脚本"', () => {
    const items = monitorMenuItems({ approved: true, enabled: false })
    expect(items.map((i) => i.action)).toEqual(['open', 'config', 'enable', 'archive'])
  })

  it('待批准：运行组只有"批准…"（跳到设置里通读脚本后批准），归档仍在危险组', () => {
    const items = monitorMenuItems({ approved: false, enabled: false })
    expect(items.map((i) => i.action)).toEqual(['open', 'config', 'approve', 'archive'])
    expect(items.find((i) => i.action === 'approve')?.label).toBe('批准…')
  })

  it('已归档：只剩打开组，没有运行 / 危险项', () => {
    expect(monitorMenuItems({ approved: true, enabled: false, archived: true }).map((i) => i.action)).toEqual(['open', 'config'])
  })
})

describe('schedulerMenuItems（TK-282，D-52：scheduler 新增菜单）', () => {
  it('启用的计划任务：设置… / 立即运行 / 停用 /（分隔线）归档…', () => {
    const items = schedulerMenuItems({ enabled: true })
    expect(items.map((i) => i.action)).toEqual(['config', 'run-now', 'disable', 'archive'])
    expect(items.find((i) => i.action === 'archive')).toMatchObject({ danger: true, separator: true })
  })

  it('已停用：显示"启用"', () => {
    expect(schedulerMenuItems({ enabled: false }).map((i) => i.action)).toEqual(['config', 'run-now', 'enable', 'archive'])
  })

  it('已归档：只剩设置…', () => {
    expect(schedulerMenuItems({ enabled: false, archived: true }).map((i) => i.action)).toEqual(['config'])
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
