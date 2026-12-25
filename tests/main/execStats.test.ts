import { describe, expect, it } from 'vitest'
import { execLabel, execSnapshot, formatExecStats, recordExec, recordExecTime, resetExecStats, takeLogWindow, withExecScope } from '../../src/main/execStats'

describe('execStats', () => {
  it('execLabel：claude 取子命令，git 取子命令（跳过 -C <dir>）', () => {
    expect(execLabel('/u/.local/bin/claude', ['agents', '--json'])).toBe('claude:agents')
    expect(execLabel('claude', ['stop', 'x'])).toBe('claude:stop')
    expect(execLabel('claude', ['-p', 'ping'])).toBe('claude:probe')
    expect(execLabel('claude', ['--bg', '--name', 'n'])).toBe('claude:start')
    expect(execLabel('git', ['-C', '/r', 'rev-parse', 'HEAD'])).toBe('git:rev-parse')
    expect(execLabel('/usr/bin/ps', ['-ax'])).toBe('ps')
  })

  it('按来源计数、降序；界面统计可清零，日志窗口独立', () => {
    resetExecStats()
    takeLogWindow()
    recordExec('git:status')
    recordExec('claude:agents')
    recordExec('git:status')
    const s = execSnapshot()
    expect(s.total).toBe(3)
    expect(s.bySource[0]).toEqual({ source: 'git:status', count: 2 })
    expect(formatExecStats({ ...s, elapsedMs: 5 * 60_000 })).toBe('近 5 分钟共创建子进程 3 次：git:status×2、claude:agents×1')
    resetExecStats()
    expect(execSnapshot().total).toBe(0)
    expect(takeLogWindow().total).toBe(3) // 日志窗口不受界面清零影响
    expect(takeLogWindow().total).toBe(0)
  })
})

describe('execStats：功能来源与耗时 (TK-577)', () => {
  it('withExecScope 内的调用（含异步）带功能名；耗时累计进摘要', async () => {
    resetExecStats()
    await withExecScope('发布判定', async () => {
      await Promise.resolve()
      recordExec('git:rev-list')
      recordExecTime('git:rev-list', 1200)
      recordExecTime('git:rev-list', 300)
    })
    recordExec('ps')
    const s = execSnapshot()
    expect(s.bySource).toContainEqual({ source: '发布判定/git:rev-list', count: 1, ms: 1500 })
    expect(s.bySource).toContainEqual({ source: 'ps', count: 1 })
    expect(formatExecStats(s)).toContain('发布判定/git:rev-list×1(1.5s)')
  })

  it('execLabel 跳过 -c 配置项', () => {
    expect(execLabel('git', ['-c', 'core.quotePath=false', 'diff'])).toBe('git:diff')
  })
})
