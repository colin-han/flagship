import { expect, it } from 'vitest'
import { trialVerdict } from '../../../src/main/checkSetup/trialVerdict'

it('通过', () => expect(trialVerdict('x', { ok: true, output: '' })).toEqual({ kind: 'ok' }))

it.each([
  [' FAIL  tests/a.test.ts > 甲', 'tests/a.test.ts'],
  ['FAILED tests/test_a.py::test_x - AssertionError', 'tests/test_a.py::test_x'],
  ['--- FAIL: TestX (0.00s)', 'TestX'],
  ['test mod::works ... FAILED', 'mod::works'],
  ['not ok 3 - 能登录', '能登录']
])('能跑但有测试没通过：%s', (output, name) => {
  const v = trialVerdict('x', { ok: false, output })
  expect(v).toMatchObject({ kind: 'tests', tests: [expect.stringContaining(name)] })
})

it.each([
  ['命令不存在', { ok: false, output: 'sh: foo: command not found' }],
  ['缺依赖', { ok: false, output: "Error: Cannot find module 'left-pad'" }],
  ['lint 报错', { ok: false, output: '12 problems (12 errors)' }],
  ['超时', { ok: false, output: ' FAIL  tests/a.test.ts > 甲', timedOut: true as const }]
])('分不清或没跑起来，按跑不起来处理：%s', (_n, r) => expect(trialVerdict('x', r).kind).toBe('broken'))
