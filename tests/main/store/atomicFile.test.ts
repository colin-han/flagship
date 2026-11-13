import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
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

  it('withLock excludes across the first-create race of the lock file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flagship-lock-'))
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '0')
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withLock(join(dir, 'sub', 'board.lock'), async () => {
          const n = Number(await readFile(counter, 'utf8'))
          await sleep(1)
          await writeFileAtomic(counter, String(n + 1))
        })
      )
    )
    expect(await readFile(counter, 'utf8')).toBe('20')
  })

  it('writeFileAtomic rethrows and leaves no tmp file when rename fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flagship-atomic-'))
    const target = join(dir, 'adir')
    await mkdir(target)
    await expect(writeFileAtomic(target, 'x')).rejects.toThrow()
    expect((await readdir(dir)).filter((n) => n.includes('.tmp-'))).toEqual([])
  })
})
