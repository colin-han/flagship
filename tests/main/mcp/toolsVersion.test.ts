import { describe, expect, it } from 'vitest'
import { currentToolsVersion, toolsVersionOf } from '../../../src/main/mcp/toolsVersion'

describe('toolsVersionOf', () => {
  const base = [
    { name: 'task_update', description: '更新任务', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'task_get', description: '读取任务', inputSchema: { type: 'object', properties: {} } }
  ]
  it('与工具顺序无关；工具、描述或参数 schema 任一变化版本就变', () => {
    const v = toolsVersionOf(base)
    expect(v).toMatch(/^[0-9a-f]{12}$/)
    expect(toolsVersionOf([...base].reverse())).toBe(v)
    // 新增参数（如 task_update 的 schedule）
    const withSchedule = [{ ...base[0], inputSchema: { type: 'object', properties: { id: { type: 'string' }, schedule: { type: 'object' } } } }, base[1]]
    expect(toolsVersionOf(withSchedule)).not.toBe(v)
    expect(toolsVersionOf([{ ...base[0], description: '更新任务（改）' }, base[1]])).not.toBe(v)
    expect(toolsVersionOf([base[0]])).not.toBe(v)
  })
})

describe('currentToolsVersion', () => {
  it('按当前注册的全部 MCP 工具计算，进程内稳定', async () => {
    const a = await currentToolsVersion()
    expect(a).toMatch(/^[0-9a-f]{12}$/)
    expect(await currentToolsVersion()).toBe(a)
  })
})
