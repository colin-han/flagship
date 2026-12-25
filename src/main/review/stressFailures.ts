/* eslint-disable no-control-regex */
/** 去掉终端颜色等控制序列。 */
export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n')
/* eslint-enable no-control-regex */

/**
 * 从命令输出里认出失败的用例名（压力段据此区分「新失败」和「已知失败」）：
 * - Playwright：失败明细与结尾清单里的 `[项目] › 文件:行:列 › 标题`，去掉行列号（改动后会变）；
 * - Vitest / Jest：`FAIL  文件 > 用例`。
 * 认不出返回空，由调用方用命令名代替。
 */
export function failedTestNames(output: string): string[] {
  const out = new Set<string>()
  // Playwright 的结尾清单按「n failed / n flaky / n passed」分段，flaky 的不算失败
  let section: 'failed' | 'other' | undefined
  for (const raw of stripAnsi(output).split('\n')) {
    const line = raw.trim()
    const head = /^\d+ (failed|flaky|passed|skipped|did not run|interrupted)\b/.exec(line)
    if (head) section = head[1] === 'failed' ? 'failed' : 'other'
    const pw = /^(?:\d+\) )?(\[[^\]]+\] › )?(\S+\.[cm]?[jt]sx?):\d+:\d+ › (.+?)[\s─]*$/.exec(line)
    if (pw && section === 'failed') out.add(`${pw[2]} › ${pw[3]}`)
    const vt = /^(?:FAIL|●)\s+(\S+\.[cm]?[jt]sx?) > (.+?)(?: \d+ms)?$/.exec(line) ?? /^FAIL\s+\|?[\w-]+\|?\s+(\S+\.[cm]?[jt]sx?) > (.+)$/.exec(line)
    if (vt) out.add(`${vt[1]} > ${vt[2]}`)
  }
  return [...out]
}
