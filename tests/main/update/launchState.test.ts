import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearPending,
  clearUpdateFailed,
  readLaunchOk,
  readPending,
  readUpdateFailed,
  UPDATE_FAILED_FILE,
  UPDATE_PENDING_FILE,
  writeLaunchOk,
  writePending,
  writeUpdateFailed
} from '../../../src/main/update/launchState'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-launch-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('launch-ok', () => {
  it('写入当前构建提交，读回时去掉换行；不存在返回 undefined', async () => {
    expect(await readLaunchOk(dir)).toBeUndefined()
    await writeLaunchOk(dir, 'abc123')
    expect(await readLaunchOk(dir)).toBe('abc123')
  })
})

describe('update-pending', () => {
  it('往返与清除；清除不存在的文件不报错', async () => {
    expect(await readPending(dir)).toBeUndefined()
    await writePending(dir, { commit: 'abc', at: '2026-02-01T00:00:00Z' })
    expect(await readPending(dir)).toEqual({ commit: 'abc', at: '2026-02-01T00:00:00Z' })
    await clearPending(dir)
    expect(await readPending(dir)).toBeUndefined()
    await expect(clearPending(dir)).resolves.toBeUndefined()
  })

  it('内容损坏或缺字段视为没有（不能阻塞启动）', async () => {
    await writeFile(join(dir, UPDATE_PENDING_FILE), '{oops')
    expect(await readPending(dir)).toBeUndefined()
    await writeFile(join(dir, UPDATE_PENDING_FILE), '{"at":"x"}')
    expect(await readPending(dir)).toBeUndefined()
  })
})

describe('update-failed', () => {
  it('往返（含 acknowledged）与清除', async () => {
    await writeUpdateFailed(dir, { commit: 'abc', reason: '启动超时', at: 't' })
    expect(await readUpdateFailed(dir)).toEqual({ commit: 'abc', reason: '启动超时', at: 't', acknowledged: undefined })
    await writeUpdateFailed(dir, { commit: 'abc', reason: '启动超时', acknowledged: true })
    expect((await readUpdateFailed(dir))?.acknowledged).toBe(true)
    await clearUpdateFailed(dir)
    expect(await readUpdateFailed(dir)).toBeUndefined()
  })

  it('读取守护脚本写出的 JSON（没有 acknowledged）；缺 commit / 损坏视为没有；缺 reason 用默认', async () => {
    await writeFile(join(dir, UPDATE_FAILED_FILE), '{"commit":"abc","reason":"启动后 90 秒内未能完成初始化","at":"2026-02-01T00:00:00Z"}\n')
    expect(await readUpdateFailed(dir)).toMatchObject({ commit: 'abc', reason: '启动后 90 秒内未能完成初始化' })
    await writeFile(join(dir, UPDATE_FAILED_FILE), '{"commit":"abc"}')
    expect((await readUpdateFailed(dir))?.reason).toBe('未知原因')
    await writeFile(join(dir, UPDATE_FAILED_FILE), '{"reason":"x"}')
    expect(await readUpdateFailed(dir)).toBeUndefined()
    await writeFile(join(dir, UPDATE_FAILED_FILE), 'not json')
    expect(await readUpdateFailed(dir)).toBeUndefined()
  })
})
