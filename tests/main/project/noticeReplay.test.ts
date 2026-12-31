import { describe, expect, it } from 'vitest'
import { replayDecision, taskIdOfNoticeKey } from '../../../src/main/project/noticeReplay'

/** 重启后补送 notice 的判断（TK-735）。纯函数，不启动进程。任务号与会话名都是占位的。 */

const owned = { status: 'in_progress' as const, assignee: 'demo-worker-1' }
/** 默认是 notice；kind 传 undefined 表示旧条目（没有类别） */
const entry = (key: string, kind: 'notice' | 'passive' | undefined = 'notice') => ({ session: 'demo-worker-1', key, ...(kind === undefined ? {} : { kind }) })

describe('taskIdOfNoticeKey', () => {
  it('只认与任务有关的 notice 前缀，取出任务号', () => {
    expect(taskIdOfNoticeKey('mutex-granted:TK-7:r1')).toBe('TK-7')
    expect(taskIdOfNoticeKey('mutex-forced:TK-12:1700')).toBe('TK-12')
    expect(taskIdOfNoticeKey('joint:TK-3:r2')).toBe('TK-3')
    expect(taskIdOfNoticeKey('merge-result:TK-7:4')).toBe('TK-7') // 合并结果按任务当前状态决定唤醒
    expect(taskIdOfNoticeKey('mutex-granted:not-a-task:x')).toBeUndefined()
  })
})

describe('replayDecision（TK-735）', () => {
  it('过时的：任务已不存在、已收尾、或已不再归该会话 → 丢弃', () => {
    expect(replayDecision(entry('mutex-granted:TK-7:r1'), undefined, true)).toEqual({ keep: false, reason: '任务已不存在' })
    expect(replayDecision(entry('mutex-granted:TK-7:r1'), { ...owned, status: 'merged' }, true)).toEqual({ keep: false, reason: '任务已收尾（merged）' })
    expect(replayDecision(entry('mutex-forced:TK-7:r1'), { status: 'todo', assignee: 'demo-worker-2' }, true)).toEqual({ keep: false, reason: '任务已不再归该会话' })
  })

  it('仍然成立：任务还归该会话（或刚被挂起、仍记着它是上一位负责人），项目已启动 → 保留并唤醒', () => {
    expect(replayDecision(entry('mutex-granted:TK-7:r1'), owned, true)).toEqual({ keep: true, wake: true })
    expect(replayDecision(entry('mutex-suspended:TK-7:1'), { status: 'blocked', lastAssignee: 'demo-worker-1' }, true)).toEqual({ keep: true, wake: true })
  })

  it('项目没有启动：保留，但不唤醒', () => {
    expect(replayDecision(entry('mutex-granted:TK-7:r1'), owned, false)).toEqual({ keep: true, wake: false })
  })

  it('合并结果被打回：仍保留，项目已启动时唤醒（TK-736）', () => {
    expect(replayDecision(entry('merge-result:TK-7:4'), { status: 'rejected', assignee: 'demo-worker-2' }, true)).toEqual({ keep: true, wake: true })
    expect(replayDecision(entry('merge-result:TK-7:4'), { ...owned, status: 'in_progress' }, true)).toEqual({ keep: true, wake: true })
  })

  it('合并结果已收尾（如合并成功）：仍送达，但不唤醒（TK-736）', () => {
    expect(replayDecision(entry('merge-result:TK-7:4'), { status: 'merged', assignee: 'demo-worker-1' }, true)).toEqual({ keep: true, wake: false })
    expect(replayDecision(entry('merge-result:TK-7:4'), { status: 'done', assignee: 'demo-worker-1' }, true)).toEqual({ keep: true, wake: false })
  })

  it('合并结果：任务已不归该会话（未被打回）不唤醒，任务不存在也只送达；项目没启动不唤醒', () => {
    expect(replayDecision(entry('merge-result:TK-7:4'), { status: 'in_progress', assignee: 'demo-worker-2' }, true)).toEqual({ keep: true, wake: false })
    expect(replayDecision(entry('merge-result:TK-7:4'), undefined, true)).toEqual({ keep: true, wake: false })
    expect(replayDecision(entry('merge-result:TK-7:4'), owned, false)).toEqual({ keep: true, wake: false })
  })

  it('其它 notice 的唤醒规则不变：资源相关的（未收尾且归该会话）唤醒', () => {
    expect(replayDecision(entry('mutex-granted:TK-7:r1'), owned, true)).toEqual({ keep: true, wake: true })
  })

  it('其它 notice（不需要会话处理）：保留但不唤醒', () => {
    expect(replayDecision(entry('discussion-closed:D-3'), undefined, true)).toEqual({ keep: true, wake: false })
  })

  it('旧条目没有类别：按原来的方式处理，不核对、不唤醒', () => {
    expect(replayDecision({ session: 'demo-worker-1', key: 'mutex-granted:TK-7:r1' }, undefined, true)).toEqual({ keep: true, wake: false })
  })

  it('passive 类别的条目保持不变：不核对、不唤醒', () => {
    expect(replayDecision(entry('mutex-granted:TK-7:r1', 'passive'), undefined, true)).toEqual({ keep: true, wake: false })
  })
})
