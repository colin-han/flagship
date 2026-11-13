import { describe, expect, it } from 'vitest'
import { parseMentions } from '../../src/shared/mentions'

const names = { architect: 'p-architect', 'worker-1': 'p-worker-1', 'worker-2': 'p-worker-2' }

describe('parseMentions', () => {
  it('解析行首与空白后的 @，按出现顺序返回会话名', () => {
    expect(parseMentions('@worker-2 调一下按钮颜色，再让 @architect 看看', names)).toEqual(['p-worker-2', 'p-architect'])
  })
  it('不存在的角色忽略，重复去重', () => {
    expect(parseMentions('@nobody @worker-1 @worker-1 hi', names)).toEqual(['p-worker-1'])
  })
  it('邮箱样式不算指名', () => {
    expect(parseMentions('发给 a@architect.com', names)).toEqual([])
  })
  it('角色名后的标点不影响；原型属性名不会误中', () => {
    expect(parseMentions('@worker-1, 你好 @constructor @toString', names)).toEqual(['p-worker-1'])
  })
  it('没有 @ 时为空', () => {
    expect(parseMentions('普通消息', names)).toEqual([])
  })
})
