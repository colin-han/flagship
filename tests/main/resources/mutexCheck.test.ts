import { describe, expect, it } from 'vitest'
import { CHECK_DETAIL_MAX, firstLine, runMutexCheck } from '../../../src/main/resources/mutexCheck'
import { waitFor } from '../../helpers/waitFor'

describe('占用检查命令（TK-544）', () => {
  it('退出码 0 = 空闲、1 = 占用（输出第一行作说明）、其他 = 失败', async () => {
    expect(await runMutexCheck('echo ignored; exit 0')).toEqual({ status: 'idle' })
    expect(await runMutexCheck('echo; echo "stack is up"; echo second; exit 1')).toEqual({ status: 'busy', detail: 'stack is up' })
    expect(await runMutexCheck('exit 1')).toEqual({ status: 'busy' })
    expect(await runMutexCheck('echo oops >&2; exit 3')).toEqual({ status: 'failed', detail: '退出码 3：oops' })
    expect((await runMutexCheck('no-such-command-xyz')).status).toBe('failed')
  })

  it('超时按失败处理，并结束它启动的子进程', async () => {
    let pid = 0
    const { mkdtemp, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'mutexcheck-'))
    const r = await runMutexCheck(`sleep 60 & echo $! > "${join(dir, 'pid')}"; wait`, { timeoutMs: 1500 })
    expect(r.status).toBe('failed')
    pid = Number(await readFile(join(dir, 'pid'), 'utf8'))
    expect(pid).toBeGreaterThan(0)
    await waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    await rm(dir, { recursive: true, force: true })
  })

  it('不带会话密钥类环境变量', async () => {
    const r = await runMutexCheck('echo "[$ANTHROPIC_API_KEY][$MY_TOKEN]"; exit 1', { baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, ANTHROPIC_API_KEY: 'fake', MY_TOKEN: 'fake' } })
    expect(r.detail).toBe('[][]')
  })

  it('输出去掉终端转义与控制字符、只取第一行、限长', () => {
    expect(firstLine('\x1b[31mred\x1b[0m\x07 \x00up\u202e\nnext')).toBe('red up')
    expect([...firstLine('长'.repeat(500))]).toHaveLength(CHECK_DETAIL_MAX + 1)
    expect(firstLine('\n\n')).toBe('')
  })
})
