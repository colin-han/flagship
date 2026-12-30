import { expect } from '@playwright/test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 会话的 flagship MCP 配置（地址与 token）：e2e 用它以会话身份直连 MCP 调用工具。 */
export interface McpConfig {
  url: string
  headers: Record<string, string>
}

/**
 * 读 `<项目数据目录>/mcp/` 里文件名符合 match 的会话配置。目录或文件还没有、或文件还没写完（解析失败）都返回 undefined。
 * 配置随会话启动写出，晚于派单、用户消息这些界面事件；同步读取会读到还没写出的状态（TK-633）。
 */
export function readMcpConfig(dir: string, match: (name: string) => boolean): McpConfig | undefined {
  if (!existsSync(dir)) return undefined
  const found = readdirSync(dir).find(match)
  if (found === undefined) return undefined
  try {
    return (JSON.parse(readFileSync(join(dir, found), 'utf8')) as { mcpServers: { flagship: McpConfig } }).mcpServers.flagship
  } catch {
    return undefined // 写到一半
  }
}

/** 等会话的 MCP 配置写出并能解析，返回它；超时由 expect.poll 报错。 */
export async function waitForMcpConfig(dir: string, match: (name: string) => boolean, timeout = 60_000): Promise<McpConfig> {
  let config: McpConfig | undefined
  await expect
    .poll(
      () => {
        config = readMcpConfig(dir, match)
        return config !== undefined
      },
      { message: '会话的 MCP 配置应已写出', timeout }
    )
    .toBe(true)
  return config as McpConfig
}
