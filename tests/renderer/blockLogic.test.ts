import { describe, expect, it } from 'vitest'
import { canBlock, parseDiscussionIds } from '../../src/renderer/blockLogic'

describe('blockLogic（TK-159）', () => {
  it('todo / in_progress / rejected 可以先等着，其余不行', () => {
    expect(['todo', 'in_progress', 'rejected'].every((status) => canBlock({ status: status as 'todo' }))).toBe(true)
    expect(['blocked', 'review', 'merged', 'done', 'cancelled', 'released'].some((status) => canBlock({ status: status as 'todo' }))).toBe(false)
  })
  it('讨论号：逗号 / 空格 / 顿号分隔，大小写不敏感，去重，忽略非法项', () => {
    expect(parseDiscussionIds('D-1, d-2、D-1 foo  D-x D-10')).toEqual(['D-1', 'D-2', 'D-10'])
    expect(parseDiscussionIds('')).toEqual([])
  })
})
