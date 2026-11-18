import { request as httpRequest } from 'node:http'

/** 本地 MCP 服务自检：服务在响应（未认证请求会得到 401）即视为正常；连接失败 / 超时视为异常。 */
export function probeLocalMcp(port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/mcp/_/_', method: 'POST', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(true)
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
    req.end()
  })
}
