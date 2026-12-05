import { describe, expect, it } from 'vitest'
import { findCrash, findRetire, RETIRE_WINDOW_MS } from '../../../src/main/session/daemonLog'

const NOW = Date.parse('2026-11-19T02:01:30.000Z')
const LOG = [
  '[2026-11-19T01:59:00.000Z] [bg] bg spare spawned host pid=1',
  '[2026-11-19T02:01:00.483Z] [bg] bg retire 311d6daa: idle-prompt, idle 8m [low memory]',
  '[2026-11-19T02:01:00.553Z] [bg] bg retire 27a607b1: settled, idle 19m',
  '[2026-11-19T02:01:01.940Z] [bg] bg settled 311d6daa (done)'
].join('\n')

describe('findRetire（TK-165）：从 daemon.log 找会话被回收的记录', () => {
  it('按 id 前缀匹配，识别 [low memory]', () => {
    expect(findRetire(LOG, ['311d6daa-aaaa-bbbb'], NOW)).toEqual({ reason: 'idle-prompt, idle 8m [low memory]', lowMemory: true })
    expect(findRetire(LOG, ['x', '27a607b1-1234'], NOW)).toEqual({ reason: 'settled, idle 19m', lowMemory: false })
  })
  it('没有该会话的行、没有已知 id → undefined', () => {
    expect(findRetire(LOG, ['deadbeef-0000'], NOW)).toBeUndefined()
    expect(findRetire(LOG, ['', ''], NOW)).toBeUndefined()
    expect(findRetire('', ['311d6daa'], NOW)).toBeUndefined()
  })
  it('只认时间窗内的行：很早以前的不算，比现在晚得多的也不算', () => {
    expect(findRetire(LOG, ['311d6daa'], NOW + RETIRE_WINDOW_MS + 60_000)).toBeUndefined()
    expect(findRetire(LOG, ['311d6daa'], Date.parse('2026-11-19T01:50:00.000Z'))).toBeUndefined()
  })
  it('同一会话有多条时取最近的一条', () => {
    const log = `[2026-11-19T02:00:00.000Z] [bg] bg retire 311d6daa: old\n[2026-11-19T02:01:00.000Z] [bg] bg retire 311d6daa: new [low memory]`
    expect(findRetire(log, ['311d6daa'], NOW)?.reason).toBe('new [low memory]')
  })
})

describe('findCrash：从 daemon.log 取回后台会话启动即崩溃的真实原因', () => {
  const crashLog = [
    '[2026-11-19T02:01:00.000Z] [bg] bg spare spawned host pid=1',
    '[2026-11-19T02:01:10.000Z] [bg] bg settled aaaa1111 (crashed): exit 1 before init — No conversation found with session ID: 0bad0bad-0000-0000-0000-000000000000 \\u000f\u000f',
    '[2026-11-19T02:01:20.000Z] [bg] bg settled bbbb2222 (crashed): source session 0bad0bad-0000-0000-0000-000000000000 not found',
    '[2026-11-19T02:01:25.000Z] [bg] bg settled cccc3333 (crashed): exit 1 before init — proxy refused',
    '[2026-11-19T02:01:26.000Z] [bg] bg settled dddd4444 (killed)'
  ].join('\n')

  it('按 id 前缀匹配，去掉控制字符与转义，识别“恢复的会话不存在”', () => {
    expect(findCrash(crashLog, ['aaaa1111-x'], NOW)).toEqual({
      reason: 'exit 1 before init — No conversation found with session ID: 0bad0bad-0000-0000-0000-000000000000',
      staleResume: true
    })
    expect(findCrash(crashLog, ['bbbb2222'], NOW)?.staleResume).toBe(true)
  })
  it('其他崩溃原因不算 staleResume；非 crashed 的 settled、未知 id、空日志 → undefined', () => {
    expect(findCrash(crashLog, ['cccc3333'], NOW)).toEqual({ reason: 'exit 1 before init — proxy refused', staleResume: false })
    expect(findCrash(crashLog, ['dddd4444'], NOW)).toBeUndefined()
    expect(findCrash(crashLog, ['ffff0000'], NOW)).toBeUndefined()
    expect(findCrash('', ['aaaa1111'], NOW)).toBeUndefined()
    expect(findCrash(crashLog, ['', ''], NOW)).toBeUndefined()
  })
  it('只认时间窗内的行', () => {
    expect(findCrash(crashLog, ['aaaa1111'], NOW + RETIRE_WINDOW_MS + 60_000)).toBeUndefined()
  })
})
