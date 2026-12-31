import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFileAtomic } from '../../../src/main/store/atomicFile'
import { asObject, keptCounter, KEEP_CORRUPT, readDataFile, readDataFileSync, saveCounter, setDataFileNotifier } from '../../../src/main/store/dataFile'

let dir: string
let file: string
let told: string[]
let restore: () => void
const backups = async (): Promise<string[]> => (await readdir(dir)).filter((n) => n.startsWith('a.json.corrupt-')).sort()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'datafile-'))
  file = join(dir, 'a.json')
  told = []
  restore = setDataFileNotifier((m) => told.push(m))
})
afterEach(async () => {
  restore()
  await rm(dir, { recursive: true, force: true })
})

describe('readDataFile', () => {
  it('文件不存在返回 undefined，不提示', async () => {
    expect(await readDataFile(file, asObject)).toBeUndefined()
    expect(readDataFileSync(file, asObject)).toBeUndefined()
    expect(told).toEqual([])
  })

  it('正常内容原样返回', async () => {
    await writeFile(file, '{"n":1}')
    expect(await readDataFile(file, asObject)).toEqual({ n: 1 })
    expect(readDataFileSync(file, asObject)).toEqual({ n: 1 })
  })

  it('读取出错时抛错，不当成空的', async () => {
    await mkdir(file)
    await expect(readDataFile(file, asObject)).rejects.toThrow('读取')
    expect(() => readDataFileSync(file, asObject)).toThrow('读取')
    expect(await readdir(dir)).toEqual(['a.json'])
  })

  it.each(['{"n":', '[1]', ''])('内容损坏（%j）：改名留底并提示', async (bad) => {
    await writeFile(file, bad)
    expect(await readDataFile(file, asObject)).toBeUndefined()
    const [kept, ...rest] = await backups()
    expect(rest).toEqual([])
    expect(await readFile(join(dir, kept!), 'utf8')).toBe(bad)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain(kept)
  })

  it('同步版本同样留底，只保留最近几份', async () => {
    for (let i = 0; i < KEEP_CORRUPT + 2; i++) {
      await writeFile(file, `坏${i}`)
      expect(readDataFileSync(file, asObject)).toBeUndefined()
    }
    const kept = await Promise.all((await backups()).map((n) => readFile(join(dir, n), 'utf8')))
    expect(kept).toEqual(['坏2', '坏3', '坏4'])
  })

  it('异步版本只保留最近几份', async () => {
    for (let i = 0; i < KEEP_CORRUPT + 2; i++) {
      await writeFile(file, `坏${i}`)
      await readDataFile(file, asObject)
    }
    expect(await backups()).toHaveLength(KEEP_CORRUPT)
  })

  it('还没设置提示出口时的消息，设置后补发', async () => {
    restore()
    await writeFile(file, 'x')
    await readDataFile(file, asObject)
    const late: string[] = []
    restore = setDataFileNotifier((m) => late.push(m))
    expect(late).toHaveLength(1)
  })

  it('把损坏的原文交给 salvage', async () => {
    await writeFile(file, '{"counter": 7,')
    let got = ''
    await readDataFile(file, asObject, (raw) => (got = raw))
    expect(got).toBe('{"counter": 7,')
  })
})

describe('编号旁路记录', () => {
  it('取记录与给定值里较大的；记录不会变小', async () => {
    expect(await keptCounter(file, 2)).toBe(2)
    await saveCounter(file, 5)
    await saveCounter(file, 3)
    expect(await keptCounter(file, 0)).toBe(5)
    expect(await keptCounter(file, 9)).toBe(9)
  })

  it('记录读不出时抛错', async () => {
    await mkdir(`${file}.seq`)
    await expect(keptCounter(file, 0)).rejects.toThrow()
  })
})

describe('读不出的文件不许覆盖', () => {
  it('读取失败后 writeFileAtomic 拒绝写；读成功后放开', async () => {
    await mkdir(file)
    await expect(readDataFile(file, asObject)).rejects.toThrow()
    await rm(file, { recursive: true })
    await writeFile(file, '{"keep":1}')
    await expect(writeFileAtomic(file, '{}')).rejects.toThrow('读取失败')
    expect(await readFile(file, 'utf8')).toBe('{"keep":1}')
    await readDataFile(file, asObject)
    await writeFileAtomic(file, '{}')
    expect(await readFile(file, 'utf8')).toBe('{}')
  })
})
