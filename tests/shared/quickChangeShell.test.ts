import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { fillFiles, shellQuotePath } from '../../src/shared/review/quickChange'

/** 直改检查命令里的文件名转义：由真实 bash 解释，才能确认没有漏掉的字符。 */
it('文件名里的任何字符都不会被 shell 解释', () => {
  const files = ['a b.ts', "it's.ts", '$(touch pwned).ts', '`id`;x.ts', '-rf', 'a\nb.ts', '中文.ts']
  const out = execFileSync('bash', ['-c', fillFiles(`printf '%s\\0' {files}`, files)], { encoding: 'utf8' })
  expect(out.split('\0').slice(0, -1)).toEqual(files.map((f) => (f === '-rf' ? './-rf' : f)))
  expect(shellQuotePath("it's")).toBe(`'it'\\''s'`)
})
