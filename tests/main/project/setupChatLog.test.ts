import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { persistSetupChat, readSetupChat, SETUP_CHAT_FILE } from '../../../src/main/project/setupChatLog'
import type { SetupChatLog } from '../../../src/shared/setupChat'

const log: SetupChatLog = { slug: 'demo', createdAt: 1, messages: [{ role: 'user', text: '建一个 demo 项目', at: 1 }, { role: 'tool', text: 'setup_create', at: 2 }] }
let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-setupchat-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('创建对话留档文件（TK-520）', () => {
  it('写入后可读回；没有文件、内容损坏都返回 null', async () => {
    expect(await readSetupChat(dir)).toBeNull()
    const onError = vi.fn()
    await persistSetupChat(dir, log, onError)
    expect(onError).not.toHaveBeenCalled()
    expect(await readSetupChat(dir)).toEqual(log)
    await fs.writeFile(path.join(dir, SETUP_CHAT_FILE), '{坏的')
    expect(await readSetupChat(dir)).toBeNull()
  })

  it('写入失败（目录不存在）只回调 onError，不抛出', async () => {
    const onError = vi.fn()
    await expect(persistSetupChat(path.join(dir, 'missing'), log, onError)).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
  })
})
