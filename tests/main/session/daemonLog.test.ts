import { describe, expect, it } from 'vitest'
import { findRetire, RETIRE_WINDOW_MS } from '../../../src/main/session/daemonLog'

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
