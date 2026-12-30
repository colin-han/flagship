import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readPage, readUnread, readUpdate } from '../../src/main/controller/timelineReader'
import { TimelineDb } from '../../src/main/store/timeline/timelineDb'
import { isRoutineSessionEvent } from '../../src/shared/routineEvent'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'
import { criteriaOf, EMPTY_FILTER, isFilterActive } from '../../src/renderer/timelineView'

type Sample = [EventKind, string, boolean?]

/** 旧记录（没有 routine 字段）与带字段的新记录 */
const ROUTINE: Sample[] = [
  ['session_started', '会话 p-worker-1 已启动（恢复）'],
  ['session_status', '会话 p-worker-1 状态：idle → busy'],
  ['session_status', '会话 p-worker-1 状态：offline → idle'],
  ['session_status', '会话 p-worker-1 状态：busy → dormant'],
  ['session_status', '会话 p-worker-1 状态：unknown → starting'],
  ['session_status', '会话 p-worker-1 休眠：项目空闲自动休眠（检查于 2026-01-01T00:00:00Z）'],
  ['session_status', '会话 p-worker-1 有工作要处理，自动唤醒（休眠 → 恢复）'],
  ['session_status', '会话 p-worker-1 因内存不足被守护进程回收（low memory），有活时自动唤醒'],
  ['session_status', '项目空闲 60 分钟，已休眠 3 个会话，有新消息时自动唤醒'],
  ['session_status', '用户开始输入，预唤醒 architect'],
  ['session_status', '已自动压缩 p-worker-1 的上下文（200,000 → 30,000 tokens，上限 150,000）'],
  ['session_status', '以后改了措辞的例行事件', true]
]
const NOTABLE: Sample[] = [
  ['session_status', '会话 p-worker-1 状态：busy → offline'],
  ['session_status', '会话 p-worker-1 状态：starting → failed'],
  ['session_status', '会话 p-worker-1 状态：busy → waiting'],
  ['session_status', '会话 p-worker-1 已停止（offline）'],
  ['session_status', '会话 p-worker-1 已暂停：网络变化'],
  ['session_status', '认不出的旧文案'],
  ['session_status', '会话 p-worker-1 状态：idle → busy', false],
  ['error', '会话 p-worker-1 启动失败：账号额度已用完'],
  ['login', '登录失效，需要重新登录'],
  ['session_env_mismatch', '环境自检不一致'],
  ['session_restart', '以新会话重启 p-worker-1']
]

const event = ([kind, text, routine]: Sample, seq = 1): FlagshipEvent => ({ seq, ts: '2026-01-01T00:00:00Z', actor: 'flagship', kind, text, ...(routine === undefined ? {} : { routine }) })

describe('例行会话状态变化（TK-635）', () => {
  let dir: string
  let db: TimelineDb
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'routine-'))
    TimelineDb.create(join(dir, 'timeline.db')).close()
    db = TimelineDb.open(join(dir, 'timeline.db'))
  })
  afterEach(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true })
  })

  const write = (samples: Sample[]): void => {
    for (const [kind, text, routine] of samples) db.commit([{ event: { actor: 'flagship', kind, text, ...(routine === undefined ? {} : { routine }) } }])
  }
  const texts = (r: { entries: FlagshipEvent[] }): string[] => r.entries.map((e) => e.text)

  it('识别：有结构化字段以字段为准，没有按文案，认不出的照常显示', () => {
    expect(ROUTINE.filter((s) => !isRoutineSessionEvent(event(s)))).toEqual([])
    expect(NOTABLE.filter((s) => isRoutineSessionEvent(event(s)))).toEqual([])
  })

  it('主时间线默认不读例行事件，打开过滤后读出；数据库与代码的判断一致', () => {
    write([...ROUTINE, ...NOTABLE])
    expect(texts(readPage(db, { limit: 100 }))).toEqual(NOTABLE.map((s) => s[1]))
    expect(readPage(db, { limit: 100, where: { routine: true } }).entries).toHaveLength(ROUTINE.length + NOTABLE.length)
    expect(readUpdate(db, {}, 0, []).entries).toHaveLength(NOTABLE.length)
    expect(readUnread(db.events(), 0).count).toBe(NOTABLE.length)
  })

  it('状态变化很多时，首屏和向上翻页仍能取满', () => {
    for (let i = 0; i < 6; i++) write([['notice', `进展 ${i}`], ...ROUTINE])
    const first = readPage(db, { limit: 3 })
    expect(texts(first)).toEqual(['进展 3', '进展 4', '进展 5'])
    expect(first.more).toBe(true)
    const older = readPage(db, { limit: 3, before: first.cursor })
    expect(texts(older)).toEqual(['进展 0', '进展 1', '进展 2'])
    expect(older.more).toBe(false)
  })

  it('过滤条件：勾选「忙闲与休眠」或选「会话状态」类型时包括例行事件', () => {
    expect(criteriaOf(EMPTY_FILTER).routine).toBeUndefined()
    expect(isFilterActive({ ...EMPTY_FILTER, routine: true })).toBe(true)
    expect(criteriaOf({ ...EMPTY_FILTER, routine: true })).toEqual({ routine: true })
    expect(criteriaOf({ ...EMPTY_FILTER, categories: new Set(['session']) }).routine).toBe(true)
    expect(criteriaOf({ ...EMPTY_FILTER, categories: new Set(['task']) }).routine).toBeUndefined()
  })
})
