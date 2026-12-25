import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appendExecLog } from '../../src/main/execLog'

describe('appendExecLog (TK-577)', () => {
  it('追加带时间的汇总行；超过上限轮转成 .1，只保留一份', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'execlog-'))
    const file = join(dir, 'logs', 'exec.log')
    const at = new Date('2026-01-01T00:00:00.000Z')
    await appendExecLog(dir, 'first', at, 30)
    await appendExecLog(dir, 'second', at, 30)
    expect(await readFile(`${file}.1`, 'utf8')).toContain('first')
    await appendExecLog(dir, 'third', at, 30)
    expect(await readFile(`${file}.1`, 'utf8')).toContain('second')
    expect(await readFile(file, 'utf8')).toBe('2026-01-01T00:00:00.000Z third\n')
    expect((await stat(file)).size).toBeLessThan(40)
  })
})
