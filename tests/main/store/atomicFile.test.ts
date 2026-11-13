import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { withLock, writeFileAtomic } from '../../../src/main/store/atomicFile'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('atomicFile', () => {
  it('writeFileAtomic replaces content and leaves no tmp files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flagship-atomic-'))
    const file = join(dir, 'a.md')
    await writeFileAtomic(file, 'first')
    await writeFileAtomic(file, 'second')
    expect(await readFile(file, 'utf8')).toBe('second')
    const names = await readdir(dir)
    expect(names.filter((n) => n.includes('.tmp-'))).toEqual([])
  })

  it('withLock serializes concurrent critical sections', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flagship-lock-'))
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '0')
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withLock(counter, async () => {
          const n = Number(await readFile(counter, 'utf8'))
          await sleep(1)
          await writeFileAtomic(counter, String(n + 1))
        })
      )
    )
    expect(await readFile(counter, 'utf8')).toBe('20')
  })

  it('withLock works when the target does not exist yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flagship-lock-'))
    const result = await withLock(join(dir, 'missing.md'), async () => 42)
    expect(result).toBe(42)
  })
})
