import { describe, expect, it } from 'vitest'
import { descendantsOf, killPlan, longRunning, parseEtime, parsePs, summarizeCommand, topCpu, type ProcInfo } from '../../src/main/procScan'

const p = (pid: number, ppid: number, command: string, extra: Partial<ProcInfo> = {}): ProcInfo => ({ pid, ppid, pgid: ppid, elapsedMs: 0, cpu: 0, command, ...extra })
const MIN = 60_000

describe('parseEtime / parsePs', () => {
  it('解析 etime 的各种格式', () => {
    expect(parseEtime('05:07')).toBe(307_000)
    expect(parseEtime('01:02:03')).toBe(3_723_000)
    expect(parseEtime('2-03:00:00')).toBe((2 * 24 + 3) * 3600_000)
    expect(parseEtime('abc')).toBeUndefined()
  })
  it('解析 ps 输出，坏行跳过，命令保留空格', () => {
    const out = ['  10   1  10  01:00  2.5 /usr/bin/node a.js --x', 'garbage', '  11  10  10  xx  1.0 bad etime', '  12  10  12  00:05  0.0 sleep 30'].join('\n')
    expect(parsePs(out)).toEqual([
      { pid: 10, ppid: 1, pgid: 10, elapsedMs: 60_000, cpu: 2.5, command: '/usr/bin/node a.js --x' },
      { pid: 12, ppid: 10, pgid: 12, elapsedMs: 5000, cpu: 0, command: 'sleep 30' }
    ])
  })
})

describe('descendantsOf', () => {
  it('取子孙（不含自己）；排除的进程连同子树一起跳过', () => {
    const procs = [p(1, 0, 'claude'), p(2, 1, 'sh -c yarn test'), p(3, 2, 'node vitest'), p(4, 1, 'node mcp-server x'), p(5, 4, 'node helper'), p(9, 0, 'other')]
    expect(descendantsOf(procs, 1, ['mcp-server']).map((x) => x.pid)).toEqual([2, 3])
    expect(descendantsOf(procs, 1, []).map((x) => x.pid).sort()).toEqual([2, 3, 4, 5])
  })
})

describe('summarizeCommand', () => {
  it('去路径、解释器取脚本名、忽略选项、超长截断', () => {
    expect(summarizeCommand('/usr/bin/yarn test:changed --watch')).toBe('yarn test:changed')
    expect(summarizeCommand('node /a/b/vitest.js run')).toBe('node vitest.js run')
    expect(summarizeCommand('x'.repeat(100), 10)).toHaveLength(10)
  })
})

describe('longRunning / topCpu', () => {
  it('只列运行超过阈值的子孙命令，最久的在前，并推算开始时间', () => {
    const procs = [p(1, 0, 'claude'), p(2, 1, 'yarn test', { elapsedMs: 20 * MIN, cpu: 50 }), p(3, 1, 'sleep 5', { elapsedMs: MIN }), p(4, 1, 'yarn lint', { elapsedMs: 30 * MIN })]
    const r = longRunning(procs, 1, 15 * MIN, [], 1_000_000_000)
    expect(r.map((x) => [x.pid, x.minutes])).toEqual([
      [4, 30],
      [2, 20]
    ])
    expect(r[1].startedAt).toBe(1_000_000_000 - 20 * MIN)
  })
  it('topCpu 按 CPU 降序取前 n，忽略 0', () => {
    const procs = [p(1, 0, 'a', { cpu: 5 }), p(2, 0, 'b', { cpu: 90 }), p(3, 0, 'c', { cpu: 0 }), p(4, 0, 'd', { cpu: 40 })]
    expect(topCpu(procs, 2).map((x) => x.pid)).toEqual([2, 4])
  })
})

describe('killPlan', () => {
  const session = p(1, 0, 'claude', { pgid: 100 })
  it('独立进程组：对整组发信号', () => {
    const procs = [session, p(2, 1, 'yarn test', { pgid: 200 })]
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'group', pgid: 200 })
  })
  it('与会话共用进程组：只终止进程树，不动会话', () => {
    const procs = [session, p(2, 1, 'sh', { pgid: 100 }), p(3, 2, 'node', { pgid: 100 })]
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'tree', pids: [2, 3] })
  })
  it('与 app 同组也只终止进程树', () => {
    const procs = [session, p(2, 1, 'sh', { pgid: 50 })]
    expect(killPlan(procs, 1, 2, 50)).toEqual({ kind: 'tree', pids: [2] })
  })
  it('不是会话子孙或进程已不存在：拒绝（即使在排除列表里也算子孙）', () => {
    const procs = [session, p(2, 1, 'node mcp-server', { pgid: 300 }), p(9, 0, 'other', { pgid: 900 })]
    expect(killPlan(procs, 1, 9, 50).kind).toBe('refuse')
    expect(killPlan(procs, 1, 77, 50).kind).toBe('refuse')
    expect(killPlan(procs, 1, 2, 50).kind).toBe('group')
  })
})
