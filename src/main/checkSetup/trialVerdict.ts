import { environmentSign } from '../fullTest/findCause'
import type { CommandResult } from '../review/loggedCommands'
import { failedTestNames, stripAnsi } from '../review/testFailures'

/** 试跑一条命令的结论：能跑；能跑但有测试没通过；跑不起来（分不清的也算） */
export type Verdict = { kind: 'ok' } | { kind: 'tests'; tests: string[] } | { kind: 'broken'; reason: string }

/** 常见测试工具逐个列出失败用例的写法（failedTestNames 认得的之外） */
const FAILED_LINES: readonly RegExp[] = [/^FAILED (\S+::.+?)(?: - .*)?$/, /^--- FAIL: (\S+)/, /^test (\S+) \.\.\. FAILED$/, /^not ok \d+ -? ?(.+)$/]

function failedTests(output: string): string[] {
  const names = failedTestNames(output)
  if (names.length > 0) return names
  const out = new Set<string>()
  for (const raw of stripAnsi(output).split('\n')) for (const re of FAILED_LINES) {
    const hit = re.exec(raw.trim())
    if (hit) out.add(hit[1])
  }
  return [...out]
}

export function trialVerdict(command: string, r: CommandResult): Verdict {
  if (r.ok) return { kind: 'ok' }
  if (r.timedOut) return { kind: 'broken', reason: `${command} 超过时长上限，已停止` }
  const sign = environmentSign(r.output)
  if (sign !== undefined) return { kind: 'broken', reason: `${command} 没有跑起来：${sign}` }
  const tests = failedTests(r.output)
  return tests.length > 0 ? { kind: 'tests', tests } : { kind: 'broken', reason: `${command} 失败，看不出是哪个测试没通过` }
}
