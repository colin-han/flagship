import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { probeLocalMcp } from '../../src/main/appController'
import { startMcpServer } from '../../src/main/mcp/mcpServer'

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

let server: { close(): Promise<void> } | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('probeLocalMcp', () => {
  it('服务在响应（未认证请求得到 401）即正常', async () => {
    const port = await freePort()
    server = await startMcpServer({ port, resolve: () => undefined })
    expect(await probeLocalMcp(port)).toBe(true)
  })

  it('连接被拒绝（服务没在监听）为异常', async () => {
    expect(await probeLocalMcp(await freePort())).toBe(false)
  })
})
