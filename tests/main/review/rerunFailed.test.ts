import { expect, it } from 'vitest'
import type { CommandResult } from '../../../src/main/review/loggedCommands'
import { namesOf, rerunFailed } from '../../../src/main/review/rerunFailed'

const fail = (output: string): CommandResult => ({ ok: false, output })
const named = fail(' FAIL  tests/a.test.ts > 甲')

async function go(first: CommandResult, second: CommandResult): Promise<{ stable: string[]; flaky: string[]; ran: string[] }> {
  const ran: string[] = []
  const r = await rerunFailed({
    command: 'unit', first, retry: (files) => `unit ${files.join(' ')}`,
    exec: async (c) => {
      ran.push(c)
      return second
    }
  })
  return { stable: namesOf(r.stable), flaky: namesOf(r.flaky), ran }
}

it('第一次认不出是哪个测试、重跑才认出：是稳定失败，不是偶发', async () => {
  expect(await go(fail('启动失败'), named)).toEqual({ stable: ['tests/a.test.ts > 甲'], flaky: [], ran: ['unit'] })
})

it('认得出的只重跑那个文件；重跑通过算偶发，两次都认不出用命令代替', async () => {
  expect(await go(named, { ok: true, output: '' })).toEqual({ stable: [], flaky: ['tests/a.test.ts > 甲'], ran: ['unit tests/a.test.ts'] })
  expect(await go(fail('启动失败'), fail('启动失败'))).toEqual({ stable: ['命令失败：unit'], flaky: [], ran: ['unit'] })
})
