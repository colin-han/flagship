import type { CommandResult } from './loggedCommands'
import { failedTestNames, filesOfTests } from './testFailures'

/** 命令失败后在同一提交上重跑一次，分出稳定失败和偶发。全量测试和合并前验证共用。 */

export interface TestFailure {
  command: string
  output: string
  names: string[]
}

/** 认不出是哪个测试失败时，用命令代替测试名。 */
const commandFailure = (command: string): string => `命令失败：${command}`

export const namesOf = (list: readonly TestFailure[]): string[] => [...new Set(list.flatMap((f) => f.names))]

export async function rerunFailed(o: {
  command: string
  /** 第一次的结果，没通过的 */
  first: CommandResult
  /** 只重跑这些测试文件的命令；没有 = 重跑整条命令 */
  retry: ((files: readonly string[]) => string) | undefined
  exec: (command: string) => Promise<CommandResult>
}): Promise<{ stable: TestFailure[]; flaky: TestFailure[]; /** 有一次超时：后面没跑到的测试没有结果 */ timedOut: boolean; /** 仍然失败，且第一次认不出是哪个测试（如装依赖、构建） */ notTest: boolean }> {
  const { command, first } = o
  const out: { stable: TestFailure[]; flaky: TestFailure[] } = { stable: [], flaky: [] }
  const names = failedTestNames(first.output)
  // 超时的后面还有没跑到的，认出几个也不够
  const known = names.length > 0 && !first.timedOut
  const failed = known ? names : [commandFailure(command)]
  const second = await o.exec(known && o.retry ? o.retry(filesOfTests(names)) : command)
  const again = second.ok || second.timedOut ? [] : failedTestNames(second.output)
  const add = (list: TestFailure[], x: string[], output: string): void => {
    if (x.length > 0) list.push({ command, output, names: x })
  }
  if (second.ok) add(out.flaky, failed, first.output)
  // 第二次认不出是哪个：第一次的都算；第一次认不出：以第二次的为准
  else if (again.length === 0) add(out.stable, failed, second.output)
  else if (!known) add(out.stable, again, second.output)
  else {
    add(out.stable, failed.filter((x) => again.includes(x)), second.output)
    add(out.flaky, [...new Set([...failed.filter((x) => !again.includes(x)), ...again.filter((x) => !failed.includes(x))])], first.output)
  }
  return { ...out, timedOut: first.timedOut === true || second.timedOut === true, notTest: !known && !second.ok }
}
