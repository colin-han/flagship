import { describe, expect, it } from 'vitest'
import { checkStorageContract, MemoryStorage } from '../src'

describe('StoragePort / MemoryStorage', () => {
  it('内存实现满足存储契约', async () => {
    const s = new MemoryStorage()
    await checkStorageContract(s, async () => s.events)
  })

  it('返回的是拷贝：改返回值不影响存储', async () => {
    const s = new MemoryStorage()
    await checkStorageContract(s)
    const t = await s.getTask('TK-2')
    t.title = '被改了'
    expect((await s.getTask('TK-2')).title).toBe('任务 TK-2')
  })

  it('契约不满足时抛出带原因的错误', async () => {
    class Unsorted extends MemoryStorage {
      override async listTasks() {
        return (await super.listTasks()).reverse()
      }
    }
    await expect(checkStorageContract(new Unsorted())).rejects.toThrow('listTasks 按编号升序')
  })
})
