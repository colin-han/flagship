import { expect, it } from 'vitest'
import { editRules, RULES_HEADING, rulesIn } from '../../../src/main/verify/memoryRules'

const USER = '# 规律\n\n- 用户写的\n'

it('没有这一节就加在最后，再加接着排；用户写的内容原样保留', () => {
  const one = editRules(USER, ['甲'], [])
  expect(one.startsWith(USER.trimEnd())).toBe(true)
  expect(one).toContain(RULES_HEADING)
  const two = editRules(one, ['乙', '甲'], [])
  expect(rulesIn(two)).toEqual(['甲', '乙'])
  expect(editRules('', ['甲'], []).startsWith(RULES_HEADING)).toBe(true)
})

it('只去掉这一节里的；同样的话在别处的不动；全去掉后整节消失，回到原样', () => {
  const both = editRules(`${USER}- 甲\n`, ['甲'], [])
  expect(editRules(both, [], ['甲'])).toBe(`${USER}- 甲\n`)
  expect(editRules(USER, [], ['用户写的'])).toBe(USER)
})

it('用户在这一节里加的、后面的其他节都保留', () => {
  const mixed = `${editRules(USER, ['甲'], []).trimEnd()}\n- 用户加在这里的\n\n## 别的\n\n- 乙\n`
  const next = editRules(mixed, ['丙'], ['甲'])
  expect(rulesIn(next)).toEqual(['用户加在这里的', '丙'])
  expect(next.endsWith('## 别的\n\n- 乙\n')).toBe(true)
})
